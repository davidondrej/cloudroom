import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { getDefaultStore, useAtom, useAtomValue, useSetAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { NativeSession } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { missingProviderTarget, useProviderCliInstallRunner } from "@/components/provider-cli/provider-cli-install";
import { providerCliJobKey } from "@/components/provider-cli/provider-cli-install-store";
import { AppLogo, chatCount, reportImport } from "@/components/settings/ImportChats";
import { PROVIDER_LOGIN_EVENT } from "@/components/settings/ProviderLoginButton";
import { appToast } from "@/components/ui/app-toast";
import { importProgressAtom, useImportSessions } from "@/hooks/queries/cloudroom-queries";
import { useSidebarProjects } from "@/hooks/queries/sidebar-navigation-query";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
} from "@/lib/shell/visibility";
import { useOnboardingOpen } from "@/lib/popups";
import { getThreadRoutePath } from "@cloudroom/client-core";
import { sdk } from "@/lib/net/sdk";
import { ghostRowsAtom, sidebarOrganizationModeAtom } from "./sidebarCollapsedAtoms";

// Ghost chats (docs/scopes/ghost-chats.md): the empty part of a new user's sidebar shows their chats from other agent apps,
// faded, with one button that imports them. The same spot helps them sign in. The server picks what to offer.
type Ask = "import" | "connect";
interface GhostChat { harness: NativeSession["harness"]; id: string; title: string; projectId: string | null; project: string }
interface GhostAgent { id: string; name: string; needs: "install" | "update" | "login" | null }
type Offer = { ask: "import"; chats: GhostChat[] } | { ask: "connect"; choose: boolean; agents: GhostAgent[] };

const PATH = "/api/v1/cloudroom/ghost-chats", KEY = "cloudroom-ghost-chats";
const ROW = 30, GROUP = 44, BUTTON = 64;
const LABEL = "mb-1 flex h-6 items-center justify-between pl-2 text-xs text-muted-foreground";
const ROW_CLASS = "flex h-(--room-sidebar-row-height) w-full items-center gap-1.5 rounded-md px-2 text-left text-sm text-sidebar-foreground";

/** One install in five is held out, to measure the effect. */
const savedAtom = atomWithStorage<{ closed: Ask[]; turn: boolean; heldOut: boolean }>(
  "cloudroom.ghostChats", { closed: [], turn: false, heldOut: Math.random() < 0.2 }, undefined, { getOnInit: true },
);
/** This file loads once per app start. Two open asks take turns by start, and closing one brings up the other only at the next. */
const { closed, turn, heldOut } = getDefaultStore().get(savedAtom);
getDefaultStore().set(savedAtom, (saved) => ({ ...saved, turn: !turn }));
const reported = new Set<string>();

function report(ask: Ask, action: "viewed" | "clicked" | "closed" | "done" | "held_out", agent?: string) {
  void fetchWithAppSurface(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ask, action, agent }) }).catch(() => undefined);
}

/** The newest chats that fit in the empty space, so real threads never move out of view. */
function fit(chats: GhostChat[], free: number) {
  const groups = new Set<string>();
  let left = free - BUTTON;
  const end = chats.findIndex(({ projectId, project }) => {
    left -= projectId || groups.has(project) ? ROW : ROW + GROUP;
    groups.add(project);
    return left < 0;
  });
  return end === -1 ? chats : end > 1 ? chats.slice(0, end) : [];
}

/** The sidebar's empty height, counted as if no faded chat or hover-only button were there. No deps: when chats land, it's right before anything is drawn. */
function useFreeHeight(root: RefObject<HTMLElement | null>, on: boolean) {
  const [free, setFree] = useState(0);
  useLayoutEffect(() => {
    const box = root.current?.parentElement, list = box?.firstElementChild;
    if (!on || !box || !(list instanceof HTMLElement)) return;
    const measure = () => setFree([...list.querySelectorAll<HTMLElement>("[data-ghost-chats], [data-hover-room]")]
      .reduce((sum, rows) => sum + rows.offsetHeight, box.clientHeight - list.offsetHeight));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    observer.observe(list);
    return () => observer.disconnect();
  });
  return free;
}

/** `lit`: while an import runs, the chats it has reached. */
function GhostRows({ chats, lit, open, className }: { chats: GhostChat[]; lit: string[] | undefined; open: (chat: GhostChat) => void; className?: string }) {
  return <div data-ghost-chats="" className={cn("grid gap-0.5", className)}>
    {chats.map((chat) => (
      <button key={chat.id} type="button" title="Not imported yet. Click to import and open it." disabled={lit !== undefined} onClick={() => open(chat)}
        className={cn(ROW_CLASS, "transition-opacity", !lit?.includes(chat.id) && "opacity-40 enabled:hover:bg-sidebar-accent enabled:hover:opacity-90")}>
        <AppLogo id={chat.harness} className="size-3.5" />
        <span className="truncate">{chat.title}</span>
      </button>
    ))}
  </div>;
}

