import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { macIsOff } from "@/cloud/cloud-mode";
import { UPGRADES } from "@/components/CloudUsageLimitNotice";
import { LINE, WHITE } from "@/components/right-panel/tabs/PublishSite";
import { Ring } from "@/components/right-panel/tabs/SaveFile";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount, useStoringAccount, type CloudDisk } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sdk } from "@/lib/net/sdk";
import { CREDITS_PER_GB_MONTH, splitBillingLink } from "@/lib/stored-uploads";
import { openUpgrade, useUpgradePromptViewed } from "@/lib/upgrade-prompt";

type MovableFile = { path: string; size: number };
type DiskNoticeProps = { threadId: string; disk: CloudDisk; awake?: boolean; vps?: boolean; chat?: boolean; messageWaits?: boolean };

const gb = (bytes: number) => Number((bytes / 1e9).toFixed(1));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** Threads whose user left to get Pro for a file, and when: the file moves by itself once they are back with it. */
const upgrading = new Map<string, { file: MovableFile; at: number }>();
const UPGRADE_MS = 15 * 60_000;

/**
 * A low or full Cloud disk with its fixes right beside it (docs/scopes/storage-offering.md#full-disk): one line above the
 * composer, or, in the `chat`, a row where a full disk stopped the agent. Both places render it, and it shows in the right
 * one. The server shows it only once Core has measured the disk. White and neutral gray: David wants no lime here.
 */
export function CloudDiskNotice({ chat = false, ...props }: DiskNoticeProps) {
  return (props.disk.paused && props.disk.reason === "disk_capacity") === chat ? <DiskNotice chat={chat} {...props} /> : null;
}

/** Clearing works while a full disk pauses the agent, and the waiting message then sends by itself. While the agent still
 *  works it asks once first: clearing removes the node_modules its commands may be using (#4169). The answer counts only
 *  600 ms after the ask, so a quick second click or a held Enter can't give it. After a successful clear it always asks
 *  first, since the status can still say full from before. On a VPS the host shares the disk, so this thread alone often
 *  can't free enough (#3210). */
function DiskNotice({ threadId, disk, awake = false, vps = false, chat, messageWaits = false }: DiskNoticeProps) {
  const client = useQueryClient();
  const [dismissed, setDismissed] = useState(false);
  const [askedAt, setAskedAt] = useState<number | null>(null);
  const [cleared, setCleared] = useState(false);
  const refresh = () => client.invalidateQueries({ queryKey: ["cloudroom-thread", threadId] });
  const clear = useMutation({
    mutationFn: () => sdk.cloudroom.clearDisk(threadId),
    onSuccess: ({ freedBytes: freed }) => { setCleared(true); return freed >= 5e8
      ? appToast.success(`Cleared ${gb(freed)} GB of caches and builds.`)
      : appToast.warning(`Only ${gb(freed)} GB of caches and builds to clear. The rest of the disk is other files.`); },
    onError: (error) => appToast.error(error.message),
    // Stays pending until the disk status refreshes, so a stale notice can't clear again.
    onSettled: () => { setAskedAt(null); return refresh(); },
  });
  const { file, looking, percent, move } = useMove(threadId, disk, awake);
  if (dismissed) return null;

  const measured = disk.reason === "disk_capacity", ask = !chat || cleared;
  const title = chat ? "Cloud disk full" : measured ? "Cloud disk almost full" : "Can’t check cloud disk";
  const used = disk.usedBytes !== null && disk.totalBytes ? (disk.usedBytes / disk.totalBytes) * 100 : 95;
  const size = chat ? "h-8 px-3 text-sm" : "h-7 rounded-full px-3 text-xs", second = Boolean(file) || looking;
  const actions = percent !== null ? (
    <span role="status" className="relative flex items-center gap-2 pr-2 text-muted-foreground"><Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />Moving to Cloud Storage<span className="tabular-nums text-foreground">{percent}%</span></span>
  ) : measured && <>
    {file && <MoveButton threadId={threadId} file={file} chat={chat} className={size} onConfirm={() => move(file)} />}
    <Button type="button" variant={second && !chat ? "ghost" : "outline"} disabled={clear.isPending} className={cn(size, !second ? WHITE : chat ? LINE : "px-2 font-normal text-muted-foreground")}
      onClick={() => !ask ? clear.mutate() : askedAt === null ? setAskedAt(performance.now()) : performance.now() - askedAt >= 600 && clear.mutate()} onKeyDown={(event) => event.repeat && event.preventDefault()}>
      {clear.isPending ? "Clearing…" : askedAt !== null ? "Removes node_modules & builds. Clear?" : "Clear caches"}
    </Button>
  </>;

  if (chat) return (
    <div role="alert" aria-label={title} className="mt-1 flex gap-2.5 px-2 py-1 text-sm">
      <Ring percent={used} className="mt-[3px] size-[18px]! text-warning" />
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
      {percent === null && <span className="mr-2 flex min-h-7 items-center gap-2 font-medium text-foreground"><Ring percent={used} className="size-3.5! text-warning" />{title}</span>}
      {actions}
      {percent === null && <button type="button" aria-label="Dismiss" className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:text-foreground" onClick={() => setDismissed(true)}><Icon name="X" className="size-3" aria-hidden /></button>}
    </div>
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

function MoveButton({ threadId, file, chat, className, onConfirm }: { threadId: string; file: MovableFile; chat?: boolean; className: string; onConfirm: () => void }) {
  const storing = useStoringAccount();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" className={cn("gap-1.5 font-semibold", WHITE, className)}><Icon name="Cloud" className="size-3.5!" aria-hidden />Move to Cloud Storage</Button>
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
  // The biggest file, 5 GB, is 300 credits a month: under 1% of every paid plan.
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
