import { useEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { macIsOff } from "@/cloud/cloud-mode";
import { UPGRADES } from "@/components/CloudUsageLimitNotice";
import { LINE, WHITE } from "@/components/right-panel/tabs/PublishSite";
import { Ring } from "@/components/right-panel/tabs/SaveFile";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount, useStoringAccount, type CloudDisk } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import type { MoreDisk } from "@cloudroom/sdk";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/net/sdk";
import { CREDITS_PER_GB_MONTH, splitBillingLink } from "@/lib/stored-uploads";
import { openUpgrade, useUpgradePromptViewed } from "@/lib/upgrade-prompt";

type MovableFile = { path: string; size: number };
type DiskNoticeProps = { threadId: string; disk: CloudDisk; awake?: boolean; vps?: boolean; chat?: boolean; messageWaits?: boolean };

const gb = (bytes: number) => Number((bytes / 1e9).toFixed(1));
const credits = (more: MoreDisk) => `${more.credits_per_day.toLocaleString("en-US")} credits a day`;
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Threads whose user left to get Pro for a file, and when: the file moves by itself once they are back with it. */
const upgrading = new Map<string, { file: MovableFile; at: number }>();
const UPGRADE_MS = 15 * 60_000;

/**
 * A low or full Cloud disk with its fixes right beside it (docs/scopes/storage-offering.md#full-disk): one line above the
 * composer, or, in the `chat`, a row where a full disk stopped the agent. Both places render it, and it shows in the right
 * one. The server shows it only once Core has measured the disk. White and neutral gray: David wants no lime here.
 * It starts over for each thread by itself, so callers give it no key: one shared with a sibling stacked a copy per render (#5206).
 */
export function CloudDiskNotice({ chat = false, ...props }: DiskNoticeProps) {
  return (props.disk.paused && props.disk.reason === "disk_capacity") === chat ? <DiskNotice key={props.threadId} chat={chat} {...props} /> : null;
}

