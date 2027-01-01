import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useMutation, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Arrow } from "@radix-ui/react-popover";
import { atom, useAtom } from "jotai";
import type { HostedSite, ThreadPublish } from "@cloudroom/sdk";
import type { ThreadResponse } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { WHITE_BUTTON_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCornerState } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { ToggleGroup, ToggleGroupItem } from "@cloudroom/shared-ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { appToast } from "@/components/ui/app-toast";
import { useSendThreadMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { threadPublishKey, useCloudroomAccount, useCloudroomSignIn, useThreadPublish } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useBrowserDimmingOverlay } from "@/hooks/useBrowserDimmingModal";
import { askToPublish, HOSTING_PRICE, hostedSitesQuery, refreshSites } from "@/hooks/useThreadSite";
import { getLocalStorage } from "@/lib/settings/storage";
import { useClipboardCopy } from "@/lib/composer/clipboard";
import { recordFeatureUse } from "@/lib/feature-usage";
import { hostedPages, isCloudPreviewUrl } from "@/lib/links/addresses";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { inNativeApp } from "@/lib/native-app";
import { sendCorner, useCard, useCardBudget } from "@/lib/popups";
import { formatRelativeTime } from "@/lib/threads/time";
import { sdk } from "@/lib/net/sdk";
import { openUpgrade, splitUpgradeLink, useUpgradePromptViewed } from "@/lib/upgrade-prompt";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

/** The website's own rule (web/lib/hosting-auth.ts). */
const SLUG = /^[a-z0-9][a-z0-9-]{1,46}[a-z0-9]$/;
/** Same words as the Sites & files plugin. */
const TROUBLE: Record<string, string> = {
  grace: "Pauses or turns private soon: it needs credits, and a paid plan to be public.",
  paused: "Paused: out of credits.",
  killed: "Turned off by Cloudroom.",
};
type Who = "private" | "public";
/** A publish without `public` is an update: the address keeps who can open it. */
type Change = { action: "publish"; slug: string; public?: boolean } | { action: Who | "delete" };

// White and neutral gray only (David), so never --primary here.
export const RING = "focus-visible:ring-foreground/50";
export const WHITE = cn(RING, WHITE_BUTTON_CLASS);
const BUSY = "border-transparent bg-foreground/15 text-foreground disabled:opacity-100";
export const LINE = "border-foreground/22";

const NOTE = "rounded-lg border border-menu-border bg-menu-surface text-popover-foreground shadow-menu";
const Fact = ({ icon, children, action }: { icon: string; children: ReactNode; action?: ReactNode }) => (
  <li className="flex gap-2"><Icon name={icon} className="mt-px size-3.5 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0 flex-1">{children}</span>{action}</li>
);
const Dismiss = ({ className, onClick }: { className: string; onClick: () => void }) => (
  <button type="button" aria-label="Dismiss" onClick={onClick} className={cn("flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:ring-2", RING, className)}><Icon name="X" className="size-3.5" aria-hidden /></button>
);
/** Shown before the click that puts a new page online: what it does, and the price. */
const FirstNote = ({ slug }: { slug: string }) => (
  <TooltipContent side="bottom" align="start" className={cn(NOTE, "w-[298px] rounded-xl px-4 py-3 leading-[1.4]")}>
    <p className="text-[13px] font-medium">Cloudroom hosts this page for you</p>
    <ul className="mt-2 grid gap-1.5 text-muted-foreground">
      <Fact icon="Globe"><span className="text-foreground">{slug}.cloudroom.page</span></Fact>
      <Fact icon="Laptop">Stays online when your laptop is closed</Fact>
      <Fact icon="Lock">Only you can open it, until you share it</Fact>
    </ul>
    <p className="mt-2.5 border-t border-foreground/10 pt-2 text-[11px] text-subtle-foreground">{HOSTING_PRICE}</p>
  </TooltipContent>
);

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

/** The chat's state as this page's own. A chat remembers one site, so one from another page isn't this page's, and an HTML
 *  file has its own address (`name`). Null: the chat has its project's site online, so its HTML files keep a plain link. */
