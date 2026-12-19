import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { HostedSite, ThreadPublish } from "@cloudroom/sdk";
import type { ThreadResponse } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@cloudroom/shared-ui/toggle-group";
import { appToast } from "@/components/ui/app-toast";
import { useSendThreadMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { threadPublishKey, useCloudroomAccount, useCloudroomSignIn, useThreadPublish } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useBrowserDimmingOverlay } from "@/hooks/useBrowserDimmingModal";
import { hostedSitesQuery, refreshSites } from "@/hooks/useThreadSite";
import { useClipboardCopy } from "@/lib/clipboard";
import { isCloudPreviewUrl } from "@/lib/loopback-hostname";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { formatRelativeTime } from "@/lib/relative-time";
import { sdk } from "@/lib/sdk";
import { openUpgrade, splitUpgradeLink, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

/** The website's own rule (web/lib/hosting-auth.ts). */
const SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
/** Same words as the Sites & files plugin. */
const TROUBLE: Record<string, string> = {
  grace: "Pauses soon: out of credits or no paid plan.",
  paused: "Paused: out of credits or no paid plan.",
  killed: "Turned off by Cloudroom.",
};
type Who = "private" | "public";
/** A publish without `public` is an update: the address keeps who can open it. */
type Change = { action: "publish"; slug: string; public?: boolean } | { action: Who | "delete" };

// White and neutral gray only (David). The Default theme tints --primary, --border and --ring lime, so none of those here.
export const RING = "focus-visible:ring-foreground/50";
export const WHITE = cn(RING, "border-transparent bg-foreground text-background hover:border-transparent hover:bg-foreground/85 hover:text-background dark:bg-white dark:text-black dark:hover:bg-white/90 dark:hover:text-black");
const BUSY = "border-transparent bg-foreground/15 text-foreground disabled:opacity-100";
export const LINE = "border-foreground/22";

const Dot = ({ on }: { on: boolean }) => <span className={cn("size-2 shrink-0 rounded-full", on ? "bg-foreground dark:bg-white" : "border border-foreground/55")} aria-hidden />;
const Spin = () => <Icon name="Spinner" className="size-3.5 animate-spin" aria-hidden />;

function WhoToggle({ value, disabled, onChange }: { value: Who; disabled: boolean; onChange: (who: Who) => void }) {
  const item = cn("h-6 gap-1.5 whitespace-nowrap rounded-sm px-2.5 text-xs font-medium text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground disabled:opacity-100 data-[state=on]:bg-state-active data-[state=on]:text-foreground data-[state=on]:hover:bg-state-active", RING);
  return (
    <ToggleGroup type="single" value={value} disabled={disabled} onValueChange={(next) => { if (next) onChange(next as Who); }} aria-label="Who can open it" className={cn("h-8 w-full gap-0.5 rounded-md border bg-transparent p-0.5", LINE)}>
      <ToggleGroupItem value="private" className={cn(item, "flex-[0.7]")}><Icon name="Lock" className="size-3.5" aria-hidden />Only you</ToggleGroupItem>
      <ToggleGroupItem value="public" className={cn(item, "flex-1")}><Icon name="Globe" className="size-3.5" aria-hidden />Anyone with the link</ToggleGroupItem>
    </ToggleGroup>
  );
}

/**
 * The built-in browser's Publish button (docs/scopes/hosting-offering.md#publish-button): puts the localhost page on
 * screen online at `<name>.cloudroom.page`. `visible`: its page is on screen, so its card may cover it.
 */
export function PublishSite({ threadId, url, visible }: { threadId: string; url: string; visible: boolean }) {
  const thread = useThread(threadId).data;
  const account = useCloudroomAccount().data;
  if (!thread || thread.archivedAt !== null || !account || (account.selfHosted && !account.account)) return null;
  // A sandbox's preview link belongs to its Cloud thread, and any other localhost page to a Local one.
  if ((thread.executionTarget === "cloud") !== isCloudPreviewUrl(url)) return null;
  return <PublishButton key={thread.id} thread={thread} url={url} visible={visible} signedIn={account.account !== null} free={account.plan === "free"} />;
}

function PublishButton({ thread, url, visible, signedIn, free }: { thread: ThreadResponse; url: string; visible: boolean; signedIn: boolean; free: boolean }) {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const shown = open && visible;
  useBrowserDimmingOverlay(shown);
  useUpgradePromptViewed(shown && signedIn && free ? "publish_site" : null);

  const queryKey = threadPublishKey(thread.id);
  const { data: state, refetch } = useThreadPublish(thread.id);
  const slug = state?.site?.slug;
  // The end of a reply can leave the site behind its code, so it is read again.
  const readAt = useRef(thread.latestAttentionAt);
  useEffect(() => {
    if (readAt.current !== thread.latestAttentionAt) void refetch();
    readAt.current = thread.latestAttentionAt;
  }, [thread.latestAttentionAt, refetch]);
  // The website is asked once each time the card opens: a site can change elsewhere. The app's server follows its answer
  // (followSites in hosting-tab.ts), so the thread's site is read again after it.
  const sites = useQuery({ ...hostedSitesQuery, enabled: shown && signedIn && (!free || slug !== undefined), staleTime: 0 });
  useEffect(() => { if (sites.dataUpdatedAt) void refetch(); }, [sites.dataUpdatedAt, refetch]);
  const change = useMutation({
    mutationFn: async (input: Change) => {
      if (input.action === "publish") return sdk.cloudroom.publishPage(thread.id, { url, slug: input.slug, public: input.public });
      await sdk.cloudroom.hosting(input.action === "delete" ? { action: "delete", slug } : { action: "set-visibility", slug, visibility: input.action });
      return sdk.cloudroom.threadPublish(thread.id);
    },
    // A read from before the change would put the old state back.
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (value, { action }) => {
      client.setQueryData(queryKey, value);
      if (action === "delete") client.setQueryData<HostedSite[]>(hostedSitesQuery.queryKey, (all) => all?.filter((one) => one.slug !== slug));
      if (action !== "publish") refreshSites(client);
    },
    onError: () => setOpen(true),
  });
  const step = state?.step ?? null, failed = state?.error ?? null;
  const main = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(false);
  // A publish that fails after its card was closed opens it again.
  useEffect(() => {
    if (wasBusy.current && step === null) {
      if (failed) setOpen(true);
      else refreshSites(client);
    }
    wasBusy.current = step !== null;
  }, [step, failed, client]);

  if (!state) return null;
  const { site } = state;
  const publishing = step !== null || (change.isPending && change.variables.action === "publish");
  const update = () => { if (site) change.mutate({ action: "publish", slug: site.slug }); };
  const online = site !== null && site.status !== "paused" && site.status !== "killed";
  const due = site !== null && state.behind && signedIn && !free && thread.runtime.displayStatus === "idle";
  const label = site ? (online ? "Live" : "Offline") : publishing ? "Publishing" : "Publish";
  const card = { thread, publishing, step, change, state, main, close: () => setOpen(false) };
  return (
    <>
      {site && (due || publishing) ? (
        <Button type="button" size="sm" disabled={publishing} aria-label={publishing ? "Updating the site" : "Update the site"} onClick={update} className={cn("ml-0.5 h-7 min-w-[74px] shrink-0 rounded-full px-3 text-xs", publishing ? BUSY : WHITE)}>
          {publishing ? <Spin /> : "Update"}
        </Button>
      ) : null}
      <Popover open={shown} onOpenChange={(next) => { setOpen(next); if (!next) change.reset(); }}>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" size="sm" aria-label={label} className={cn("h-7 shrink-0 gap-1.5 px-2 text-xs", RING, site || publishing ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
            {site ? <Dot on={online} /> : publishing ? <Spin /> : <Icon name="Globe" className="size-3.5" />}
            {/* A narrow panel keeps its room for the page's address. */}
            <span className="@max-sm/browser-bar:hidden">{label}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={6} mobileTitle="Publish this site" autoFocusRef={main} className="w-[340px] rounded-xl border-menu-border bg-menu-surface p-4 shadow-menu">
          {!signedIn ? <SignInCard main={main} live={site !== null} /> : site ? <LiveCard {...card} site={site} online={online} onUpdate={update} /> : <PublishForm {...card} free={free} sites={sites} />}
        </PopoverContent>
      </Popover>
    </>
  );
}

type CardProps = {
  thread: ThreadResponse;
  publishing: boolean;
  step: ThreadPublish["step"];
  change: { mutate: (input: Change) => void; isPending: boolean; variables?: Change; error: Error | null };
  state: ThreadPublish;
  /** The card's white button, focused as it opens, so Enter presses it. */
  main: RefObject<HTMLButtonElement | null>;
  close: () => void;
};

const Heading = ({ icon, title, children }: { icon: ReactNode; title: string; children: ReactNode }) => (
  <div>
    <p className="flex items-center gap-2 text-sm font-medium">{icon}{title}</p>
    <p className="mt-1 text-xs text-muted-foreground">{children}</p>
  </div>
);
const stepLabel = (step: ThreadPublish["step"]) => (step === "uploading" ? "Uploading…" : "Building…");

function SignInCard({ main, live }: Pick<CardProps, "main"> & { live: boolean }) {
  const signIn = useCloudroomSignIn();
  return (
    <div className="grid grid-cols-1 gap-3">
      <Heading icon={<Icon name="Globe" className="size-4" />} title={live ? "This site is live" : "Publish this site"}>{live ? "Sign in to Cloudroom to manage it." : "Sign in to Cloudroom to put it online."}</Heading>
      <Button ref={main} type="button" disabled={signIn.isPending} className={WHITE} onClick={() => signIn.mutate("signIn")}>Sign in</Button>
    </div>
  );
}

function PublishForm({ thread, publishing, step, change, state, main, close, free, sites }: CardProps & { free: boolean; sites: UseQueryResult<HostedSite[]> }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [picked, setPicked] = useState<boolean>();
  const slug = typed ?? state.form.slug;
  const replaces = sites.data?.find((one) => one.slug === slug && one.deployBytes > 0);
  // Not picked: a site that is online keeps who can open it.
  const open = picked ?? state.form.public;
  const who: Who = (open ?? replaces?.visibility === "public") ? "public" : "private";
  // What is online comes first, so no site is replaced without a word. The button keeps the focus meanwhile.
  const ready = !publishing && !sites.isFetching && SLUG.test(slug);
  const publish = () => { if (sites.isError) void sites.refetch(); else if (ready) change.mutate({ action: "publish", slug, public: open }); };
  return (
    <form className="grid grid-cols-1 gap-3" onSubmit={(event) => { event.preventDefault(); if (free) openUpgrade("publish_site"); else publish(); }}>
      <Heading icon={<Icon name="Globe" className="size-4" />} title="Publish this site">Stays online when your laptop is closed.</Heading>
      <div className="grid gap-1.5">
        <label className={cn("flex h-8 cursor-text items-center rounded-md border px-2 text-xs focus-within:border-foreground/50", LINE)}>
          <input
            value={slug}
            disabled={publishing}
            onChange={(event) => setTyped(event.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 48))}
            aria-label="Site address"
            autoComplete="off"
            spellCheck={false}
            className="min-w-4 bg-transparent text-foreground outline-none field-sizing-content"
          />
          <span className="shrink-0 text-muted-foreground">.cloudroom.page</span>
        </label>
        {replaces && !publishing ? <p className="text-[11px] text-muted-foreground">Replaces the site you have at this address.</p> : null}
      </div>
      <WhoToggle value={who} disabled={publishing} onChange={(next) => setPicked(next === "public")} />
      <Trouble thread={thread} change={change} error={sites.isError ? { code: "", message: "Your sites could not be checked, so nothing can go online yet." } : slug === state.form.slug ? state.error : null} publishing={publishing} close={close} deploy={`room-cli deploy --name ${slug}${who === "public" ? " --public" : ""}`} onRetry={publish}>
        {free ? (
          <Button ref={main} type="submit" className={WHITE}>Upgrade to publish</Button>
        ) : (
          <Button ref={main} type="submit" disabled={publishing || !SLUG.test(slug)} aria-disabled={!ready} className={publishing ? BUSY : cn(WHITE, "aria-disabled:opacity-60")}>{publishing ? <><Spin />{stepLabel(step)}</> : sites.isError ? "Try again" : "Publish"}</Button>
        )}
      </Trouble>
      <p className="text-center text-[11px] text-subtle-foreground">{free ? "On every paid plan. 500 credits a month per site." : "500 credits a month. Take it down any time."}</p>
    </form>
  );
}