/** On a VPS the host shares the disk, so this thread alone often can't free enough (#3210). */
function DiskNotice({ threadId, disk, awake = false, vps = false, chat, messageWaits = false }: DiskNoticeProps) {
  const [dismissed, setDismissed] = useState(false), [open, setOpen] = useState(false);
  const { file, looking, percent, move } = useMove(threadId, disk, awake);
  // The agent is on it until its turn ends, which moves `latestAttentionAt`, or the user stops it.
  const [cleaning, setCleaning] = useState(false), thread = useThread(threadId).data;
  const idle = thread?.runtime.displayStatus === "idle", repliedAt = thread?.latestAttentionAt;
  useEffect(() => idle ? undefined : () => setCleaning(false), [idle, repliedAt]);
  const more = useMoreDisk(threadId, disk, vps, percent === null && (chat || !cleaning));
  const freeing = useIsMutating({ mutationKey: freeingKey(threadId) }) > 0;
  if (dismissed) return null;

  const measured = disk.reason === "disk_capacity", full = percentFull(disk);
  const title = chat ? "Cloud disk full" : !measured ? "Can’t check cloud disk" : cleaning ? "Your agent is making room" : full === null ? "Cloud disk almost full" : `Cloud disk ${full}% full`;
  const size = chat ? "h-8 px-3 text-sm" : "h-7 rounded-full px-3 text-xs", second = Boolean(more.offer) || Boolean(file) || looking;
  const actions = percent !== null ? (
    <span role="status" className="relative flex items-center gap-2 pr-2 text-muted-foreground"><Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />Moving to Cloud Storage<span className="tabular-nums text-foreground">{percent}%</span></span>
  ) : cleaning && !chat ? (
    full !== null && <span className="pr-1 tabular-nums text-muted-foreground">{gb(disk.usedBytes!)} of {gb(disk.totalBytes!)} GB</span>
  ) : measured && <>
    {more.offer && <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" disabled={freeing} className={cn("gap-1.5 font-semibold", WHITE, size)} onClick={more.add} onKeyDown={(event) => event.repeat && event.preventDefault()}>
          Add {more.offer.add_gb} GB<span className="font-medium opacity-60">{credits(more.offer)}</span>
        </Button>
      </TooltipTrigger>
      <TooltipContent side={chat ? "bottom" : "top"} className="max-w-64 rounded-lg border border-menu-border bg-menu-surface p-3 text-popover-foreground shadow-menu">
        <p className="font-medium">More disk for this thread</p>
        <p className="mt-1 text-muted-foreground">You pay this, awake or asleep, until you archive or delete the thread. A disk can’t shrink. The sandbox restarts. Your files and chat stay.</p>
      </TooltipContent>
    </Tooltip>}
    {file && <MoveButton threadId={threadId} file={file} chat={chat} second={Boolean(more.offer)} className={size} onConfirm={() => move(file)} />}
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant={second && !chat ? "ghost" : "outline"} className={cn(size, !second ? cn("font-semibold", WHITE) : chat ? LINE : "px-2 font-normal text-muted-foreground")}>Free up space</Button>
      </PopoverTrigger>
      <PopoverContent side={chat ? "bottom" : "top"} align={chat ? "start" : "center"} sideOffset={chat ? 8 : 12} mobileTitle="Free up space" mobileClassName="border-menu-border" className="md:w-[22rem] md:rounded-xl md:border-menu-border md:bg-menu-surface md:p-4 md:shadow-menu">
        <FreeUpSpace threadId={threadId} disk={disk} vps={vps} onDone={() => setOpen(false)} onAsked={() => setCleaning(true)} />
      </PopoverContent>
    </Popover>
  </>;

  if (chat) return (
    <div role="alert" aria-label={title} className="mt-1 flex gap-2.5 px-2 py-1 text-sm">
      <Ring percent={full ?? 95} className="mt-[3px] size-[18px]! text-warning" />
      <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2.5">
        <div>
          <p className="text-base font-semibold text-foreground">{title}. Your agent is paused.</p>
          <p className="mt-0.5 text-muted-foreground">{messageWaits ? "Your message runs" : "It continues"} as soon as there’s room.{vps && " Free space on the VPS too: other projects, Docker images, logs."}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </div>
    </div>
  );
  return (
    <div role="alert" aria-label={title} className="relative flex min-h-9.5 max-w-full flex-wrap items-center gap-x-1 gap-y-1.5 justify-self-center overflow-hidden rounded-[20px] border border-menu-border bg-menu-surface py-1 pl-3.5 pr-1.5 text-[13px] shadow-menu">
      {percent !== null && <span aria-hidden className="absolute inset-y-0 left-0 bg-foreground/10 transition-[width] duration-500" style={{ width: `${percent}%` }} />}
      {percent === null && <span className="mr-2 flex min-h-7 items-center gap-2 font-medium text-foreground">{cleaning ? <Icon name="Spinner" className="size-3.5 animate-spin text-muted-foreground" aria-hidden /> : <Ring percent={full ?? 95} className="size-3.5! text-warning" />}{title}</span>}
      {actions}
      {percent === null && <button type="button" aria-label="Dismiss" className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground" onClick={() => setDismissed(true)}><Icon name="X" className="size-3" aria-hidden /></button>}
    </div>
  );
}

/** A bigger disk, on paid plans (ADR 20261226-224930). The website says the size, the price, and whether there is room.
 *  The click is the approval, so the button shows the price. It counts only 600 ms after the button appeared, so a click
 *  meant for the one it pushed aside buys nothing: a disk can't shrink again. */
function useMoreDisk(threadId: string, disk: CloudDisk, vps: boolean, shown: boolean) {
  const client = useQueryClient(), queryKey = ["cloudroom-more-disk", threadId, disk.totalBytes];
  const plan = useCloudroomAccount().data?.plan;
  const enabled = disk.reason === "disk_capacity" && Boolean(plan) && plan !== "free" && !vps && !inNativeApp() && !macIsOff();
  const { data: offer } = useQuery({ queryKey, queryFn: async ({ signal }) => (await sdk.cloudroom.moreDisk({ threadId }, signal)).offer, enabled, staleTime: 5 * 60_000, retry: 1 });
  const shownAt = useRef(Infinity);
  useEffect(() => { shownAt.current = offer && shown ? performance.now() : Infinity; }, [offer, shown]);
  const { mutate } = useMutation({
    mutationFn: (accept: MoreDisk) => sdk.cloudroom.moreDisk({ threadId, accept }),
    meta: { showErrorToast: false },
    // Gone from the click on, and back if it fails. One toast: a refusal replaces it.
    onMutate: (accept) => {
      client.setQueryData(queryKey, null);
      appToast.message(`This thread is getting ${accept.add_gb} GB more disk`, { id: `more-disk-${threadId}`, description: `Its sandbox restarts as soon as the agent stops. The extra disk costs ${credits(accept)} until you archive or delete the thread.` });
    },
    onError: (error, accept) => {
      client.setQueryData(queryKey, accept);
      appToast.error("Couldn’t add disk", { id: `more-disk-${threadId}`, description: getMutationErrorMessage({ error, fallbackMessage: "Try again in a minute." }) });
    },
    onSettled: () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] }),
  });
  return { offer: enabled ? offer : null, add: () => { if (offer && performance.now() - shownAt.current >= 600) mutate(offer); } };
}