function stateOf(chat: ThreadPublish, url: string, name?: string): ThreadPublish | null {
  // A hosted link shares the chat's own site. When that needs an update, the page it comes from offers it.
  if (hostedPages(url).length > 0) return chat.site?.url === url ? { ...chat, behind: false } : null;
  const from = chat.site?.folder?.startsWith("file:") ? chat.site.folder : null, file = url.startsWith("file:") ? url : null;
  if (file && chat.site && !from) return null;
  const site = from === file ? chat.site : null;
  return { ...chat, site, behind: site !== null && chat.behind, form: name && !chat.step && !chat.error ? { slug: name } : chat.form };
}

/** The button each chat's site was last changed from, so only its card opens when a publish fails. */
const startedFrom = new Map<string, "pill" | "browser" | "site">();
/** The chat whose Deploy button puts the account's first site online, until the card that explains it closes. */
const firstSiteAtom = atom<string | null>(null);

/**
 * Puts a localhost page online at `<name>.cloudroom.page` (docs/scopes/hosting-offering.md#publish-button): the built-in
 * browser's Deploy button or, with `link`, a pill around that link in a reply. `link()` is the reply's own link, and
 * `link(to)` a short one. `pages`: every page the newest replies link to, whose first one we can host gets the pill, and
 * `links` this reply's own. One can be an HTML file the agent made, as a `file:` address (#a-page-the-agent-made there).
 * One of `sites` is already online: when it is the chat's own, its pill shares it (#when-the-agent-deploys there).
 * `visible`: the page is on screen, so the card may cover it.
 */
export function PublishSite({ threadId, url, pages = [], links = [], sites = [], visible = true, link }: { threadId: string; url: string; pages?: string[]; links?: string[]; sites?: string[]; visible?: boolean; link?: (to?: string) => ReactNode }) {
  const thread = useThread(threadId).data;
  const account = useCloudroomAccount().data;
  // A sandbox's preview link belongs to its Cloud thread, and any other localhost page to a Local one. The native app may show no price.
  const hosted = sites.includes(url);
  const off = !thread || thread.archivedAt !== null || !account || (account.selfHosted && !account.account) || (link && inNativeApp()) || (!hosted && !url.startsWith("file:") && (thread.executionTarget === "cloud") !== isCloudPreviewUrl(url));
  // Every reply can build or change the site, so its pages are looked at again after each one.
  const found = useQuery({ queryKey: ["cloudroom-publishable", threadId, pages, thread?.latestAttentionAt], enabled: !off && !hosted && pages.length > 0 && thread.runtime.displayStatus === "idle", staleTime: Infinity, placeholderData: (last) => last, queryFn: () => sdk.cloudroom.publishable(threadId, pages) }).data;
  // Only the page that can go online gets a button. While that isn't known, a page that is alone does: its site may be online.
  if (off || (link && !hosted && (found ? found.url !== url : found === false || links.length > 1))) return link?.();
  return <PublishButton key={thread.id} thread={thread} url={url} needsBuild={found ? found.needsBuild : undefined} name={found ? found.slug : undefined} sites={sites} visible={visible} link={link} signedIn={account.account !== null} free={account.plan === "free"} />;
}

