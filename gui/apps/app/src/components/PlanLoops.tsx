import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useOnboardingOpen } from "@/components/Onboarding";
import { ProviderIcon } from "@/components/plugin/ProviderIcon";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { getAppSurface } from "@/lib/app-surface";
import { CLOUD_LOGIN_FIXED_EVENT } from "@/lib/cloud-reconnect";
import { callPluginRpc, useProviders, useRoomContext } from "@/lib/plugin-sdk-hooks";
import { usePlanLoopsPopup, usePopupSlot } from "@/lib/popups";
import { getPluginPanelRoutePath } from "@/lib/route-paths";
import { openUpgrade, splitUpgradeLink } from "@/lib/upgrade-prompt";

// The 1-click Loops pop-up (ADR 20261201-134030, docs/scopes/loops.md#after-buying-a-plan):
// - New paid buyers: "You're on Pro!"
// - Existing paid users (<= 2 loops): "Put your Pro plan to work."
// - Activated Free users (Day 0-1 after local traction for 80%, 3+ active days for 20% holdout, <= 2 loops): "Turn on your first Loop." (Local only, once daily)
// Memory lives per account in the database (`cloudroom_members.popups.plan_loops`). Desktop only.
type Agent = { providerId: string; model: string; level: string };
type Loop = { id: string; name: string; description: string; runsPerDay: number; needs: string };
type Project = { id: string; name: string; gitHost: "github" | "gitlab" | null; on: string[]; agents: Record<string, Agent | null> };
type Mode = "new-paid" | "existing-paid" | "free";
type PlanLoops = { account: string; plan: string; mode: Mode; day: number; activeLoops: number; loops: Loop[]; projects: Project[] };
type Enabled = { added: number; failed: number; error: string | null };
const PLUGIN = "automations";
const NAMES: Record<string, string> = { free: "Free", pro: "Pro", super: "Super", ultra: "Ultra" };
// What each paid plan includes, in the words of planPerks() in web/lib/model.ts. Keep the two in step.
const SHARED = ["1:1 setup call", "H100 and B200 GPUs on demand"];
const PERKS: Record<string, string[]> = {
  pro: ["55,000 Cloud Credits every month", "Up to 50 concurrent Cloud agents", "Up to 20 active Loops", ...SHARED, "1 year storage"],
  super: ["180,000 Cloud Credits every month", "Up to 150 concurrent Cloud agents", "Up to 60 active Loops", "Priority Cloud capacity", ...SHARED, "2 year storage", "Priority Support"],
  ultra: ["650,000 Cloud Credits every month", "Up to 500 concurrent Cloud agents", "Up to 200 active Loops", "Highest Cloud priority", ...SHARED, "5 year storage", "Slack channel with David"],
};
/** One color per ticket. */
const INKS = ["#D97757", "#E2A72B", "#7F98F5"];
const ZIGZAG = `polygon(0 0,100% 0,${Array.from({ length: 21 }, (_, index) => `${100 - index * 5}% ${index % 2 ? "100%" : "calc(100% - 10px)"}`).join(",")})`;
const every = (runs: number) => (runs === 1 ? "once a day" : runs === 24 ? "every hour" : runs > 0 && 24 % runs === 0 ? `every ${24 / runs} h` : `${runs}× a day`);
const rpc = (method: string, input: unknown) => callPluginRpc(fetch, PLUGIN, method, input);
/** An open Loops page reloads its Cloud loops and the plan (usePlanLoopsChanged in the Loops plugin). */
const tellLoopsPage = () => window.dispatchEvent(new Event("cloudroom:plan-loops-changed"));

const row = (label: string, value: string, bold?: boolean) => (
  <p className={cn("flex items-baseline gap-2", bold && "font-bold text-[#29251e]")}>
    <span className="shrink-0">{label}</span><span className="mb-1 flex-1 border-b border-dotted border-[#29251e]/30" /><span className="shrink-0 tabular-nums">{value}</span>
  </p>
);