const percentFull = ({ usedBytes, totalBytes }: CloudDisk) => usedBytes !== null && totalBytes ? Math.round((usedBytes / totalBytes) * 100) : null;

/** While it runs, no click may restart the sandbox for a bigger disk. */
const freeingKey = (threadId: string) => ["cloudroom-free-space", threadId];

/** What the agent is asked. Short lines, for agents (.agents/skills/prompt-style). */
const cleanUpPrompt = (disk: CloudDisk, folders: { path: string; bytes: number }[], stores: boolean) => [
  `Free up space on this Cloud disk.${disk.usedBytes !== null && disk.totalBytes ? ` It is ${percentFull(disk)}% full: ${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB.` : ""}`,
  ...(folders.length ? ["", "Biggest folders:", ...folders.map(({ path, bytes }) => `- \`${path}\`: ${gb(bytes)} GB`)] : []),
  "", "Delete what you can make again.",
  ...(stores ? ["Move finished results to Cloud Storage with `room-cli storage put`. Then delete them here."] : []),
  "Ask me before you delete anything else.",
].join("\n");

/** What fills the disk, and only what helps (David, 2026-12-26): clearing caches shows when it frees 0.5 GB or more, and the
 *  agent, which knows its files, does the rest. Measured each time it opens. */
function FreeUpSpace({ threadId, disk, vps, onDone, onAsked }: { threadId: string; disk: CloudDisk; vps: boolean; onDone: () => void; onAsked: () => void }) {
  const client = useQueryClient(), stores = Boolean(useStoringAccount());
  const { data: use, isPending } = useQuery({ queryKey: ["cloudroom-disk-use", threadId], queryFn: ({ signal }) => sdk.cloudroom.diskUse(threadId, signal), gcTime: 0, staleTime: Infinity, retry: false, meta: { showErrorToast: false } });
  const refresh = () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] });
  const clear = useMutation({
    mutationKey: freeingKey(threadId),
    mutationFn: () => sdk.cloudroom.clearDisk(threadId),
    onSuccess: ({ freedBytes }) => { appToast.success(`Cleared ${gb(freedBytes)} GB of caches.`); onDone(); },
    onError: (error) => appToast.error(error.message),
    // Stays pending until the disk status refreshes, so a stale notice can't clear again.
    onSettled: refresh,
  });
  const ask = useMutation({
    mutationKey: freeingKey(threadId),
    mutationFn: async () => {
      // A full disk pauses the agent. Even small caches make room for it to start, and then the waiting message runs.
      if (disk.paused) await sdk.cloudroom.clearDisk(threadId).catch(() => {});
      await sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", mentions: [], text: cleanUpPrompt(disk, use?.folders ?? [], stores) }] });
    },
    meta: { showErrorToast: false },
    onSuccess: () => { onAsked(); onDone(); },
    onError: (error) => appToast.error(getMutationErrorMessage({ error, fallbackMessage: "Your agent did not get the message. Try again." })),
    onSettled: refresh,
  });
  const folders = use?.folders ?? [], most = folders[0]?.bytes ?? 1, caches = !use || use.cacheBytes >= 5e8, busy = clear.isPending || ask.isPending;
  const button = "h-9 w-full rounded-lg text-[13px]";
  return (
    <>
      <p className={HEADLINE}>{disk.usedBytes !== null && disk.totalBytes ? `${gb(disk.usedBytes)} of ${gb(disk.totalBytes)} GB used` : "Free up space"}</p>
      <p className="mt-3 text-xs text-muted-foreground">{isPending || folders.length ? "Biggest folders" : !use ? "The folders could not be measured." : vps ? "This thread’s folders are small. Free space on the VPS: other projects, Docker images, logs." : "No big folders here."}</p>
      <ul className="mt-1.5 grid gap-1 text-[13px]" aria-busy={isPending}>
        {isPending && [100, 60, 40, 30].map((width) => <li key={width} aria-hidden className="h-7 animate-pulse rounded-md bg-foreground/8" style={{ width: `${width}%` }} />)}
        {folders.map(({ path, bytes, cache }) => (
          <li key={path} className="relative flex h-7 items-center gap-2 overflow-hidden rounded-md px-2">
            <span aria-hidden className="absolute inset-y-0 left-0 rounded-md bg-foreground/8" style={{ width: `${(bytes / most) * 100}%` }} />
            <Icon name="Folder" className="relative size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="relative min-w-0 truncate text-foreground" title={path}>{path.replace(/^\/(?:code|repos)\//, "").replace(/^\/home\/[^/]+\//, "~/")}</span>
            {cache && <span className="relative shrink-0 text-xs text-muted-foreground">cache</span>}
            <span className="relative ml-auto shrink-0 tabular-nums text-muted-foreground">{gb(bytes).toFixed(1)} GB</span>
          </li>
        ))}
      </ul>
      {!isPending && <>
        <div className="mt-4 grid gap-2">
          {caches && <Button type="button" variant="outline" disabled={busy} className={cn(button, "font-semibold", WHITE)} onClick={() => clear.mutate()}>{clear.isPending ? "Clearing…" : use ? `Clear ${gb(use.cacheBytes)} GB of caches` : "Clear caches"}</Button>}
          <Button type="button" variant="outline" disabled={busy} className={cn(button, caches ? LINE : cn("font-semibold", WHITE))} onClick={() => ask.mutate()}>{ask.isPending ? "Asking your agent…" : "Let the agent clean up"}</Button>
        </div>
        <p className="mt-2.5 text-xs leading-[17px] text-muted-foreground">{caches && "Caches are downloads, node_modules and builds. "}The agent deletes what it can make again. It asks you before it deletes anything else.</p>
      </>}
    </>
  );
}