function PublishButton({ thread, url, needsBuild, name, sites: linked, visible, link, signedIn, free }: { thread: ThreadResponse; url: string; needsBuild?: boolean; name?: string; sites: string[]; visible: boolean; link?: (to?: string) => ReactNode; signedIn: boolean; free: boolean }) {
  const hosted = linked.includes(url), file = url.startsWith("file:"), from = hosted ? "site" : link ? "pill" : "browser";
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const [firstSite, setFirstSite] = useAtom(firstSiteAtom);
  const shown = open && visible;
  useBrowserDimmingOverlay(shown);

  const queryKey = threadPublishKey(thread.id);
  const { data: chat, isPending, refetch } = useThreadPublish(thread.id), state = chat && stateOf(chat, url, name);
  const slug = state?.site?.slug;
  // The end of a reply can leave the site behind its code, so it is read again.
  const readAt = useRef(thread.latestAttentionAt);
  useEffect(() => {
    if (readAt.current !== thread.latestAttentionAt) void refetch();
    readAt.current = thread.latestAttentionAt;
  }, [thread.latestAttentionAt, refetch]);
  // The website is asked once each time the card opens: a site can change elsewhere. The app's server follows its answer
  // (followSites in hosting-tab.ts), so the thread's site is read again after it.
  const sites = useQuery({ ...hostedSitesQuery, enabled: shown && signedIn, staleTime: 0 });
  useEffect(() => { if (shown && sites.dataUpdatedAt) void refetch(); }, [shown, sites.dataUpdatedAt, refetch]);
  const change = useMutation({
    mutationFn: async (input: Change) => {
      if (input.action === "publish") return sdk.cloudroom.publishPage(thread.id, { url, slug: input.slug, public: input.public });
      await sdk.cloudroom.hosting(input.action === "delete" ? { action: "delete", slug } : { action: "set-visibility", slug, visibility: input.action });
      return sdk.cloudroom.threadPublish(thread.id);
    },
    // A read from before the change would put the old state back.
    onMutate: ({ action }) => {
      startedFrom.set(thread.id, from);
      // A new site's deploy reads the account's sites right before it.
      if (action === "publish") setFirstSite(!slug && client.getQueryData<HostedSite[]>(hostedSitesQuery.queryKey)?.every((one) => one.deployBytes === 0) ? thread.id : null);
      return client.cancelQueries({ queryKey });
    },
    onSuccess: (value, { action }) => {
      client.setQueryData(queryKey, value);
      if (action === "delete") client.setQueryData<HostedSite[]>(hostedSitesQuery.queryKey, (all) => all?.filter((one) => one.slug !== slug));
      if (action !== "publish") refreshSites(client);
    },
    onError: () => setOpen(true),
  });
  const step = state?.step ?? null, failed = state?.error ?? null;
  const main = useRef<HTMLButtonElement>(null);
  const oneClick = useOneClick({ thread, file, hosted, needsBuild, signedIn, state, publish: change.mutate, openCard: () => setOpen(true) });
  const [again, setAgain] = useState(false), [chatWindow, setChatWindow] = useState<Element>();
  const publishing = step !== null || oneClick.busy || (change.isPending && change.variables.action === "publish");
  const bubble = useFirstPageBubble(`${thread.id} ${url}`, file && oneClick.offered && !publishing && !shown && !again && signedIn && Date.now() - thread.latestAttentionAt < DAY);
  const wasBusy = useRef(false);
  // What its card says is only true of a private page that works on its own. Share's card has the words for any other.
  const first = firstSite === thread.id && state?.site?.status === "active" && state.site.visibility === "private" && !state.site.local;
  // A publish that fails after its card was closed opens it again. So does the account's first site, once it is online.
  useEffect(() => {
    if (wasBusy.current && step === null && !again && !hosted && (startedFrom.get(thread.id) ?? from) === from) {
      if (failed || first) setOpen(true);
      if (!failed) refreshSites(client);
    }
    wasBusy.current = step !== null;
  }, [step, failed, first, client, again, hosted, from, thread.id]);
  // Its pill comes in a blink, so the plain link never flashes.
  if (hosted && isPending) return <span className="invisible">{link?.()}</span>;
  if (!state || again) return link?.();
  const { site } = state;
  if (link && (bubble.waiting || (!shown && !site && !publishing && !oneClick.offered))) return link();
  const online = site !== null && site.status !== "paused" && site.status !== "killed";
  const due = site !== null && state.behind && signedIn && thread.runtime.displayStatus === "idle";
  const label = site ? (online ? "Live" : "Offline") : publishing ? "Deploying" : "Deploy";
  const close = () => { setOpen(false); change.reset(); if (site) setFirstSite(null); };
  // Only the agent knows where the site it deployed comes from.
  const update = () => { if (hosted) { oneClick.start(); close(); } else if (site) change.mutate({ action: "publish", slug: site.slug }); };
  const card = { thread, free, publishing, step, change, state, main, close };
  // The pill's button opens the card once the site is up to date. Before that it puts it online right away.
  const acts = !shown && !publishing && (!site || due), live = online && !due && !publishing;
  // The same site's own link has the pill then, unless this one was just used.
  if (link && !hosted && live && !shown && linked.includes(site.url) && startedFrom.get(thread.id) !== from) return link();
  // A reply that repeats its link gets one pill, on the first.
  const kind = hosted ? "site" : "page";
  const once = (pill: HTMLElement | null) => {
    if (pill && pill !== (pill.closest("[data-message-column]")?.querySelector(`[data-publish-pill=${kind}]`) ?? pill)) setAgain(true);
    else if (pill) setChatWindow(pill.closest("[data-thread-window]") ?? undefined);
  };
  if (link && bubble.open) {
    return (
      <Popover open>
        <PopoverAnchor asChild><span data-publish-pill={kind} ref={once} className="dark:[&_a]:text-white">{link()}</span></PopoverAnchor>
        <PopoverContent side="top" align="start" alignOffset={-14} sideOffset={0} arrowPadding={14} collisionBoundary={chatWindow} collisionPadding={8} hideWhenDetached dismissOnOutsideInteraction={false} aria-label="Put this page online" onOpenAutoFocus={(event) => event.preventDefault()} onCloseAutoFocus={(event) => event.preventDefault()} onEscapeKeyDown={() => bubble.close("closed")} className="flex h-9 w-auto max-w-(--radix-popover-content-available-width) items-center gap-2 rounded-xl border-menu-border bg-menu-surface py-0 pr-1.5 pl-3 text-[13px] whitespace-nowrap shadow-menu">
          <Arrow asChild><span className="size-2.5 -translate-y-1/2 rotate-45 border-r border-b border-menu-border bg-menu-surface" aria-hidden /></Arrow>
          <Icon name="Lock" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 truncate text-muted-foreground">Preview it privately at <span className="font-medium text-foreground">{state.form.slug}.cloudroom.page</span></span>
          <Tooltip>
            <TooltipTrigger asChild>
              <button type="button" onClick={() => { bubble.close("opened"); oneClick.start(); }} className={cn("ml-1.5 flex h-[26px] shrink-0 cursor-pointer select-none items-center rounded-lg px-2.5 text-xs font-medium outline-none focus-visible:ring-2", WHITE)}>Deploy</button>
            </TooltipTrigger>
            <FirstNote slug={state.form.slug} />
          </Tooltip>
          <Dismiss className="-ml-1" onClick={() => bubble.close("closed")} />
        </PopoverContent>
      </Popover>
    );
  }
  return (
    <>
      {!link && site && (due || publishing) ? (
        <Button type="button" size="sm" disabled={publishing} aria-label={publishing ? "Updating the site" : "Update the site"} onClick={update} className={cn("ml-0.5 h-7 min-w-[74px] shrink-0 rounded-full px-3 text-xs", publishing ? BUSY : WHITE)}>
          {publishing ? <Spin /> : "Update"}
        </Button>
      ) : null}
      <Popover open={shown} onOpenChange={(next) => next ? setOpen(true) : close()}>
        {link ? (
          <span data-publish-pill={kind} ref={once} className={cn("relative -top-px inline-flex h-7 max-w-full indent-0 items-center rounded-full bg-foreground/8 p-[3px] align-middle text-[13px] leading-5 text-foreground", hosted ? "my-0.5" : "-my-1")}>
            <span className="flex min-w-0 items-center gap-1.5 px-2.5 [&_a]:truncate [&_a]:no-underline [&_a>svg]:hidden"><Icon name={!live && !hosted ? (file ? "FileCode" : "Laptop") : site?.visibility === "public" ? "Globe" : "Lock"} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />{link(live ? site?.url : file ? undefined : url)}</span>
            <Tooltip>
              <TooltipTrigger asChild>
                <PopoverTrigger asChild>
                  <button type="button" disabled={publishing} onClick={(event) => { if (acts) { event.preventDefault(); oneClick.start(); } }} className={cn("flex h-full shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-full px-2.5 font-medium outline-none focus-visible:ring-2", publishing ? "text-muted-foreground" : WHITE)}>
                    {publishing ? <><Spin />{site ? "Updating" : "Deploying"}</> : due ? "Update" : site ? <>{online ? "Share" : label}<Icon name="ChevronDown" className="size-3 opacity-70" aria-hidden /></> : label}
                  </button>
                </PopoverTrigger>
              </TooltipTrigger>
              {/* The price shows before the click that starts it. */}
              {!acts ? null : site ? <TooltipContent side="bottom" className={NOTE}>Puts the newest version online.</TooltipContent> : <FirstNote slug={state.form.slug} />}
            </Tooltip>
          </span>
        ) : (
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="sm" aria-label={label} className={cn("h-7 shrink-0 gap-1.5 px-2 text-xs", RING, site || publishing ? "text-foreground" : "text-muted-foreground hover:text-foreground")}>
              {site ? <Dot on={online} /> : publishing ? <Spin /> : <Icon name="Globe" className="size-3.5" />}
              {/* A narrow panel keeps its room for the page's address. */}
              <span className="@max-sm/browser-bar:hidden">{label}</span>
            </Button>
          </PopoverTrigger>
        )}
        <PopoverContent align="end" sideOffset={6} collisionBoundary={chatWindow} collisionPadding={{ left: 24, right: 8 }} mobileTitle="Deploy this site" autoFocusRef={main} onFocusOutside={(event) => { if (first) event.preventDefault(); }} className="w-[340px] rounded-xl border-menu-border bg-menu-surface p-4 shadow-menu">
          {!signedIn ? <SignInCard main={main} live={site !== null} /> : site ? <LiveCard {...card} site={site} first={first} shown={shown} online={online} onUpdate={update} /> : <PublishForm {...card} sites={sites} />}
        </PopoverContent>
      </Popover>
    </>
  );
}

