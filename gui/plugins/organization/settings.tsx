import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { experimental_Icon as Icon, useRoomNavigate, useRpc, useSdk } from "@cloudroom/plugin-sdk/app";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import { settingsSchema, type OrgChange, type orgRpcContract, type OrgSettings } from "./contract.js";

type Org = NonNullable<OrgSettings["org"]>;
type Change = (change: OrgChange) => Promise<boolean>;
export const button = "inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs disabled:opacity-50 enabled:hover:bg-muted";
export const primary = "inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground disabled:opacity-50";
export const errorText = (failure: unknown) => (failure instanceof Error ? failure.message : String(failure));

export function SettingsTab({ pane }: { pane: "settings" | "environment" }) {
  const rpc = useRpc<typeof orgRpcContract>(), { cloudroom } = useSdk();
  const [view, setView] = useState<OrgSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void rpc.call("settings", {}).then(setView, (failure) => setError(errorText(failure))); }, [rpc]);
  const [list, setList] = useState<Github | null>(null);
  const reload = useCallback(() => void rpc.call("githubRepos", {}).then(setList, () => setList({ login: null, repos: [] })), [rpc]);
  useEffect(reload, [reload]);
  const github: GithubRepos = { list, named: (repo) => list?.repos.find(same(repo)) ?? repo, reload };
  const run = async (send: () => Promise<OrgSettings>) => {
    setBusy(true); setError(null);
    try { setView(await send()); return true; }
    catch (failure) { setError(errorText(failure).replace(/^HTTP \d+: /, "")); return false; }
    finally { setBusy(false); }
  };
  const change: Change = (input) => run(() => rpc.call("settings", { change: input }));
  // The setup script takes the admin's own click (gui routes.ts `team-setup`), so it is sent from this window.
  const setSetup = (setup: string) => run(async () => {
    const saved = settingsSchema.parse(await cloudroom.setTeamSetup({ setup }));
    void rpc.call("refresh", {}).catch(() => {});
    return saved;
  });
  const org = view?.org;
  const shown = error && <p role="alert" className="text-xs text-destructive">{error}</p>;
  if (!org) return shown || (!view && <p className="text-xs text-muted-foreground">Loading…</p>);
  if (pane === "environment") return <div className="space-y-6"><Environment org={org} busy={busy} change={change} setSetup={setSetup} github={github} />{shown}</div>;
  return (
    <div className="space-y-6">
      <div className="grid items-start gap-4 md:grid-cols-2">
        <Members org={org} email={view.email} busy={busy} change={change} />
        <Repos title="Repos" repos={org.repos} open={!org.repos.length} admin={org.role === "admin"} busy={busy} save={(repos) => change({ action: "repos", repos })} github={github} />
      </div>
      <Permissions org={org} busy={busy} change={change} />
      <Prompts org={org} busy={busy} change={change} named={github.named} />
      <div className="grid gap-4 md:grid-cols-2">
        <Editor title="Your sharing rule" wrap value={org.sharing} max={2000} busy={busy} save={(text) => change({ action: "sharing", text })}
          placeholder="Leave it empty to use the default rule." />
        <SharingNote />
      </div>
      <Leave name={org.name} busy={busy} leave={() => void change({ action: "leave" })} />
      {shown}
    </div>
  );
}

function Leave({ name, busy, leave }: { name: string; busy: boolean; leave: () => void }) {
  const { ask, popup } = useConfirm();
  const onClick = async () => {
    if (await ask({ title: `Leave ${name}?`, description: "You lose access to the team's system prompts and threads.", confirmLabel: "Leave" })) leave();
  };
  return (
    <div className="flex justify-end">
      <button type="button" className="text-xs text-muted-foreground enabled:hover:text-destructive disabled:opacity-50" disabled={busy} onClick={onClick}>Leave organization</button>
      {popup}
    </div>
  );
}

export function Section({ title, count, action, children }: { title: ReactNode; count?: number; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <header className="flex h-7 items-center gap-2">
        <h2 className="truncate text-sm font-medium text-foreground">{title}</h2>
        {count !== undefined && <span className="text-xs text-muted-foreground">{count}</span>}
        <span className="flex-1" />
        {action}
      </header>
      <div className="flex-1 overflow-hidden rounded-xl border border-border bg-surface-raised">{children}</div>
    </section>
  );
}