/** The file that can move, and its move while one runs. It goes on with the thread closed. */
function useMove(threadId: string, disk: CloudDisk, awake: boolean) {
  const client = useQueryClient();
  const free = useCloudroomAccount().data?.plan === "free", storing = useStoringAccount();
  // Not in the native app, which may not show a price, nor while the computer that does the moving is off.
  const enabled = disk.reason === "disk_capacity" && (Boolean(storing) || free) && !inNativeApp() && !macIsOff();
  // Looked for again after each reply, which can name a new file, and when a full disk pauses the agent, since a file that was
  // open before can be done by then. A sleeping sandbox can't be asked: opening the thread wakes it.
  const repliedAt = useThread(threadId).data?.latestAttentionAt;
  const fileKey = ["cloudroom-movable-file", threadId], percentKey = ["cloudroom-file-move", threadId];
  const { data: file, isLoading: looking } = useQuery({ queryKey: [...fileKey, repliedAt, disk.paused], queryFn: ({ signal }) => sdk.cloudroom.movableFile(threadId, signal), enabled: enabled && awake, staleTime: Infinity, retry: 3, retryDelay: 5_000, placeholderData: (last) => last });
  const { data: percent } = useQuery<number | null>({ queryKey: percentKey, queryFn: () => null, enabled: false });
  const { mutate: move } = useMutation({
    mutationFn: async ({ path }: MovableFile) => {
      let save = await sdk.cloudroom.saveThreadFile(threadId, path, true), missed = 0;
      while (save.percent !== null) {
        client.setQueryData(percentKey, save.percent);
        await new Promise((next) => setTimeout(next, 500));
        // The move goes on without us, so a few lost answers don't matter.
        save = await sdk.cloudroom.threadFileSave(threadId, path).then((now) => { missed = 0; return now; }, () => {
          if (++missed > 60) throw new Error("The connection was lost. It may still be moving.");
          return save;
        });
      }
      // A server that restarted knows neither a reason nor a name.
      if (save.error || !save.key) throw new Error(save.error ?? "The upload stopped. Try again.");
    },
    meta: { showErrorToast: false },
    onMutate: () => { client.setQueryData(percentKey, 0); },
    onSuccess: (_, { path, size }) => {
      client.setQueriesData({ queryKey: fileKey }, null);
      appToast.success(`Moved ${nameOf(path)} to Cloud Storage. That freed ${gb(size)} GB.`);
    },
    onError: (error) => {
      // The website ends its reason with a link to billing when the account can't pay for storage.
      const { text, url } = splitBillingLink(getMutationErrorMessage({ error, fallbackMessage: "Try again." }));
      appToast.error("The file could not be moved.", { description: text, ...(url ? { action: { label: "Get credits", onClick: () => openUpgrade("cloud_disk") } } : {}) });
    },
    // The notice is right before the progress goes, so it doesn't come back for a moment.
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] });
      client.setQueryData(percentKey, null);
      void client.invalidateQueries({ queryKey: fileKey });
    },
  });
  useEffect(() => {
    const left = upgrading.get(threadId);
    if (!storing || !left) return;
    upgrading.delete(threadId);
    if (Date.now() - left.at < UPGRADE_MS) move(left.file);
  }, [storing, threadId, move]);
  return { file: enabled ? file : null, looking, percent: percent ?? null, move };
}