/** Decides when the pop-up shows: the website sent an offer, setup is closed, and no other blocking pop-up is open. */
export function PlanLoops() {
  const account = useCloudroomAccount().data;
  const user = account?.account?.id ?? null, plan = account?.plan ?? null;
  const { offer, save, refresh } = usePlanLoopsPopup();
  const prevPlan = useRef<string | null>(null);
  useEffect(() => {
    const next = user && plan ? `${user}:${plan}` : null;
    if (prevPlan.current && next && prevPlan.current !== next) refresh();
    prevPlan.current = next;
  }, [user, plan, refresh]);
  const offerMatchesPlan = offer !== null && (offer.mode === "free") === (plan === "free");
  const onboarding = useOnboardingOpen();
  const sidebar = useSidebarNavigation().data;
  const runningKey = [
    ...(sidebar?.projects ?? []),
    ...(sidebar?.personalProject ? [sidebar.personalProject] : []),
  ]
    .flatMap((project) => project.threads)
    .filter((thread) => thread.status === "active" || thread.status === "starting")
    .map((thread) => thread.id)
    .sort()
    .join(",");
  const runningIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const next = new Set(runningKey ? runningKey.split(",") : []);
    const prev = runningIdsRef.current;
    runningIdsRef.current = next;
    if (!user || plan !== "free" || offer !== null || onboarding) return;
    for (const id of prev) {
      if (!next.has(id)) {
        refresh();
        return;
      }
    }
  }, [runningKey, user, plan, offer, onboarding, refresh]);
  const { data, refetch, isFetching } = useQuery<PlanLoops | null>({
    queryKey: ["cloudroom-plan-loops", user, plan, offer?.mode, offer?.day, offer?.zeroOnly],
    enabled: !onboarding && getAppSurface() === "desktop" && user !== null && plan !== null && Boolean(NAMES[plan]) && offerMatchesPlan,
    retry: 3,
    staleTime: 10 * 60_000,
    queryFn: async () => (await rpc("plan_loops", offer)) as PlanLoops | null,
  });
  const [answered, setAnswered] = useState<string | null>(null);
  const id = data ? `${data.account}:${data.plan}:${data.mode}` : null;
  const wants = Boolean(data && data.account === user && NAMES[data.plan] && data.loops.length > 0 && data.projects.length > 0 && id !== answered && !onboarding);
  const open = usePopupSlot("plan", wants);
  if (!open || !data) return null;
  return <Tickets key={id} data={data} save={save} done={() => setAnswered(id)} refetch={refetch} checking={isFetching} />;
}