const DAY = 86_400_000, BUBBLE_SHOWN_KEY = "cloudroom.pageBubble.shown";
/** The page whose bubble shows. Null: none was asked for since the app started. "done": it was answered, or may not show. */
const bubbleAtom = atom<{ id: string; asking: boolean } | "done" | null>(null);

/** The first page an account's agent makes gets a bubble that points at its link, once; every later one gets the pill
 *  (David, 2026-12-21). It takes its turn with the cards above the chat input and at the top right, where it could cover one.
 *  `waiting`: it may still show, so the link stays plain for a moment. */
function useFirstPageBubble(id: string, wants: boolean) {
  const [bubble, setBubble] = useAtom(bubbleAtom), { left } = useCardBudget();
  const small = useIsCompactViewport(), touch = usePointerCoarse(), corner = useCornerState().shown !== null;
  const may = wants && !small && !touch && !corner && (bubble === null ? getLocalStorage()?.getItem(BUBBLE_SHOWN_KEY) !== "1" && left : bubble !== "done" && bubble.id === id);
  const first = useCard("page", may);
  useEffect(() => {
    if (!first || bubble !== null) return;
    setBubble({ id, asking: true });
    void sendCorner("page", "1", "shown").then((ok) => {
      if (ok) getLocalStorage()?.setItem(BUBBLE_SHOWN_KEY, "1");
      setBubble(ok ? { id, asking: false } : "done");
    });
  }, [first, bubble, id, setBubble]);
  const asked = bubble !== null && bubble !== "done" && !bubble.asking;
  return { open: first && asked, waiting: may === null || (first && !asked), close: (answer: "opened" | "closed") => { setBubble("done"); void sendCorner("page", "1", answer); } };
}