function Members({ org, email, busy, change }: { org: Org; email: string; busy: boolean; change: Change }) {
  const [inviting, setInviting] = useState(false);
  const [invite, setInvite] = useState("");
  const { ask, popup } = useConfirm();
  const admin = org.role === "admin";
  const setRole = async (email: string, role: "admin" | "member") => {
    if (await ask(role === "admin"
      ? { title: `Make ${email} an admin?`, description: "Admins can change everything here: members, repos, permissions, and prompts.", confirmLabel: "Make admin", confirmVariant: "default" }
      : { title: `Make ${email} a member?`, description: "Members can only read this page, except their own sharing rule.", confirmLabel: "Make member", confirmVariant: "default" }))
      void change({ action: "role", email, role });
  };
  const remove = async (email: string) => {
    if (await ask({ title: `Remove ${email}?`, description: `They lose access to the team's system prompts and threads.${org.inviteLink ? " They can join again with the invite link until you reset it." : ""}`, confirmLabel: "Remove" }))
      void change({ action: "remove", email });
  };
  const send = async (event: FormEvent) => { event.preventDefault(); if (invite.trim() && await change({ action: "invite", email: invite })) { setInvite(""); setInviting(false); } };
  return (
    <Section title="Members" count={org.members.length} action={admin && (
      <button type="button" className={inviting ? button : primary} onClick={() => setInviting(!inviting)}><Icon name={inviting ? "X" : "Plus"} className="size-3.5" />{inviting ? "Cancel" : "Invite"}</button>
    )}>
      {inviting && org.inviteLink && <InviteLink link={org.inviteLink} seats={org.seats} busy={busy} change={change} />}
      {inviting && (
        <form className="flex gap-2 border-b border-border p-3" onSubmit={send}>
          <input autoFocus={!org.inviteLink} type="email" value={invite} onChange={(event) => setInvite(event.target.value)} aria-label="Email to invite"
            placeholder={org.inviteLink ? "Or invite by email: teammate@company.com" : "teammate@company.com"}
            className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-3 py-1.5 text-xs outline-none focus:border-foreground/30" />
          <button className={org.inviteLink ? button : primary} disabled={busy || !invite.trim()}>Send invite</button>
        </form>
      )}
      <ul className="divide-y divide-border">{org.members.map((member) => {
        const you = member.email === email, role = member.joined ? member.role : "invited", next = member.role === "admin" ? "member" : "admin";
        // The person who pays stays, as an admin (#3917).
        const roleClass = `text-xs ${role === "admin" ? "text-primary" : "text-muted-foreground"}`;
        return (
          <li key={member.email} className="flex items-center gap-3 px-4 py-2.5">
            <span className={`grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold ${role === "admin" ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"}`}>{member.email[0]?.toUpperCase()}</span>
            <span className="min-w-0 flex-1 truncate text-sm">{member.email}{you && <span className="text-muted-foreground"> (you)</span>}</span>
            {admin && !you && member.joined && !(member.payer && next === "member")
              ? <button type="button" className={`${roleClass} enabled:hover:underline`} disabled={busy} title={`Make ${next}`}
                onClick={() => void setRole(member.email, next)}>{role}</button>
              : <span className={roleClass}>{role}</span>}
            {admin && !you && !member.payer && (
              <button type="button" className="text-muted-foreground enabled:hover:text-destructive" disabled={busy} aria-label={`Remove ${member.email}`}
                onClick={() => void remove(member.email)}><Icon name="Trash2" className="size-3.5" /></button>
            )}
          </li>
        );
      })}</ul>
      {popup}
    </Section>
  );
}