function LiveCard({ thread, publishing, step, change, state, main, close, site, online, onUpdate }: CardProps & { site: NonNullable<ThreadPublish["site"]>; online: boolean; onUpdate: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const { copied, copy } = useClipboardCopy({ text: site.url });
  const pending = change.isPending ? change.variables?.action : undefined;
  const who = pending === "private" || pending === "public" ? pending : site.visibility;
  const trouble = TROUBLE[site.status];
  return (
    <div className="grid grid-cols-1 gap-3">
      <Heading icon={<Dot on={online} />} title={online ? "Live" : "Offline"}>{trouble ?? (who === "public" ? "Anyone with the link can open it." : "Only you can open it.")}</Heading>
      <div className="flex gap-2">
        <button type="button" onClick={() => void openUrlInExternalBrowser(site.url)} title={`Open ${site.url}`} className={cn("flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-md border px-2 text-xs text-foreground transition-colors hover:bg-state-hover", LINE)}>
          <span className="truncate">{site.url.replace(/^https?:\/\//, "")}</span>
          <Icon name="ArrowUpRight" className="ml-auto size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        </button>
        <Button ref={main} type="button" size="sm" className={cn("h-8 min-w-[84px] gap-1.5 px-2.5", WHITE)} onClick={() => void copy()}><Icon name={copied ? "Check" : "Copy"} className="size-3.5" aria-hidden />{copied ? "Copied" : "Copy"}</Button>
      </div>
      <WhoToggle value={who} disabled={change.isPending || publishing} onChange={(action) => change.mutate({ action })} />
      {site.local ? <p className="text-xs text-muted-foreground">It calls a local server, so parts of it won’t work for visitors.</p> : null}
      {site.status === "grace" || site.status === "paused" ? <Button type="button" className={WHITE} onClick={() => openUpgrade("publish_site")}>Keep it online</Button> : null}
      <Trouble thread={thread} change={change} error={state.error} publishing={publishing} close={close} deploy={`room-cli deploy --name ${site.slug}`} onRetry={onUpdate} />
      <div className="flex items-center gap-x-3 border-t border-foreground/10 pt-3 text-xs">
        {confirming ? (
          <>
            <span className="text-muted-foreground">{pending === "delete" ? "Taking it offline…" : "Delete the site and its files?"}</span>
            <button type="button" disabled={change.isPending} onClick={() => setConfirming(false)} className="ml-auto cursor-pointer text-muted-foreground hover:text-foreground disabled:opacity-50">Cancel</button>
            <button type="button" disabled={change.isPending} onClick={() => change.mutate({ action: "delete" })} className="cursor-pointer text-destructive-text hover:underline disabled:opacity-50">Take offline</button>
          </>
        ) : (
          <>
            {publishing ? <span className="flex items-center gap-1.5 text-foreground"><Spin />{stepLabel(step)}</span> : (
              <>
                <span className="text-muted-foreground">Updated {formatRelativeTime({ timestamp: site.updatedAt, now: Date.now() })}</span>
                <button type="button" disabled={change.isPending} onClick={onUpdate} className="flex cursor-pointer items-center gap-1 text-foreground hover:underline disabled:opacity-50"><Icon name="RotateCcw" className="size-3" aria-hidden />Update</button>
              </>
            )}
            <button type="button" disabled={change.isPending || publishing} onClick={() => setConfirming(true)} className="ml-auto cursor-pointer text-muted-foreground hover:text-destructive-text disabled:opacity-50">Take offline</button>
          </>
        )}
      </div>
    </div>
  );
}

/** Why the last step failed, and the way out. `children`: the card's own button, unless the way out replaces it. */
function Trouble({ thread, change, error, publishing, close, deploy, onRetry, children }: Pick<CardProps, "thread" | "change" | "publishing" | "close"> & { error: ThreadPublish["error"]; deploy: string; onRetry: () => void; children?: ReactNode }) {
  const send = useSendThreadMessage();
  const client = useQueryClient();
  const problem = change.error ? { code: "", message: getMutationErrorMessage({ error: change.error, fallbackMessage: "That didn’t work. Try again." }), output: undefined, folder: undefined } : error;
  if (!problem || publishing) return children;
  const ask = (text: string) => send.mutate({ id: thread.id, input: [{ type: "text", text, mentions: [] }], mode: "queue-if-active", requestId: crypto.randomUUID() }, {
    onSuccess: () => { void client.invalidateQueries({ queryKey: threadPublishKey(thread.id) }); close(); },
    onError: (error) => appToast.error(getMutationErrorMessage({ error, fallbackMessage: "The message could not be sent." })),
  });
  const { text, hasLink } = splitUpgradeLink(problem.message), output = problem.output ?? "", log = output.slice(Math.max(0, output.search(/^.*error/im)));
  return (
    <>
      <p role="alert" className="text-xs text-foreground">{text}</p>
      {problem.code === "site_build_failed" ? (
        <>
          {log ? <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md bg-foreground/6 p-2 font-mono text-[11px] leading-4 text-muted-foreground">{log}</pre> : null}
          <div className="flex gap-2">
            <Button type="button" disabled={send.isPending} className={cn("flex-1", WHITE)} onClick={() => ask(`The build fails, so this site can't go online yet. Fix it, then run \`${deploy}\`.\n\n\`\`\`\n${log}\n\`\`\``)}>Ask the agent to fix it</Button>
            <Button type="button" variant="ghost" className={RING} onClick={onRetry}>Try again</Button>
          </div>
        </>
      ) : problem.code === "site_needs_build" ? (
        // The agent builds it in its own sandbox. The app publishes it then, so it never runs the project's code itself.
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Build the site in ${problem.folder ? `\`${problem.folder}\`` : "this project"} so it can go online. Only build it: I'll publish it from the browser.`)}>Ask the agent to build it</Button>
      ) : problem.code === "site_needs_server" ? (
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Put this app online with \`${deploy}\`. Cloudroom Hosting serves static files only, so first make it build to static files, if it can work without a server (in Next.js: \`output: "export"\`). If it can't, change nothing and tell me why.`)}>Ask the agent for a static version</Button>
      ) : problem.code === "site_other_files" ? (
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Put this site online with \`${deploy}\`. Its folder also holds files that aren't part of the site, so first put only what the page needs in a folder of its own, and deploy that. Leave out notes, data and keys.`)}>Ask the agent to publish it</Button>
      ) : hasLink ? (
        <Button type="button" className={WHITE} onClick={() => openUpgrade("publish_site")}>{/credits/i.test(text) ? "Get more credits" : "Upgrade"}</Button>
      ) : children}
    </>
  );
}