function Tickets({ data, save, done, refetch, checking }: {
  data: PlanLoops; save: (event: "enabled" | "skipped") => Promise<void>; done: () => void;
  refetch: () => Promise<unknown>; checking: boolean;
}) {
  const navigate = useNavigate();
  const { providers } = useProviders();
  const here = useRoomContext().projectId;
  const isFree = data.mode === "free";
  const [picked, setPicked] = useState<string | null>(null);
  // Free users start with 1 available loop ticked so their computer starts with a light daily loop.
  const [off, setOff] = useState<ReadonlySet<string>>(() => {
    if (!isFree) return new Set();
    const initial = data.projects.find((candidate) => candidate.id === here && candidate.on.length < data.loops.length) ?? data.projects[0];
    const first = data.loops.find((loop) => !initial?.on.includes(loop.id) && initial?.agents[loop.id])?.id ?? data.loops[0]?.id;
    return new Set(data.loops.filter((loop) => loop.id !== first).map((loop) => loop.id));
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const refresh = () => { void refetch(); };
    window.addEventListener("focus", refresh);
    window.addEventListener(CLOUD_LOGIN_FIXED_EVENT, refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(CLOUD_LOGIN_FIXED_EVENT, refresh);
    };
  }, [refetch]);
  useEffect(() => {
    void rpc("plan_loops_event", { event: "viewed", mode: data.mode }).catch(() => {});
    tellLoopsPage();
  }, [data.mode]);
  const enable = useMutation({
    mutationFn: async (input: { projectId: string; templates: string[]; execution: "cloud" | "local" }) => {
      const shown = Object.fromEntries(input.templates.map(id => [id, project.agents[id]?.providerId]));
      return await rpc("plan_loops_enable", { ...input, providers: shown, mode: data.mode, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) as Enabled;
    },
    onMutate: () => setError(null),
    onSettled: result => { if (!result || (!result.added && result.failed)) void refetch(); },
    onError: (failure) => setError(failure instanceof Error ? failure.message : "The loops could not be turned on."),
    onSuccess: (result, input) => {
      const lost = result.failed === 1 ? "One loop" : `${result.failed} loops`;
      if (result.failed > 0) setError(result.error ?? `${lost} could not be turned on. Try again.`);
      if (result.added === 0 && result.failed > 0) return;
      const name = data.projects.find((project) => project.id === input.projectId)?.name;
      const place = input.execution === "cloud" ? "in the Cloud" : "on this computer";
      if (result.failed > 0) appToast.error(result.error ?? `${lost} could not be turned on. Check Loops → Overview.`);
      if (result.added > 0) appToast.success(`${result.added} loop${result.added === 1 ? " is" : "s are"} on${name ? ` for ${name}` : ""}, ${place} — first run starting now.`);
      void save("enabled");
      done();
      tellLoopsPage();
      void navigate(getPluginPanelRoutePath({ pluginId: PLUGIN, path: "automations" }));
    },
  });
  const { loops, projects } = data, busy = enable.isPending;
  const project = projects.find((candidate) => candidate.id === picked)
    ?? projects.find((candidate) => candidate.id === here && candidate.on.length < loops.length)
    ?? projects[0]!;
  // Paid GitHub and GitLab.com repos run Cloud; Free and local-only projects run Local.
  const runsInCloud = !isFree && project.gitHost !== null;
  const todo = loops.filter((loop) => !project.on.includes(loop.id) && project.agents[loop.id] && !off.has(loop.id));
  const close = (event: "later" | "closed") => {
    if (busy) return;
    void save("skipped");
    done();
    void rpc("plan_loops_event", { event, mode: data.mode }).catch(() => {});
  };
  const toggle = (id: string) => setOff((current) => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const name = NAMES[data.plan] ?? "Free";
  const eyebrow = isFree
    ? data.day >= 3
      ? "Free plan · 3+ days active"
      : "Free plan · Local loops"
    : data.mode === "existing-paid"
      ? `${name} plan · ${data.activeLoops} loop${data.activeLoops === 1 ? "" : "s"} running`
      : `Day ${data.day} on ${name}`;
  const title = isFree
    ? "Turn on your first Loop."
    : data.mode === "existing-paid"
      ? `Put your ${name} plan to work.`
      : `You're on ${name}!`;
  return (
    // The shared dialog traps the focus and gives Escape to the top dialog only. A click outside does not close it.
    <Dialog open onOpenChange={(next) => { if (!next) close("closed"); }}>
      <DialogContent hideCloseButton aria-describedby={undefined} data-testid="plan-loops" overlayClassName="bg-black/35 backdrop-blur-[4px]"
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
        className="flex max-h-[calc(100vh_-_72px)] min-h-[min(calc(100vh_-_72px),700px)] w-[calc(100vw_-_72px)] max-w-[1060px] flex-col gap-0 overflow-y-auto border-0 bg-[#f7f3e8] px-12 pt-12 pb-9 text-[#29251e] shadow-[0_40px_120px_rgba(0,0,0,.6)] outline-none sm:rounded-2xl [@media(max-height:780px)]:max-h-[calc(100vh_-_32px)] [@media(max-height:780px)]:min-h-0 [@media(max-height:780px)]:w-[calc(100vw_-_32px)] [@media(max-height:780px)]:pt-8 [@media(max-height:780px)]:pb-6">
        <button type="button" aria-label="Close" disabled={busy} onClick={() => close("closed")}
          className="absolute top-5 right-5 flex size-8 cursor-pointer items-center justify-center rounded-md text-[#7d735f] hover:bg-[#29251e]/8 hover:text-[#29251e]">
          <Icon name="X" className="size-4" aria-hidden="true" />
        </button>
        <p className="font-serif text-[17px] text-[#6f6655] italic">{eyebrow}</p>
        <DialogTitle className="mt-2 font-serif text-[52px] leading-[1.04] font-normal tracking-[-0.02em] [@media(max-height:780px)]:text-[42px]">{title}</DialogTitle>
        <p className="mt-3 font-serif text-[32px] leading-[1.18] tracking-[-0.015em] [@media(max-height:780px)]:mt-2 [@media(max-height:780px)]:text-[26px]">
          Enable these Loops that <em className="bg-[linear-gradient(transparent_58%,#bfff00_58%,#bfff00_92%,transparent_92%)]">top 1% of users</em> run:
        </p>
        <div className="mt-auto grid gap-x-5 pt-10 [@media(max-height:780px)]:pt-6" style={{ gridTemplateColumns: `repeat(${loops.length}, minmax(0, 1fr))` }}>
          {loops.map((loop, index) => {
            const ink = INKS[index % INKS.length]!, on = project.on.includes(loop.id), agent = project.agents[loop.id] ?? null;
            const ticked = !on && agent !== null && !off.has(loop.id);
            return (
              <div key={loop.id} className={cn("[filter:drop-shadow(0_12px_20px_rgba(60,45,20,.2))] transition-opacity", ["-rotate-[1deg]", "rotate-[0.6deg]", "-rotate-[0.6deg]"][index % 3], !ticked && "opacity-55")}>
                <div className="relative flex h-full flex-col bg-[#fffdf6] px-6 pt-8 pb-9 font-mono text-[11px] leading-[2] text-[#5f584a]" style={{ clipPath: ZIGZAG }}>
                  <span className="absolute inset-x-0 top-0 h-[8px]" style={{ background: ink }} />
                  <p className="flex items-center justify-between tracking-[0.2em] text-[#29251e]">
                    <span className="font-bold">LOOP 0{index + 1}</span>
                    {on ? <span className="font-bold text-[#3d7a00]">ADDED</span> : (
                      <button type="button" role="checkbox" aria-checked={ticked} aria-label={loop.name} disabled={busy || agent === null} onClick={() => toggle(loop.id)}
                        className={cn("flex size-[22px] cursor-pointer items-center justify-center border-2 border-[#29251e] disabled:cursor-default", ticked && "bg-[#bfff00]")}>
                        {ticked && <Icon name="Check" className="size-4 text-[#29251e]" aria-hidden="true" />}
                      </button>
                    )}
                  </p>
                  <span className="mt-1 flex h-[58px] items-end">
                    <span className="grid w-max grid-cols-8 gap-[3px]">
                      {Array.from({ length: Math.min(loop.runsPerDay, 24) }, (_, run) => <span key={run} className="size-[15px] rounded-[2px]" style={{ background: ink, opacity: 0.55 + 0.45 * (run / loop.runsPerDay) }} />)}
                    </span>
                  </span>
                  <p className="mt-3.5 font-serif text-[20px] leading-[1.1] tracking-[-0.015em] text-[#29251e]">{loop.name}</p>
                  <p className="mt-1.5 mb-2 font-sans text-[13px] leading-snug">{loop.description}</p>
                  <p className="mt-auto mb-2 border-t border-dashed border-[#29251e]/30" />
                  {row("Runs", every(loop.runsPerDay))}
                  {row("A day", String(loop.runsPerDay), true)}
                  {/* The agent the loop will really get on this project, or what it needs when none here can run it. */}
                  <p className={cn("flex items-center gap-1.5 pt-1", !agent && "font-bold text-[#a23b1c]")}>
                    {agent
                      ? <><ProviderIcon providerKind="agent" provider={providers.find((candidate) => candidate.id === agent.providerId) ?? { id: agent.providerId }} className="size-3 !text-[#5f584a]" aria-hidden />{agent.model} · {agent.level}</>
                      : "Connect an agent in Settings → Agents"}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
        <div className="mt-7 flex items-center justify-between gap-6">
          <div className="flex items-center gap-[22px]">
            <button type="button" disabled={todo.length === 0 || busy || checking} onClick={() => enable.mutate({ projectId: project.id, templates: todo.map((loop) => loop.id), execution: runsInCloud ? "cloud" : "local" })}
              className="inline-flex h-[52px] cursor-pointer items-center gap-2.5 bg-[#29251e] px-7 text-[16px] font-semibold text-[#f7f3e8] transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-40">
              {busy ? "Turning on…" : checking ? "Checking agents…" : todo.length === 0 ? "Pick a loop" : `Enable ${todo.length} loop${todo.length === 1 ? "" : "s"}`}
              <Icon name="ArrowRight" className="size-4" aria-hidden="true" />
            </button>
            <button type="button" disabled={busy} onClick={() => close("later")} className="cursor-pointer text-[14px] text-[#7d735f] underline underline-offset-4 hover:text-[#29251e]">Maybe later</button>
          </div>
          <label className="relative flex items-center gap-1.5 text-[12.5px] text-[#8d8676]">
            Runs on {runsInCloud && project.gitHost === "gitlab"
              ? <img className="size-3.5" src="/gitlab.svg" alt="" aria-hidden="true" />
              : <Icon name={runsInCloud ? "GithubLogo" : "Laptop"} className="size-3.5" aria-hidden="true" />}
            <span className="font-semibold text-[#29251e]">{project.name}</span>
            {projects.length > 1 && (
              <>
                <Icon name="ChevronDown" className="size-3.5" aria-hidden="true" />
                <select aria-label="Project to run on" value={project.id} disabled={busy} onChange={(event) => setPicked(event.target.value)} className="absolute inset-0 cursor-pointer opacity-0">
                  {projects.map((candidate) => <option key={candidate.id} value={candidate.id}>{candidate.name}{candidate.on.length >= loops.length ? " (already on)" : ""}</option>)}
                </select>
              </>
            )}
          </label>
        </div>
        {error && (() => {
          const split = splitUpgradeLink(error);
          return (
            <p role="alert" className="mt-3 text-[13px] text-[#a23b1c]">
              {split.text}
              {split.hasLink && (
                <>
                  {" "}
                  <button type="button" className="cursor-pointer font-semibold underline underline-offset-2" onClick={() => openUpgrade("limit_link")}>
                    Upgrade
                  </button>
                </>
              )}
            </p>
          );
        })()}
        <p className="mt-5 flex flex-wrap items-center gap-x-3.5 gap-y-1 border-t border-dotted border-[#29251e]/30 pt-3.5 font-mono text-[10.5px] text-[#6f6655] [@media(max-height:720px)]:hidden">
          {isFree ? (
            <>
              <span className="-rotate-[4deg] border-2 border-[#29251e]/70 px-1.5 font-black tracking-[0.15em] text-[#29251e]">FREE</span>
              <span className="flex items-center gap-1 whitespace-nowrap"><Icon name="Check" className="size-3 text-[#3d7a00]" aria-hidden="true" />Unlimited Local loops</span>
              <span className="flex items-center gap-1 whitespace-nowrap"><Icon name="Check" className="size-3 text-[#3d7a00]" aria-hidden="true" />10 Cloud threads every month</span>
              <span className="flex items-center gap-1 whitespace-nowrap"><Icon name="Check" className="size-3 text-[#3d7a00]" aria-hidden="true" />Upgrade to Pro for 24/7 Cloud loops</span>
            </>
          ) : (
            <>
              <span className="-rotate-[4deg] border-2 border-[#3d7a00] px-1.5 font-black tracking-[0.15em] text-[#3d7a00]">PAID</span>
              {(PERKS[data.plan] ?? []).map((perk) => <span key={perk} className="flex items-center gap-1 whitespace-nowrap"><Icon name="Check" className="size-3 text-[#3d7a00]" aria-hidden="true" />{perk}</span>)}
            </>
          )}
        </p>
      </DialogContent>
    </Dialog>
  );
}