// The invite link (ADR 20261118-120824): one link for the whole team. Anyone who opens it joins with the account they
// sign in with, until the seats run out. Reset makes a new link and ends the old one. Matches /org on the website.
function InviteLink({ link, seats, busy, change }: { link: string; seats: number | null; busy: boolean; change: Change }) {
  const [copied, setCopied] = useState(false);
  const { ask, popup } = useConfirm();
  const reset = async () => {
    if (await ask({ title: "Reset the invite link?", description: "The old link stops working at once.", confirmLabel: "Reset link" })) void change({ action: "link" });
  };
  const copy = () => void navigator.clipboard.writeText(link).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => undefined);
  return (
    <div className="space-y-2 border-b border-border p-3">
      <div className="flex gap-2">
        <input readOnly value={link} aria-label="Invite link" onFocus={(event) => event.target.select()}
          className="min-w-0 flex-1 rounded-md border border-border bg-transparent px-3 py-1.5 text-xs text-muted-foreground outline-none focus:border-foreground/30" />
        <button type="button" className={primary} onClick={copy}><Icon name={copied ? "Check" : "Copy"} className="size-3.5" />{copied ? "Copied" : "Copy link"}</button>
        <button type="button" className={button} disabled={busy} onClick={() => void reset()}>Reset</button>
      </div>
      <p className="text-xs text-muted-foreground">Anyone with this link can join{seats === null ? "" : `, until all ${seats} seats are taken`}. Paste it in your team chat.</p>
      {popup}
    </div>
  );
}

/** `owner/name` from a GitHub link, or the text as typed. */
const repoFromText = (text: string) => text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").split(/[/?#]/).slice(0, 2).join("/").replace(/\.git$/i, "");
const same = (repo: string) => (each: string) => each.toLowerCase() === repo.toLowerCase();
type Github = { login: string | null; repos: string[]; pushed?: Record<string, number> };
/** The account's GitHub repos: the picker's list, GitHub's casing for a saved repo, and a reload once GitHub is connected. */
type GithubRepos = { list: Github | null; named: (repo: string) => string; reload: () => void };
export const ago = (time: number) => {
  const minutes = Math.max(1, Math.round((Date.now() - time) / 60_000));
  return minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};

// A list of repos, always `owner/name` in GitHub's casing where known: the team's, and the shared environment's extra
// ones. Admins add more with one fixed-height picker over their GitHub repos (or a pasted link), and connect GitHub right
// in it. `open` starts with the picker open. Matches /org on the website.
function Repos({ title, repos, open = false, admin, busy, save, github: { list, named, reload } }: { title: string; repos: string[]; open?: boolean; admin: boolean; busy: boolean; save: (repos: string[]) => unknown; github: GithubRepos }) {
  const [adding, setAdding] = useState(admin && open);
  const toggle = (repo: string) => void save(repos.some(same(repo)) ? repos.filter((each) => !same(repo)(each)) : [...repos, repo]);
  return (
    <Section title={title} count={repos.length} action={admin && (
      <button type="button" className={adding ? button : primary} onClick={() => setAdding(!adding)}><Icon name={adding ? "Check" : "Plus"} className="size-3.5" />{adding ? "Done" : "Add repo"}</button>
    )}>
      {adding && <RepoPicker repos={repos} github={list} busy={busy} toggle={toggle} connected={reload} close={() => setAdding(false)} />}
      {repos.length ? (
        <ul className="divide-y divide-border">{repos.map((repo) => (
          <li key={repo} className="flex items-center gap-3 px-4 py-2.5">
            <span className="min-w-0 flex-1 text-sm text-foreground"><RepoName repo={named(repo)} /></span>
            {admin && <button type="button" className="text-muted-foreground enabled:hover:text-destructive" disabled={busy} aria-label={`Remove ${named(repo)}`} onClick={() => toggle(repo)}><Icon name="X" className="size-3.5" /></button>}
          </li>
        ))}</ul>
      ) : !adding && <p className="px-4 py-3 text-xs text-muted-foreground">No repos yet.{admin ? "" : " Admins pick them."}</p>}
    </Section>
  );
}

/** Keeps the arrow-key row in view by scrolling only the list, never the page. */
const reveal = (list: HTMLElement | null, index: number) => {
  const row = list?.querySelectorAll('[role="option"]')[index];
  if (!list || !row) return;
  const box = list.getBoundingClientRect(), at = row.getBoundingClientRect();
  if (at.top < box.top) list.scrollTop -= box.top - at.top;
  else if (at.bottom > box.bottom) list.scrollTop += at.bottom - box.bottom;
};

