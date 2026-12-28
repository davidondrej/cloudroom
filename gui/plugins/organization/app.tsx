import { useCallback, useEffect, useState } from "react";
import { definePluginApp, experimental_Icon as Icon, Markdown, useRoomNavigate, useRealtime, useRpc } from "@cloudroom/plugin-sdk/app";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { ShareVisibilityRow } from "@cloudroom/shared-ui/share-row";
import { STATE_CHANNEL, type OrgMessage, type orgRpcContract, type OrgState, type SharedThread } from "./contract.js";
import { ScriptReview } from "./script.js";
import { button, errorText, primary, SettingsTab } from "./settings.js";

// Organizations v1 (docs/scopes/organizations.md): the Organization page (Settings, like the website's /org, and
// teammates' Threads), the Share menu's team row, and the invite popup.
type View = { state: OrgState | null; error: string | null };
const when = (at: string) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function useOrg(): [View | null, (view: View) => void] {
  const rpc = useRpc<typeof orgRpcContract>();
  const [view, setView] = useState<View | null>(null);
  const load = useCallback(() => { void rpc.call("state", {}).then(setView, () => {}); }, [rpc]);
  useEffect(load, [load]);
  useRealtime(STATE_CHANNEL, load);
  return [view, setView];
}

function OrgPanel() {
  const rpc = useRpc<typeof orgRpcContract>();
  const navigate = useRoomNavigate();
  const [view, setView] = useOrg();
  const [tab, setTab] = useState<"settings" | "environment" | "threads">("settings");
  const [threads, setThreads] = useState<SharedThread[] | null>(null);
  const [open, setOpen] = useState<SharedThread | null>(null);
  const [messages, setMessages] = useState<OrgMessage[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const org = view?.state?.org ?? null;
  const loadList = useCallback(() => {
    setProblem(null);
    void rpc.call("list", {}).then(({ threads: list }) => setThreads(list), (failure) => setProblem(errorText(failure)));
  }, [rpc]);
  useEffect(() => { if (org) loadList(); }, [org?.name, loadList]);
  const pick = (next: "settings" | "environment" | "threads") => { setTab(next); setOpen(null); setProblem(null); if (next === "threads") loadList(); };
  const show = (thread: SharedThread) => {
    setOpen(thread); setMessages(null); setProblem(null);
    void rpc.call("view", { owner: thread.owner, thread: thread.thread }).then(({ messages: list }) => setMessages(list), (failure) => setProblem(errorText(failure)));
  };
  const takeOver = async (thread: SharedThread) => {
    setBusy(true); setProblem(null);
    try {
      const { threadId } = await rpc.call("takeover", { owner: thread.owner, thread: thread.thread });
      setOpen(null);
      loadList();
      navigate.toThread(threadId);
    } catch (failure) { setProblem(errorText(failure)); }
    finally { setBusy(false); }
  };
  const answer = async (orgId: string, accept: boolean) => {
    setBusy(true);
    try { setView(await rpc.call("invite", { orgId, accept })); } catch (failure) { setProblem(errorText(failure)); } finally { setBusy(false); }
  };
  const tabs = [["settings", "Settings", "Settings"], ["environment", "Environment", "Cloud"], ["threads", "Threads", "MessageSquare"]] as const;

  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-4xl px-6 py-6">
        <p className="text-[11px] font-medium uppercase tracking-[0.2em] text-muted-foreground">Organization</p>
        <h1 className="mt-1 truncate text-2xl font-semibold text-foreground">{org?.name ?? "Work as a team."}</h1>
        {!org && <p className="mt-1 text-sm text-muted-foreground">Share agent instructions, see each other's Cloud threads, and take them over.</p>}
        {org && (
          <div role="tablist" className="mt-4 flex gap-6 border-b border-border">
            {tabs.map(([id, label, icon]) => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => pick(id)}
                className={`-mb-px inline-flex items-center gap-2 border-b-2 pb-2.5 text-sm ${tab === id ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
                <Icon name={icon} className="size-3.5" />{label}{id === "threads" && threads !== null && <span className="text-muted-foreground">{threads.length}</span>}
              </button>
            ))}
          </div>
        )}
        <div className="mt-5 space-y-3">
          {!view && <p className="text-xs text-muted-foreground">Loading…</p>}
          {view?.error && !view.state && <p className="text-xs text-destructive">{view.error}</p>}
          {view?.state && !org && (
            <>
              {view.state.invites.map((invite) => (
                <div key={invite.orgId} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-raised px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm">You're invited to join <b className="wrap-anywhere">{invite.name}</b>.</p>
                    <Admins emails={invite.admins} className="mt-0.5" />
                  </div>
                  <span className="flex shrink-0 gap-2">
                    <button type="button" className={button} disabled={busy} onClick={() => void answer(invite.orgId, false)}>Decline</button>
                    <button type="button" className={primary} disabled={busy} onClick={() => void answer(invite.orgId, true)}>Accept</button>
                  </span>
                </div>
              ))}
              {!view.state.invites.length && <p className="text-xs text-muted-foreground">You're not in an organization. Ask your team's admin to invite you.</p>}
            </>
          )}
          {org && tab !== "threads" && <SettingsTab pane={tab} />}
          {org && tab === "threads" && !open && (
            <>
              {threads === null && !problem && <p className="text-xs text-muted-foreground">Loading…</p>}
              {threads?.length === 0 && <p className="text-xs text-muted-foreground">Nothing shared yet. Jev shares teammates' new Cloud threads in your organization's repos, based on each person's sharing rule.</p>}
              {!!threads?.length && (
                <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-surface-raised">
                  {threads.map((thread) => (
                    <li key={`${thread.owner}/${thread.thread}`} className="flex items-center gap-3 px-4 py-3 hover:bg-muted/40">
                      <button type="button" onClick={() => show(thread)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                        <span className="grid size-7 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold text-foreground">{thread.ownerName[0]?.toUpperCase()}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">{thread.title}</span>
                          <span className="block truncate text-xs text-muted-foreground">{[thread.ownerName, thread.repo, thread.model ?? thread.harness].filter(Boolean).join(" · ")}</span>
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">{when(thread.at)}</span>
                      </button>
                      <button type="button" className={button} disabled={busy} onClick={() => void takeOver(thread)}>Take over</button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {org && tab === "threads" && open && (
            <>
              <div className="flex items-center justify-between gap-3">
                <button type="button" className={button} onClick={() => setOpen(null)}>Back</button>
                <button type="button" className={primary} disabled={busy} onClick={() => void takeOver(open)}>{busy ? "Working…" : "Take over"}</button>
              </div>
              <div>
                <div className="text-sm font-medium text-foreground">{open.title}</div>
                <div className="text-xs text-muted-foreground">{open.ownerName}'s thread · {open.repo}. Read-only: take it over to continue it in your own Cloud thread.</div>
              </div>
              {messages === null && !problem && <p className="text-xs text-muted-foreground">Loading…</p>}
              {messages?.map((item, index) => (
                <div key={index} className={item.role === "user" ? "rounded-xl bg-muted/50 px-4 py-3" : "px-1"}>
                  <div className="mb-1 text-xs text-muted-foreground">{item.role === "user" ? open.ownerName : "Agent"}</div>
                  <Markdown content={item.text} />
                </div>
              ))}
            </>
          )}
          {problem && <p className="text-xs text-destructive">{problem}</p>}
        </div>
      </div>
    </div>
  );
}

// The lock: a row in the thread's Share menu that says whether your team sees the thread, and hides or shows it. Only on
// the owner's Cloud threads in the organization's repos. It overrides Jev, also before Jev decided.
function TeamRow({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof orgRpcContract>();
  const [status, setStatus] = useState<{ eligible: boolean; decided: boolean; shared: boolean; adminsSee: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const load = useCallback(() => { void rpc.call("thread", { threadId }).then(setStatus, () => setStatus(null)); }, [rpc, threadId]);
  useEffect(load, [load]);
  useRealtime(STATE_CHANNEL, load);
  if (!status?.eligible) return null;
  const { decided, shared, adminsSee } = status, visible = shared || !decided;
  const toggle = async () => {
    setBusy(true); setProblem(null);
    try { setStatus({ eligible: true, decided: true, adminsSee, ...(await rpc.call("share", { threadId, shared: !visible })) }); }
    catch (failure) { setProblem(errorText(failure)); load(); }
    finally { setBusy(false); }
  };
  const line = !decided ? "May be shared after the first reply"
    : shared ? "Teammates can read this chat"
    : adminsSee ? "Only you and admins can see it" : "Only you can see it";
  return <ShareVisibilityRow title="Your team" tag={decided ? undefined : "Not shared yet"} visible={visible} line={line} error={problem} busy={busy} onToggle={() => void toggle()} />;
}

// Who runs a team you're invited to, by full email and never cut off: its name is anyone's to pick, since anyone can
// buy a team (security fix, 2026-12-20).
function Admins({ emails, className = "" }: { emails: string[]; className?: string }) {
  if (!emails.length) return null;
  return (
    <p className={`text-xs text-muted-foreground ${className}`}>
      {emails.length > 1 ? "Admins" : "Admin"}: <span className="wrap-anywhere font-medium text-foreground">{emails.join(", ")}</span>
    </p>
  );
}

function InvitePopup() {
  const rpc = useRpc<typeof orgRpcContract>();
  const [view, setView] = useOrg();
  const [busy, setBusy] = useState(false);
  const invite = view?.state?.invites[0];
  // The corner module (docs/scopes/corner-cards.md) places it: an invite comes before every other card there.
  const corner = useCorner("invite", invite?.orgId ?? null);
  if (!invite || !corner) return null;
  const answer = async (accept: boolean) => {
    setBusy(true);
    try {
      setView(await rpc.call("invite", { orgId: invite.orgId, accept }));
      corner.answer(accept ? "opened" : "closed");
    } finally { setBusy(false); }
  };
  return (
    <div style={corner.style} className={`${corner.className} w-80 space-y-3 rounded-xl border border-border bg-surface-raised-solid p-4 shadow-lg`}>
      <p className="text-sm">You're invited to join <b className="wrap-anywhere">{invite.name}</b> on Cloudroom. Your team shares agent instructions and Cloud threads.</p>
      {/* A long list scrolls, so Accept and Decline stay in the window. */}
      <Admins emails={invite.admins} className="max-h-32 overflow-y-auto" />
      <div className="flex justify-end gap-2">
        <button type="button" className={button} disabled={busy} onClick={() => void answer(false)}>Decline</button>
        <button type="button" className={primary} disabled={busy} onClick={() => void answer(true)}>Accept</button>
      </div>
    </div>
  );
}

function ScriptPopup() {
  const [view, setView] = useOrg();
  const state = view?.state;
  return state?.script ? <ScriptReview key={state.script.id} script={state.script} team={state.org?.name ?? "Your team"} onAnswer={() => setView({ ...view!, state: { ...state, script: null } })} /> : null;
}

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "organization", title: "Organization", icon: "UserRound", path: "org", component: OrgPanel });
  app.slots.experimental_threadHeaderAction({ id: "team", title: "Your team", placement: "share", component: TeamRow });
  app.slots.experimental_appOverlay({ id: "invites", component: InvitePopup });
  app.slots.experimental_appOverlay({ id: "script", component: ScriptPopup });
});