/** A message to the agent, which waits its turn while it works. */
const message = (id: string, text: string) => ({ id, input: [{ type: "text" as const, text, mentions: [] }], mode: "queue-if-active" as const, requestId: crypto.randomUUID() });
/** Chats whose pill was counted since the app started. */
const counted = new Set<string>();

/** The pill's Deploy or Update, in one click. A new site goes to a new address and only its user can open it. When that
 *  isn't clear, or a touch screen can't show the price first, it opens the card. `needsBuild`: known once the page can go online. */
function useOneClick({ thread, file, hosted, needsBuild, signedIn, state, publish, openCard }: { thread: ThreadResponse; file: boolean; hosted: boolean; needsBuild?: boolean; signedIn: boolean; state?: ThreadPublish | null; publish: (input: Change) => void; openCard: () => void }) {
  const client = useQueryClient(), send = useSendThreadMessage(), touch = usePointerCoarse();
  const { id, latestAttentionAt } = thread, idle = thread.runtime.displayStatus === "idle", cloud = thread.executionTarget === "cloud";
  const used = cloud ? "cloud_sandbox" : "local", site = state?.site;
  const offered = idle && site === null && needsBuild !== undefined;
  useEffect(() => {
    if (!offered || counted.has(id)) return;
    counted.add(id);
    recordFeatureUse(file ? "page_pill" : "site_pill", used);
  }, [offered, file, id, used]);
  // The agent is on it until its turn ends, which moves `latestAttentionAt`, or the user stops it.
  const [asked, setAsked] = useState(false);
  useEffect(() => idle ? undefined : () => setAsked(false), [idle, latestAttentionAt]);
  const start = useMutation({
    meta: { errorMessage: "The message could not be sent." },
    mutationFn: async () => {
      recordFeatureUse(file ? "page_pill_click" : "site_pill_click", used);
      const slug = site?.slug ?? state!.form.slug;
      if (!site) {
        const mine = signedIn && !touch ? await client.fetchQuery({ ...hostedSitesQuery, staleTime: 0 }).catch(() => null) : null;
        if (!mine || mine.some((one) => one.slug === slug && one.deployBytes > 0)) return openCard();
      }
      if (!hosted && (cloud || !needsBuild)) return publish({ action: "publish", slug, public: site ? undefined : false });
      await send.mutateAsync(message(id, askToPublish(slug, { live: site?.url })));
      setAsked(true);
    },
  });
  return { offered, busy: start.isPending || asked, start: () => start.mutate() };
}