function RepoPicker({ repos, github, busy, toggle, connected, close }: { repos: string[]; github: Github | null; busy: boolean; toggle: (repo: string) => void; connected: () => void; close: () => void }) {
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const available = github?.repos ?? [], query = search.trim().toLowerCase(), typed = repoFromText(search);
  const picked = (repo: string) => repos.some(same(repo));
  const addTyped = /^[\w.-]+\/[\w.-]+$/.test(typed) && !available.some(same(typed)) && !picked(typed);
  const options = [...(addTyped ? [typed] : []), ...(query ? available.filter((repo) => repo.toLowerCase().includes(query) || repo.toLowerCase() === typed.toLowerCase()) : available)];
  const pick = (repo: string) => { if (busy) return; toggle(repo); if (addTyped && repo === typed) setSearch(""); };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); const next = Math.max(0, Math.min(options.length - 1, active + (event.key === "ArrowDown" ? 1 : -1))); setActive(next); reveal(list.current, next); }
    else if (event.key === "Enter") { event.preventDefault(); if (options[active]) pick(options[active]); }
    else if (event.key === "Escape") close();
  };
  return (
    <div className="border-b border-border">
      <label className="flex items-center gap-2 border-b border-border px-4 py-2.5 text-xs text-muted-foreground">
        <Icon name="Search" className="size-3.5 shrink-0" />
        <input autoFocus value={search} onKeyDown={keys} onChange={(event) => { setSearch(event.target.value); setActive(0); }} aria-label="Search GitHub repos" autoComplete="off" spellCheck={false}
          placeholder={github?.login ? "Search your GitHub repos, or paste a link" : "Paste a GitHub link"} className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground" />
      </label>
      <div ref={list} className="h-56 overflow-y-auto">
        {options.length ? (
          <ul role="listbox" aria-label="GitHub repos" className="py-1">{options.map((repo, index) => (
            <li key={repo} role="option" aria-selected={picked(repo)}
              onMouseEnter={() => setActive(index)} onMouseDown={(event) => event.preventDefault()} onClick={() => pick(repo)}
              className={`flex cursor-pointer items-center gap-2.5 px-4 py-1.5 text-sm text-foreground ${index === active ? "bg-muted" : ""}`}>
              {addTyped && repo === typed
                ? <><Icon name="Plus" className="size-4 shrink-0 text-muted-foreground" /><span className="truncate">Add {typed}</span></>
                : <><span className={`grid size-4 shrink-0 place-items-center rounded border ${picked(repo) ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}>{picked(repo) && <Icon name="Check" className="size-3" />}</span><RepoName repo={repo} plain />{github?.pushed?.[repo] && <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">{ago(github.pushed[repo])}</span>}</>}
            </li>
          ))}</ul>
        ) : github && !github.login ? <ConnectGithub connected={connected} />
          : <p className="grid h-full place-items-center px-4 text-center text-xs text-muted-foreground">{github ? "No repos match. Paste a GitHub link to add any repo." : "Loading your GitHub repos…"}</p>}
      </div>
      <div className="flex justify-between border-t border-border px-4 py-1.5 text-[10px] text-muted-foreground"><span>↑↓ move · Enter picks</span><span>{repos.length} picked</span></div>
    </div>
  );
}

type GithubAuth = { state: string; code: string | null; url: string | null; message: string | null };
/** GitHub's device flow, like Settings → Cloud environment's Connect GitHub, right in the picker. */
function ConnectGithub({ connected }: { connected: () => void }) {
  const rpc = useRpc<typeof orgRpcContract>();
  const navigate = useRoomNavigate();
  const [requestId] = useState(() => crypto.randomUUID());
  const [auth, setAuth] = useState<GithubAuth | null>(null);
  const waiting = auth?.state === "waiting";
  const call = useCallback((action: "status" | "login" | "cancel") => void rpc.call("github", { action, requestId }).then(
    (next) => { setAuth(next); if (next.state === "connected") connected(); },
    (failure) => setAuth({ state: "error", code: null, url: null, message: errorText(failure) })), [rpc, requestId, connected]);
  useEffect(() => { if (!waiting) return; const timer = setInterval(() => call("status"), 1500); return () => clearInterval(timer); }, [waiting, call]);
  const open = () => { if (auth?.code) void navigator.clipboard.writeText(auth.code).catch(() => undefined); if (auth?.url) navigate.openUrl(auth.url); };
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2.5 px-6 text-center">
      {auth?.code ? <span className="font-mono text-lg font-semibold tracking-[0.2em] text-foreground">{auth.code}</span> : <Icon name="Github" className="size-6 text-muted-foreground" />}
      <p className="text-xs text-muted-foreground">{waiting ? (auth.code ? "Paste this code on github.com. This box updates by itself." : "Finish on github.com. This box updates by itself.") : "Connect GitHub to pick your team's repos. Or paste any GitHub link above."}</p>
      {waiting
        ? <span className="flex gap-2"><button type="button" className={primary} onClick={open}><Icon name={auth.code ? "Copy" : "Github"} className="size-3.5" />{auth.code ? "Copy & open GitHub" : "Open GitHub"}</button><button type="button" className={button} onClick={() => call("cancel")}>Cancel</button></span>
        : <button type="button" className={primary} disabled={auth?.state === "connected"} onClick={() => call("login")}><Icon name="Github" className="size-3.5" />Connect GitHub</button>}
      {auth?.message && <p role="alert" className="text-xs text-destructive">{auth.message}</p>}
    </div>
  );
}

// The team's shared Cloud environment (docs/scopes/org-cloud-environment.md): admins edit, members see names only.
// Matches the Environment tab of /org on the website; keep the two in sync.
function Environment({ org, busy, change, setSetup, github }: { org: Org; busy: boolean; change: Change; setSetup: (setup: string) => Promise<boolean>; github: GithubRepos }) {
  const admin = org.role === "admin", shared = org.environment, save = (patch: object) => change({ action: "environment", ...patch });
  return (
    <>
      <p className="text-xs text-muted-foreground">
        Every teammate's Cloud threads in your {org.repos.length === 1 ? "team repo" : `${org.repos.length} team repos`} start with these. A teammate's own key or MCP server with the same name wins. Changes apply the next time a thread wakes. Each teammate approves a new setup script before it runs.{!admin && " Only admins edit them."}
      </p>
      <div className="grid items-start gap-4 md:grid-cols-2">
        <Named title="API keys" rows={shared.keys.map((name) => ({ name, detail: "••••••••" }))} fields={["ANTHROPIC_API_KEY", "Value"]} secret admin={admin} busy={busy}
          note="Values are encrypted and never shown again. Agents in team threads can read them." set={(name, value) => save({ key: { name, value } })} />
        <Named title="MCP servers" rows={shared.mcp.map((server) => ({ name: server.name, detail: server.url }))} fields={["linear", "https://mcp.linear.app/mcp"]} admin={admin} busy={busy}
          note="Shared addresses only. Each teammate signs in to a server themselves." set={(name, url) => save({ mcp: { name, url } })} />
      </div>
      <div className="grid items-start gap-4 md:grid-cols-2">
        <Repos title="Extra repos" repos={shared.repos} admin={admin} busy={busy} save={(repos) => save({ repos })} github={github} />
        <Editor title="Setup script" value={shared.setup} max={20000} busy={busy} readOnly={!admin} save={setSetup}
          placeholder={admin ? "# Runs once in each new team sandbox.\npip install -q duckdb" : "No setup script."} />
      </div>
    </>
  );
}

/** Named rows with a two-field add form: API keys and MCP servers. Saving a name again replaces it. */
function Named({ title, rows, fields, secret = false, note, admin, busy, set }: { title: string; rows: { name: string; detail: string }[]; fields: [string, string]; secret?: boolean; note: string; admin: boolean; busy: boolean; set: (name: string, value?: string) => Promise<boolean> }) {
  const [name, setName] = useState(""), [value, setValue] = useState("");
  const { ask, popup } = useConfirm();
  const remove = async (name: string) => {
    if (await ask({ title: `Remove ${name}?`, description: "Team threads lose it the next time they wake.", confirmLabel: "Remove" })) void set(name);
  };
  const add = async (event: FormEvent) => { event.preventDefault(); if (await set(name.trim(), value.trim())) { setName(""); setValue(""); } };
  const input = "min-w-0 flex-1 rounded-md border border-border bg-transparent px-3 py-1.5 font-mono text-xs outline-none focus:border-foreground/30";
  return (
    <Section title={title} count={rows.length} action={!admin && <span title="Only admins edit this" className="text-muted-foreground"><Icon name="Lock" className="size-3.5" /></span>}>
      {admin && (
        <form className="flex gap-2 border-b border-border p-3" onSubmit={add}>
          <input value={name} onChange={(event) => setName(event.target.value)} placeholder={fields[0]} maxLength={64} spellCheck={false} aria-label={`${title}: name`} className={input} />
          <input type={secret ? "password" : "text"} value={value} onChange={(event) => setValue(event.target.value)} placeholder={fields[1]} autoComplete="off" spellCheck={false} aria-label={`${title}: value`} className={input} />
          <button className={primary} disabled={busy || !name.trim() || !value.trim()}><Icon name="Plus" className="size-3.5" />Add</button>
        </form>
      )}
      {rows.length > 0 && <ul className="divide-y divide-border border-b border-border">{rows.map((row) => (
        <li key={row.name} className="flex items-center gap-3 px-4 py-2.5">
          <code className="min-w-0 flex-1 truncate text-xs text-foreground">{row.name}</code>
          <span className="max-w-[55%] truncate font-mono text-xs text-muted-foreground">{row.detail}</span>
          {admin && <button type="button" className="text-muted-foreground enabled:hover:text-destructive" disabled={busy} aria-label={`Remove ${row.name}`} onClick={() => void remove(row.name)}><Icon name="Trash2" className="size-3.5" /></button>}
        </li>
      ))}</ul>}
      <p className="px-4 py-2.5 text-xs text-muted-foreground">{note}</p>
      {popup}
    </Section>
  );
}

function Permissions({ org, busy, change }: { org: Org; busy: boolean; change: Change }) {
  const admin = org.role === "admin";
  const save = (next: Partial<{ rulesEditors: string; memberView: string; adminView: boolean }>) =>
    void change({ action: "permissions", rulesEditors: org.rules_editors, memberView: org.member_view, adminView: org.admin_view, ...next });
  const pick = (label: string, about: string, value: string, options: [string, string][], onPick: (value: string) => void) => (
    <li key={label} className="flex items-center justify-between gap-4 px-4 py-2.5">
      <span className="flex items-center gap-1.5 text-sm">{label}<span title={about} aria-label={about} className="text-muted-foreground"><Icon name="Info" className="size-3.5" /></span></span>
      <div role="radiogroup" aria-label={label} className="flex shrink-0 rounded-full border border-border p-0.5">{options.map(([id, text]) => (
        <button key={id} type="button" role="radio" aria-checked={id === value} disabled={!admin || busy} onClick={() => id !== value && onPick(id)}
          className={`rounded-full px-3 py-1 text-xs ${id === value ? "bg-primary font-medium text-primary-foreground" : "text-muted-foreground enabled:hover:text-foreground"}`}>{text}</button>
      ))}</div>
    </li>
  );
  return (
    <Section title="Permissions">
      <ul className="divide-y divide-border">
        {pick("Who edits the system prompt", "Who can change the team and repo system prompts.", org.rules_editors, [["admins", "Admins"], ["everyone", "Everyone"]], (rulesEditors) => save({ rulesEditors }))}
        {pick("What members see", "Which teammates' Cloud threads members can open. Only threads in team repos count.", org.member_view, [["shared", "What owners share"], ["all", "Everything"], ["none", "Nothing"]], (memberView) => save({ memberView }))}
        {pick("What admins see", "Which teammates' Cloud threads admins can open. Everything includes hidden threads.", org.admin_view ? "all" : "same", [["same", "Same as members"], ["all", "Everything"]], (view) => save({ adminView: view === "all" }))}
      </ul>
    </Section>
  );
}

function Prompts({ org, busy, change, named }: { org: Org; busy: boolean; change: Change; named: (repo: string) => string }) {
  const global = <Editor title="Global system prompt" value={org.instructions} placeholder={"Use pnpm. Never push to main.\nRun the tests before opening a PR."} max={4000} busy={busy}
    readOnly={!org.canEditRules} save={(text) => change({ action: "instructions", text })} />;
  if (!org.repos.length) return global;
  return (
    <div className="grid items-start gap-4 md:grid-cols-[2fr_3fr]">
      {global}
      <div className="space-y-4">{org.repos.map((repo) => (
        <Editor key={repo} title={<RepoName repo={named(repo)} />} label={`System prompt for ${named(repo)}`} value={org.repo_rules[repo] ?? ""} max={4000} busy={busy} readOnly={!org.canEditRules}
          placeholder={org.canEditRules ? "Only for this repo." : "No system prompt for this repo."} save={(text) => change({ action: "repoRules", repo, text })} />
      ))}</div>
    </div>
  );
}

function RepoName({ repo, plain = false }: { repo: string; plain?: boolean }) {
  const [owner, name] = repo.split("/");
  return <span className="flex min-w-0 items-center gap-1.5">{!plain && <Icon name="Github" className="size-3.5 shrink-0" />}<span className="truncate"><span className="text-muted-foreground">{owner}/</span>{name}</span></span>;
}

function SharingNote() {
  const mark = "bg-[linear-gradient(transparent_45%,color-mix(in_srgb,var(--primary)_85%,transparent)_45%)] px-0.5 text-inherit";
  return (
    <div className="flex flex-col pt-9">
      <aside className="relative flex-1 rotate-[0.8deg] rounded-sm bg-[#f4f0e4] px-6 pb-5 pt-7 text-[#1a1a1a] shadow-[0_18px_40px_rgba(0,0,0,.45)]">
        <span aria-hidden="true" className="absolute -top-3 left-1/2 h-6 w-28 -translate-x-1/2 -rotate-2 bg-primary/70" />
        <h4 className="mb-3 text-[15px] font-bold">How sharing works</h4>
        <ol className="list-decimal space-y-2 pl-5 text-[13px] leading-relaxed">
          <li>Write a rule in <mark className={mark}>plain English</mark>: what is fine to share, and what stays private.</li>
          <li>Start a Cloud thread in a team repo. <mark className={mark}>Jev</mark> reads its first messages.</li>
          <li>Jev <mark className={mark}>shares it</mark> with your team, or keeps it private.</li>
        </ol>
        <p className="mt-3.5 text-xs text-[#5a5a5a]">Hiding or showing a thread yourself always wins. Local threads are never shared.</p>
      </aside>
    </div>
  );
}

function Editor({ title, label, wrap = false, value, placeholder, max, busy, readOnly = false, save }: { title: ReactNode; label?: string; wrap?: boolean; value: string; placeholder: string; max: number; busy: boolean; readOnly?: boolean; save: (text: string) => Promise<boolean> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? value, dirty = draft !== null && draft !== value;
  const rows = Math.max(3, (text || placeholder).split("\n").length + 1);
  const submit = async () => { if (dirty && !busy && !readOnly && await save(text)) setDraft((current) => (current === text ? null : current)); };
  return (
    <Section title={title} action={readOnly ? <span title="Only admins edit this" className="text-muted-foreground"><Icon name="Lock" className="size-3.5" /></span> : dirty && <button type="button" className={primary} disabled={busy} onClick={() => void submit()}>Save</button>}>
      <textarea value={text} rows={rows} wrap={wrap ? "soft" : "off"} spellCheck={false} placeholder={placeholder} maxLength={max} readOnly={readOnly} aria-label={label ?? String(title)}
        onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === "s") { event.preventDefault(); void submit(); } }}
        className={`block h-full w-full resize-none bg-transparent px-4 py-3 font-mono text-xs text-foreground outline-none placeholder:text-muted-foreground ${wrap ? "whitespace-pre-wrap" : "whitespace-pre"}`} />
    </Section>
  );
}