function MoveButton({ threadId, file, chat, second, className, onConfirm }: { threadId: string; file: MovableFile; chat?: boolean; second?: boolean; className: string; onConfirm: () => void }) {
  const storing = useStoringAccount();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant={second && !chat ? "ghost" : second ? "outline" : undefined} className={cn("gap-1.5", second ? "font-normal" : "font-semibold", !second ? WHITE : chat ? LINE : "px-2 text-muted-foreground", className)}><Icon name="Cloud" className="size-3.5!" aria-hidden />Move to Cloud Storage</Button>
      </PopoverTrigger>
      <PopoverContent side={chat ? "bottom" : "top"} align={chat ? "start" : "center"} sideOffset={chat ? 8 : 12} mobileTitle="Move to Cloud Storage" mobileClassName="border-menu-border" className="md:w-[20.5rem] md:rounded-xl md:border-menu-border md:bg-menu-surface md:p-4 md:shadow-menu">
        {storing ? <ConfirmMove file={file} paid={storing.hosts} onConfirm={onConfirm} /> : <GetPro onUpgrade={() => { upgrading.set(threadId, { file, at: Date.now() }); openUpgrade("cloud_disk"); }} />}
      </PopoverContent>
    </Popover>
  );
}

const HEADLINE = "text-[15px] font-medium leading-[21px] text-foreground dark:text-white";

/** How little it costs comes first, and the number stays small (David, 2026-12-19). */
function ConfirmMove({ file, paid, onConfirm }: { file: MovableFile; paid: boolean; onConfirm: () => void }) {
  const { plan, planUsage } = useCloudroomAccount().data ?? {};
  const month = (file.size / 1e9) * CREDITS_PER_GB_MONTH, day = Math.max(1, Math.round(month / 30));
  const all = paid ? planUsage?.creditsLimit : planUsage?.extraCredits, percent = all ? (month / all) * 100 : 0;
  return (
    <>
      <p className={HEADLINE}>Covered by your {paid && plan ? `${plan.charAt(0).toUpperCase()}${plan.slice(1)} plan` : "Cloud Credits"}.<br /><span className="text-muted-foreground/80">{percent < 1 ? "Less than 1%" : `About ${Math.round(percent)}%`} of your {paid ? "monthly credits" : "credits a month"}.</span></p>
      <div className="mt-4 flex items-center justify-between gap-3">
        <p className="min-w-0 text-xs leading-[17px] text-muted-foreground"><span className="block truncate" title={file.path}>{nameOf(file.path)}</span>{day} {day === 1 ? "credit" : "credits"} a day</p>
        <Button type="button" size="sm" className={cn("h-7 shrink-0 font-semibold", WHITE)} onClick={onConfirm}>Confirm</Button>
      </div>
    </>
  );
}

/** Free has no Cloud Storage, so the same click sells Pro (David, 2026-12-20). */
function GetPro({ onUpgrade }: { onUpgrade: () => void }) {
  useUpgradePromptViewed("cloud_disk");
  return (
    <>
      <p className={HEADLINE}>Make room with Pro</p>
      <ul className="mt-2.5 grid gap-1.5 text-[13px] leading-[18px] text-foreground">
        {["Cloud Storage for your big files", "55,000 Cloud Credits every month", "Up to 50 Cloud agents at once"].map((perk) => (
          <li key={perk} className="flex items-center gap-2"><Icon name="Check" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />{perk}</li>
        ))}
      </ul>
      <Button type="button" className={cn("mt-4 h-9 w-full justify-start gap-1.5 rounded-lg px-3 text-[13px] font-semibold", WHITE)} onClick={onUpgrade}>
        Upgrade to Pro<span className="ml-auto font-medium opacity-60">{UPGRADES.free!.price}</span><Icon name="ArrowUpRight" className="size-3.5!" aria-hidden />
      </Button>
    </>
  );
}