type CardProps = {
  thread: ThreadResponse;
  /** On the Free plan, where only the user can open a site. */
  free: boolean;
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
      <Heading icon={<Icon name="Globe" className="size-4" />} title={live ? "This site is live" : "Deploy this site"}>{live ? "Sign in to Cloudroom to manage it." : "Sign in to Cloudroom to put it online."}</Heading>
      <Button ref={main} type="button" disabled={signIn.isPending} className={WHITE} onClick={() => signIn.mutate("signIn")}>Sign in</Button>
    </div>
  );
}

function PublishForm({ thread, free, publishing, step, change, state, main, close, sites }: CardProps & { sites: UseQueryResult<HostedSite[]> }) {
  const [typed, setTyped] = useState<string | null>(null);
  const [picked, setPicked] = useState<ThreadPublish["form"]>();
  const slug = typed ?? state.form.slug;
  const replaces = sites.data?.find((one) => one.slug === slug && one.deployBytes > 0);
  // A site that is online keeps who can open it, unless that was picked at its own address.
  const choice = picked ?? state.form, open = replaces && choice.slug !== slug ? undefined : choice.public;
  const who: Who = (open ?? replaces?.visibility === "public") ? "public" : "private";
  const upgrade = free && who === "public";
  useUpgradePromptViewed(upgrade ? "publish_site" : null);
  // What is online comes first, so no site is replaced without a word. The button keeps the focus meanwhile.
  const ready = !publishing && !sites.isFetching && SLUG.test(slug);
  const publish = () => { if (sites.isError) void sites.refetch(); else if (ready) change.mutate({ action: "publish", slug, public: open }); };
  return (
    <form className="grid grid-cols-1 gap-3" onSubmit={(event) => { event.preventDefault(); if (upgrade) openUpgrade("publish_site"); else publish(); }}>
      <Heading icon={<Icon name="Globe" className="size-4" />} title="Deploy this site">Stays online when your laptop is closed.</Heading>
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
      <WhoToggle value={who} disabled={publishing} onChange={(next) => setPicked({ slug, public: next === "public" })} />
      <Trouble thread={thread} change={change} error={sites.isError ? { code: "", message: "Your sites could not be checked, so nothing can go online yet." } : slug === state.form.slug ? state.error : null} publishing={publishing} close={close} deploy={`${who === "private" && replaces?.visibility === "public" ? `room-cli deploy private ${slug} && ` : ""}room-cli deploy --name ${slug}${who === "public" ? " --public" : ""}`} onRetry={publish}>
        {upgrade ? (
          <Button ref={main} type="submit" className={WHITE}>Upgrade to share it</Button>
        ) : (
          <Button ref={main} type="submit" disabled={publishing || !SLUG.test(slug)} aria-disabled={!ready} className={publishing ? BUSY : cn(WHITE, "aria-disabled:opacity-60")}>{publishing ? <><Spin />{stepLabel(step)}</> : sites.isError ? "Try again" : "Deploy"}</Button>
        )}
      </Trouble>
      <p className="text-center text-[11px] text-subtle-foreground">{upgrade ? "Public sites come with every paid plan." : `${HOSTING_PRICE}. Take it down any time.`}</p>
    </form>
  );
}

/** Opens by itself once an account's first site is online, and says what that means (David, 2026-12-29). Someone may be
 *  typing, so it takes no focus, and the chat box getting it back with the window doesn't close it. Letting others in turns
 *  it into Share's card, which has the link to copy and any error. */