/** Sits right after the thread list, in the same scroll area. Not there during setup, which can change what to offer. */
export function GhostChats() {
  return useOnboardingOpen() ? null : <Ghosts />;
}

function Ghosts() {
  const root = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const client = useQueryClient();
  const { localHostId } = useHostDaemon();
  const [saved, save] = useAtom(savedAtom);
  const byProject = useAtomValue(sidebarOrganizationModeAtom) === "project";
  const query = useQuery({
    // gcTime 0: back from setup or Settings, it asks again instead of showing an old answer.
    queryKey: [KEY, localHostId], enabled: localHostId !== null && byProject, retry: false, staleTime: 10_000, gcTime: 0,
    queryFn: async ({ signal }) => {
      const response = await fetchWithAppSurface(`${PATH}?${new URLSearchParams({ hostId: localHostId!, closed: closed.join(), turn: String(turn) })}`, { signal });
      if (!response.ok) throw new Error("Couldn't check for chats to import.");
      return await response.json() as Offer | null;
    },
  });
  const offer = byProject && query.data && !saved.closed.includes(query.data.ask) ? query.data : null;
  const free = useFreeHeight(root, offer !== null);

  // An imported chat is a real thread with the same title, and its new project has the same name.
  const projects = useSidebarProjects();
  const found = offer?.ask === "import" ? offer.chats : [];
  const titles = new Set(found.length ? projects.flatMap(({ threads }) => threads.map(({ title }) => title)) : []);
  const ids = new Map(projects.map(({ name, id }) => [name, id]));
  const chats = fit(found.filter(({ title }) => !titles.has(title)).map((chat) => ({ ...chat, projectId: chat.projectId ?? ids.get(chat.project) ?? null })), free);
  const agents = offer?.ask === "connect" && free > BUTTON + GROUP + ROW * offer.agents.length ? offer.agents : [];
  const visible = chats.length + agents.length > 0, show = visible && !heldOut;
  const ask = offer?.ask;
  useEffect(() => {
    if (!visible || !ask || reported.has(ask)) return;
    reported.add(ask);
    report(ask, heldOut ? "held_out" : "viewed");
  }, [visible, ask]);
  // They may sign in somewhere else, so check again when they come back to the window.
  useEffect(() => show && ask === "connect" ? subscribeToDocumentVisibility(() => {
    if (isDocumentVisible()) void client.refetchQueries({ queryKey: [KEY], stale: true });
  }) : undefined, [show, ask, client]);

  const progress = useAtomValue(importProgressAtom);
  const importSessions = useImportSessions();
  const run = async (sessions: GhostChat[], oneByOne: number) => {
    report("import", "clicked");
    const result = await importSessions.mutateAsync({ hostId: localHostId!, sessions: sessions.map(({ harness, id }) => ({ harness, id })), oneByOne });
    if (result.imported.length > 0) report("import", "done");
    return result;
  };
  const failed = (error: Error) => { appToast.error(error.message); };
  const importAll = () => { run(found, chats.length).then(reportImport, failed); };
  const open = (chat: GhostChat) => {
    run([chat], 1).then(({ imported: [thread], skipped }) => {
      if (thread) void navigate(getThreadRoutePath(thread));
      else appToast.error(skipped[0]?.reason ?? "This chat is no longer on this computer.");
    }, failed);
  };
  const lit = progress ? (importSessions.variables?.sessions ?? []).slice(0, progress.done + 1).map(({ id }) => id) : undefined;
  const setRows = useSetAtom(ghostRowsAtom);
  useLayoutEffect(() => setRows(show && chats.length ? { rows: (projectId) => {
    const own = chats.filter((chat) => chat.projectId === projectId);
    return own.length > 0 ? <GhostRows chats={own} lit={lit} open={open} className="pt-0.5" /> : null;
  } } : null));
  useEffect(() => () => setRows(null), [setRows]);

  const { busyJobKeys, startInstall } = useProviderCliInstallRunner();
  const connect = ({ id, name, needs }: GhostAgent) => {
    const works = async () => {
      void query.refetch();
      const ready = await sdk.system.providerStates({ hostId: localHostId!, providerId: id })
        .then(({ providers }) => providers.some((agent) => agent.providerId === id && agent.status === "ready"), () => false);
      if (ready) report("connect", "done", id);
      return ready;
    };
    const signIn = () => window.dispatchEvent(new CustomEvent(PROVIDER_LOGIN_EVENT, { detail: { providerId: id, hostId: localHostId, onDone: () => void works() } }));
    report("connect", "clicked", id);
    if (needs === "install" || needs === "update") {
      const target = missingProviderTarget({ id, displayName: name });
      // It may be signed in already, from its desktop app or before the update.
      startInstall({ hostId: localHostId!, issue: { ...target, action: { ...target.action, kind: needs } }, onInstalled: () => void works().then((ready) => ready || signIn()) });
    } else signIn();
  };
  const installing = (id: string) => busyJobKeys.has(providerCliJobKey(localHostId ?? "", id));
  const label = ({ id, needs }: GhostAgent, name = "") => {
    const [todo, doing] = needs === "update" ? ["Update", "Updating"] : ["Connect", "Installing"];
    return installing(id) ? `${doing}${name}…` : `${todo}${name}`;
  };
  const close = (className: string) => (
    <button type="button" aria-label="Don't show this again" className={className}
      onClick={() => { save((current) => ({ ...current, closed: [...current.closed, ask!] })); report(ask!, "closed"); }}>
      <Icon name="X" className="size-3.5" aria-hidden />
    </button>
  );

  const running = progress && progress.total > 1 ? progress : null;
  const next = agents.find((agent) => agent.needs);
  const choose = offer?.ask === "connect" && offer.choose;
  const groups = Map.groupBy(chats.filter((chat) => !chat.projectId), (chat) => chat.project);
  if (!offer && !running) return null;
  return <>
    {show && groups.size > 0 && (
      <div className="space-y-4 px-2 [mask-image:linear-gradient(#000_50%,transparent_120%)]">
        {[...groups].map(([project, rows]) => <div key={project}><div className={cn(LABEL, "opacity-60")}>{project}</div><GhostRows chats={rows} lit={lit} open={open} /></div>)}
      </div>
    )}
    {show && agents.length > 0 && (
      <div className="group/ghost grid gap-0.5 px-2">
        <div className={LABEL}>{choose ? <>Which one do you use?{close("grid size-6 place-items-center rounded-md opacity-0 group-hover/ghost:opacity-100 hover:bg-sidebar-accent focus-visible:opacity-100")}</> : "Agents"}</div>
        {agents.map((agent) => (
          <div key={agent.id} className={cn(ROW_CLASS, agent.needs && !choose && "opacity-40")}>
            <AppLogo id={agent.id} className="size-3.5" />
            <span className="mr-auto truncate">{agent.name}</span>
            {choose ? <Button size="sm" variant="secondary" className="h-6 px-2 text-xs" disabled={installing(agent.id)} onClick={() => connect(agent)}>{label(agent)}</Button>
              : !agent.needs && <Icon name="Check" className="size-3.5 text-muted-foreground" aria-label="Connected" />}
          </div>
        ))}
      </div>
    )}
    <div ref={root} className="pointer-events-none sticky bottom-2.5 z-80 mt-auto mb-2.5 flex justify-center">
      {running ? (
        <div role="status" className="relative flex h-9 w-[212px] items-center justify-center rounded-full bg-composer text-[13px] font-medium tabular-nums shadow-lg">
          <svg aria-hidden className="absolute inset-0 size-full" fill="none" strokeWidth="2">
            <rect x="1" y="1" width="210" height="34" rx="17" className="stroke-foreground/10" />
            <rect x="1" y="1" width="210" height="34" rx="17" pathLength="1" strokeDasharray={`${running.done / running.total} 2`} className="stroke-primary transition-[stroke-dasharray] duration-500" />
          </svg>
          {running.done} of {chatCount(running.total)}
        </div>
      ) : show && !choose && (
        <div className="group/ghost pointer-events-auto relative">
          <button type="button" disabled={progress !== null || (next && installing(next.id))} onClick={() => next ? connect(next) : importAll()}
            className="flex h-9 w-[212px] items-center justify-center gap-2 rounded-full bg-foreground text-[13px] font-medium text-background shadow-lg transition-colors enabled:hover:bg-primary enabled:hover:text-primary-foreground [&>span]:text-inherit!">
            {next ? <><AppLogo id={next.id} className="size-4" />{label(next, ` ${next.name}`)}</>
              : <>{[...new Set(found.map((chat) => chat.harness))].slice(0, 3).map((id) => <AppLogo key={id} id={id} className="size-4" />)}Import {chatCount(found.length)}</>}
          </button>
          {close("absolute top-1.5 right-1.5 grid size-6 place-items-center rounded-full text-background/60 opacity-0 group-hover/ghost:opacity-100 hover:text-background focus-visible:opacity-100")}
        </div>
      )}
    </div>
  </>;
}