function FirstLiveCard({ site, onClose, onShare }: { site: NonNullable<ThreadPublish["site"]>; onClose: () => void; onShare: () => void }) {
  return (
    <div className="grid grid-cols-1 gap-3">
      <div className="flex items-center gap-2 text-sm font-medium"><Dot on />Your page is live on Cloudroom<Dismiss className="-my-1 -mr-1.5 ml-auto" onClick={onClose} /></div>
      <div className="flex gap-2">
        <div className={cn("flex h-8 min-w-0 flex-1 items-center rounded-md border px-2 text-xs", LINE)}><span className="truncate">{site.url.replace(/^https?:\/\//, "")}</span></div>
        <Button type="button" size="sm" className={cn("h-8 gap-1 px-3", WHITE)} onClick={() => void openUrlInExternalBrowser(site.url)}>Open<Icon name="ArrowUpRight" className="size-3.5" aria-hidden /></Button>
      </div>
      <ul className="grid gap-2 border-t border-foreground/10 pt-3 text-xs">
        <Fact icon="Laptop">Works when your laptop is closed</Fact>
        <Fact icon="Lock" action={<button type="button" onClick={onShare} className="shrink-0 cursor-pointer text-muted-foreground underline decoration-foreground/30 underline-offset-2 hover:text-foreground">Let others in</button>}>Only you can open it</Fact>
        <Fact icon="Clock">Stays online until you take it down</Fact>
      </ul>
      <p className="-mt-0.5 text-[11px] text-subtle-foreground">{HOSTING_PRICE}</p>
    </div>
  );
}

function LiveCard({ thread, publishing, step, change, state, main, close, site, first, shown, online, onUpdate }: CardProps & { site: NonNullable<ThreadPublish["site"]>; first: boolean; shown: boolean; online: boolean; onUpdate: () => void }) {
  // It keeps explaining while it fades out, and not when it opens again.
  const [explains, setExplains] = useState(first);
  if (explains && shown && !first) setExplains(false);
  const [confirming, setConfirming] = useState(false);
  const { copied, copy } = useClipboardCopy({ text: site.url });
  const pending = change.isPending ? change.variables?.action : undefined;
  const who = pending === "private" || pending === "public" ? pending : site.visibility;
  const trouble = TROUBLE[site.status];
  if (explains) return <FirstLiveCard site={site} onClose={close} onShare={() => { setExplains(false); change.mutate({ action: "public" }); }} />;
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
      <p className="-mt-0.5 text-[11px] text-subtle-foreground">{HOSTING_PRICE}</p>
    </div>
  );
}

/** Why the last step failed, and the way out. `children`: the card's own button, unless the way out replaces it. */
function Trouble({ thread, change, error, publishing, close, deploy, onRetry, children }: Pick<CardProps, "thread" | "change" | "publishing" | "close"> & { error: ThreadPublish["error"]; deploy: string; onRetry: () => void; children?: ReactNode }) {
  const send = useSendThreadMessage();
  const client = useQueryClient();
  const problem = change.error ? { code: "", message: getMutationErrorMessage({ error: change.error, fallbackMessage: "That didn’t work. Try again." }), output: undefined, folder: undefined } : error;
  if (!problem || publishing) return children;
  const ask = (text: string) => send.mutate(message(thread.id, text), {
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
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Build the site in ${problem.folder ? `\`${problem.folder}\`` : "this project"} so it can go online. Only build it: I'll deploy it from the browser.`)}>Ask the agent to build it</Button>
      ) : problem.code === "site_needs_server" ? (
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Put this app online with \`${deploy}\`. Cloudroom Hosting serves static files only, so first make it build to static files, if it can work without a server (in Next.js: \`output: "export"\`). If it can't, change nothing and tell me why.`)}>Ask the agent for a static version</Button>
      ) : problem.code === "site_other_files" ? (
        <Button type="button" disabled={send.isPending} className={WHITE} onClick={() => ask(`Put this site online with \`${deploy}\`. Its folder also holds files that aren't part of the site, so first put only what the page needs in a folder of its own, and deploy that. Leave out notes, data and keys.`)}>Ask the agent to deploy it</Button>
      ) : hasLink ? (
        <Button type="button" className={WHITE} onClick={() => openUpgrade("publish_site")}>{/credits/i.test(text) ? "Get more credits" : "Upgrade"}</Button>
      ) : children}
    </>
  );
}
