import { useGitlabConnection } from "@/hooks/useGitlabConnection";
import { COMPUTER, COMPUTER_TITLE, defaultExperiments } from "@cloudroom/domain";
import { useEffect, useRef, useState, type ClipboardEvent, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudEnvironment, CloudEnvironmentChange, CloudSkillsChange, CloudSkillsSource } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { Command, CommandInput, CommandItem, CommandList } from "@cloudroom/shared-ui/command";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import { useUpdateExperiments } from "@/hooks/mutations/settings-mutations";
import { useCloudroomAccount, useSetCopyLogins } from "@/hooks/queries/cloudroom-queries";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { sdk } from "@/lib/sdk";
import { copyToClipboardWithToast } from "@/lib/clipboard";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import { formatRelativeTime } from "@/lib/relative-time";
import { MAC_MCP_KEY, useMcpSignIn } from "@/components/CloudMcpSignIn";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { usePluginList } from "@/hooks/queries/plugin-settings-queries";
import { getPluginConfigurationRoutePath } from "@/lib/route-paths";
import { Link } from "react-router";

const ENVIRONMENT_KEY = ["cloudroom-environment"];
const SKILLS_KEY = ["cloudroom-cloud-skills"];
const CLIS_KEY = ["cloudroom-mac-clis"];
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PREINSTALLED = "Node.js · Git · GitHub CLI · Claude Code · Codex · Pi · Cursor";
// Dimmer than the default placeholder, so the example never reads as saved text.
const DIM_PLACEHOLDER = "placeholder:text-subtle-foreground/60";
const SCRIPT_PLACEHOLDER = "# Runs once in each new cloud sandbox, as the agent. sudo works.\nsudo npm install -g vercel";

export const errorText = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : null);

export function CloudEnvironmentSettingsSection() {
  const queryClient = useQueryClient();
  const environment = useQuery({
    queryKey: ENVIRONMENT_KEY,
    queryFn: ({ signal }) => sdk.cloudroom.environment(signal),
    refetchInterval: 15_000,
    retry: false,
  });
  const saved = (data: CloudEnvironment) => queryClient.setQueryData(ENVIRONMENT_KEY, data);
  const update = useMutation({ mutationFn: (change: CloudEnvironmentChange) => sdk.cloudroom.updateEnvironment(change), onSuccess: saved });
  const data = environment.data;

  return (
    <div className="space-y-5">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">Cloud environment</h2>
          <p className="mt-1 max-w-xl text-xs leading-relaxed text-subtle-foreground">
            Every new cloud thread starts with these skills, MCP servers, API keys, GitHub repos, and this setup. Change them here or on your cloudroom.dev dashboard. Both stay in sync.
          </p>
        </div>
        {data && !environment.isError && (
          <span className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-full border border-border bg-surface-recessed px-2.5 py-1 text-2xs text-subtle-foreground">
            <span className="size-1.5 rounded-full bg-success" />
            Synced with cloudroom.dev
          </span>
        )}
      </header>
      {!data ? (
        <div role={environment.isError ? "alert" : "status"} className="rounded-lg bg-surface-recessed px-4 py-6 text-center text-xs text-subtle-foreground">
          {environment.isError ? errorText(environment.error) : "Loading your cloud environment…"}
        </div>
      ) : (
        <>
          <CopyLoginsCard />
          <GithubCard synced={data.repoSync.filter((row) => row.on).length} />
          <GitlabCard />
          <SkillsCard
            skillsSource={data.skillsSource}
            onClaimed={(owner) => {
              if (owner) queryClient.setQueryData<CloudEnvironment>(ENVIRONMENT_KEY, (prev) => (prev ? { ...prev, skillsSource: owner } : prev));
              void queryClient.invalidateQueries({ queryKey: ENVIRONMENT_KEY });
            }}
          />
          <McpCard inCloud={data.mcp} onSaved={saved} />
          <VariablesCard environment={data} busy={update.isPending} onChange={(change) => update.mutateAsync(change)} onImported={saved} />
          <ReposCard repos={data.repos} busy={update.isPending} onChange={(change) => update.mutateAsync(change)} />
          <SetupScriptCard setup={data.setup} keys={data.variables.map((variable) => variable.name)} onSave={(setup) => update.mutateAsync({ action: "setup", setup })} />
          <CommitEmailCard email={data.commitEmail} onSave={(email) => update.mutateAsync({ action: "commitEmail", email })} />
          <CloudSuggestionsCard />
        </>
      )}
      {update.error && (
        <p role="alert" className="text-xs text-destructive-text">
          {errorText(update.error)}
        </p>
      )}
    </div>
  );
}

function GitlabCard() {
  const { state, change, busy, error, open } = useGitlabConnection();
  if (!state?.available && !state?.login) return null;
  return (
    <Card
      icon={<img src="/gitlab.svg" className="size-4" alt="" />}
      title="GitLab"
      description="Cloud threads use this account for GitLab.com. Local threads use your computer’s Git credentials."
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-4 py-3 text-xs">
        <span>
          {state.waiting
            ? "Finish connecting on GitLab.com."
            : state.login
              ? "@" +
                state.login +
                (state.expired ? " · Connection expired" : " · Connected")
              : "Not connected"}
        </span>
        <div className="flex gap-2">
          <Button
            size="sm"
            variant={state.login || state.waiting ? "outline" : "default"}
            disabled={busy}
            onClick={() => (state.waiting ? open() : change("start"))}
          >
            {state.waiting
              ? "Open GitLab"
              : state.expired
                ? "Reconnect GitLab"
                : state.login
                  ? "Switch account"
                  : "Connect GitLab"}
          </Button>
          {(state.login || state.waiting) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => change(state.waiting ? "cancel" : "disconnect")}
            >
              {state.waiting ? "Cancel" : "Disconnect"}
            </Button>
          )}
        </div>
        {error && (
          <p role="alert" className="w-full text-destructive-text">
            {error}
          </p>
        )}
      </div>
    </Card>
  );
}

export function Card({ icon, title, description, action, children }: { icon: ReactNode; title: string; description?: string; action?: ReactNode; children?: ReactNode }) {
  return (
    <section className="overflow-hidden rounded-lg bg-surface-recessed">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-surface-recessed text-subtle-foreground">
            {typeof icon === "string" ? <Icon name={icon} className="size-4" /> : icon}
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-medium text-foreground">{title}</h3>
            {description && <p className="text-xs text-subtle-foreground">{description}</p>}
          </div>
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function CopyLoginsCard() {
  const account = useCloudroomAccount();
  const setCopyLogins = useSetCopyLogins();
  const enabled = setCopyLogins.isPending ? setCopyLogins.variables : account.data?.copyLogins === true;
  return (
    <Card
      icon="Key"
      title="Auth my agents in the cloud automatically"
      description="Cloud threads will use this computer's agent logins"
      action={<Switch aria-label="Auth my agents in the cloud automatically" checked={enabled} disabled={!account.data || setCopyLogins.isPending} onCheckedChange={(on) => setCopyLogins.mutate(on)} />}
    >
      {setCopyLogins.error && <p role="alert" className="border-t border-border px-4 py-3 text-xs text-destructive-text">{errorText(setCopyLogins.error)}</p>}
    </Card>
  );
}

/** The GitHub account cloud agents clone and push as. Separate from how the user signs in to Cloudroom. `synced` counts
 *  RepoSync's repos that are on: they keep syncing with the plugin off, so this card always says so. */
function GithubCard({ synced }: { synced: number }) {
  const queryClient = useQueryClient();
  const here = useThisComputer();
  const requestId = useRef<string | null>(null);
  const status = useQuery({
    queryKey: ["cloudroom-github-auth"],
    queryFn: ({ signal }) => sdk.cloudroom.githubAuth(signal),
    retry: false,
    refetchInterval: (query) => (query.state.data?.state === "waiting" ? 1500 : false),
  });
  const state = status.data?.state;
  const connected = state === "connected";
  const localGithub = !connected ? status.data?.local_github ?? null : null;
  const account = useQuery({ queryKey: ["cloudroom-github-account"], queryFn: ({ signal }) => sdk.cloudroom.githubAccount(signal), enabled: connected, retry: false });
  // A switch or reconnect may land on another account, or on other repos.
  useEffect(() => {
    if (!connected) return;
    void queryClient.invalidateQueries({ queryKey: ["cloudroom-github-account"] });
    void queryClient.invalidateQueries({ queryKey: ["cloudroom-github-repos"] });
  }, [connected, queryClient]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["cloudroom-github-auth"] });
  // A connect, copy, or disconnect may change the account: drop the old one so its warning never flashes after a switch.
  const settled = () => { void queryClient.resetQueries({ queryKey: ["cloudroom-github-account"] }); return refresh(); };
  // Always connects through the Cloudroom Agents GitHub App (#2084), where users pick all or specific repos.
  const connect = useMutation({
    mutationFn: async () => {
      requestId.current = crypto.randomUUID();
      const result = await sdk.cloudroom.githubLogin(requestId.current);
      if (result.state === "waiting" && result.verification_url && new URL(result.verification_url).origin !== "https://github.com") throw new Error("Unexpected GitHub sign-in page.");
    },
    onSettled: settled,
  });
  const copyMac = useMutation({
    mutationFn: (expectedLogin: string | null) => sdk.cloudroom.copyMacGithub(expectedLogin),
    onSettled: settled,
  });
  const cancel = useMutation({ mutationFn: () => sdk.cloudroom.cancelGithubLogin(requestId.current ?? status.data?.login_id ?? ""), onSettled: refresh });
  const disconnect = useMutation({ mutationFn: () => sdk.cloudroom.disconnectGithub(), onSettled: settled });
  const code = state === "waiting" ? status.data?.user_code : null;
  const url = state === "waiting" ? status.data?.verification_url : null;
  const openGithub = (page: string | null | undefined) => { if (page && new URL(page).origin === "https://github.com") openUrlInExternalBrowser(page); };
  // After the code is approved, GitHub's page for picking repos opens by itself, once: GitHub's own page only says "all set".
  const hadCode = useRef(false);
  useEffect(() => {
    if (code) hadCode.current = true;
    else if (url && hadCode.current) { hadCode.current = false; if (new URL(url).origin === "https://github.com") openUrlInExternalBrowser(url); }
  }, [code, url]);
  const copyAndOpen = async (value: string) => {
    await copyToClipboardWithToast(value, { successMessage: "Code copied. Paste it on github.com." });
    openGithub(url);
  };
  const busy = connect.isPending || copyMac.isPending || disconnect.isPending;
  const user = account.data;
  // A failed switch leaves the older login connected, and still says what failed.
  const problem = errorText(status.error ?? connect.error ?? copyMac.error ?? disconnect.error) ?? (state === "error" || state === "expired" || connected ? status.data?.message : null);

  return (
    <Card icon="Github" title="GitHub" description="Every cloud thread clones, pushes, and opens PRs as this account.">
      <div className="space-y-3 border-t border-border px-4 py-3">
        {code ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-lg font-semibold tracking-[0.2em] text-foreground">{code}</span>
            <p className="min-w-0 flex-1 text-xs text-subtle-foreground">Paste this code on github.com. It connects the account signed in there, so switch accounts there first if needed.</p>
            <Button size="sm" variant="outline" onClick={() => void copyAndOpen(code)}><Icon name="Copy" className="size-3.5" />Copy & open GitHub</Button>
            <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel</Button>
          </div>
        ) : url ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="min-w-0 flex-1 text-xs text-subtle-foreground">GitHub is connected. Now pick the repos cloud agents may use. This card updates by itself.</p>
            <Button size="sm" variant="outline" onClick={() => openGithub(url)}><Icon name="Github" className="size-3.5" />Pick repos on GitHub</Button>
            <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel</Button>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-3">
            {connected ? (
              <div className="flex min-w-0 items-center gap-2.5">
                {user?.avatarUrl ? <img src={user.avatarUrl} alt="" className="size-7 shrink-0 rounded-full" /> : <Icon name="Github" className="size-5 shrink-0 text-subtle-foreground" />}
                <div className="min-w-0">
                  <p className="truncate text-sm text-foreground">
                    {user ? <>@{user.login}{user.name && <span className="ml-1.5 text-xs text-subtle-foreground">{user.name}</span>}</> : "GitHub"}
                  </p>
                  <p className="text-xs text-subtle-foreground">{!user ? "Connected" : user.reposUrl ? "Connected · only the repos you chose on GitHub" : "Connected · every repo this account can reach (legacy login — switch to pick repos or change accounts)"}</p>
                </div>
              </div>
            ) : (
              <p className="text-xs text-subtle-foreground">
                {status.isPending ? "Checking GitHub…"
                  : localGithub ? `Not connected. Found ${localGithub.login ? `@${localGithub.login}` : "GitHub CLI"} on ${here}.`
                  : "Not connected. Cloud agents can only clone public repos."}
              </p>
            )}
            {!status.isPending && !status.isError && (
              <div className="flex shrink-0 flex-wrap justify-end gap-2">
                {connected && user?.reposUrl && <Button size="sm" variant="outline" onClick={() => openGithub(user.reposUrl)}>Change repos</Button>}
                {!connected && localGithub ? (
                  <>
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => { copyMac.reset(); connect.mutate(); }}>Connect GitHub App</Button>
                    <Button size="sm" variant="default" disabled={busy} onClick={() => { connect.reset(); copyMac.mutate(localGithub.login); }}>
                      <Icon name="Github" className="size-3.5" />
                      {copyMac.isPending ? "Connecting…" : localGithub.login ? `Use @${localGithub.login}` : "Use GitHub CLI"}
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant={connected ? "outline" : "default"} disabled={busy} onClick={() => { copyMac.reset(); connect.mutate(); }}>
                    {connected ? (user && !user.reposUrl ? "Switch to GitHub App" : "Switch account") : <><Icon name="Github" className="size-3.5" />Connect GitHub</>}
                  </Button>
                )}
                {connected && <Button size="sm" variant="ghost" className="text-destructive-text" disabled={busy} onClick={() => disconnect.mutate()}>Disconnect</Button>}
              </div>
            )}
          </div>
        )}
        {connected && !status.isError && user?.missingWorkflowScope && (
          <div className="flex items-start gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs">
            <Icon name="AlertTriangle" className="mt-px size-3.5 shrink-0 text-warning-text" aria-hidden />
            <p className="text-foreground">Can't push GitHub Actions workflow changes. This login is missing GitHub's <code className="font-mono">workflow</code> permission. Click <span className="font-medium">Switch to GitHub App</span> to fix it.</p>
          </div>
        )}
        {problem && <p role="alert" className="text-xs text-destructive-text">{problem}</p>}
      </div>
      <RepoSyncLine synced={synced} />
    </Card>
  );
}

/** Links to RepoSync's page in Settings, where it is set up or turned on (docs/scopes/repo-sync.md). */
function RepoSyncLine({ synced }: { synced: number }) {
  const plugins = usePluginList({ enabled: true });
  const on = plugins.data?.plugins.some((plugin) => plugin.id === "repo-sync" && plugin.enabled) ?? false;
  return (
    <div className="flex items-center justify-between gap-3 border-t border-border bg-surface-recessed/40 px-4 py-2 text-xs text-subtle-foreground">
      <span>{synced ? <><span className="text-foreground">RepoSync</span> pushes {synced} {synced === 1 ? "repo" : "repos"} to GitHub automatically</> : "Push cloud work to GitHub automatically with RepoSync"}</span>
      <Link to={getPluginConfigurationRoutePath({ pluginId: "repo-sync" })} className="shrink-0 text-foreground underline-offset-2 hover:underline">
        {on ? "Open RepoSync" : "Turn on"}
      </Link>
    </div>
  );
}

function VariablesCard({
  environment,
  busy,
  onChange,
  onImported,
}: {
  environment: CloudEnvironment;
  busy: boolean;
  onChange: (change: CloudEnvironmentChange) => Promise<unknown>;
  onImported: (data: CloudEnvironment) => void;
}) {
  const here = useThisComputer();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  // Scans this Mac's shell on open, so keys the cloud lacks show up without a click.
  const mac = useQuery({ queryKey: ["cloudroom-mac-variables"], queryFn: ({ signal }) => sdk.cloudroom.macVariables(signal), retry: false });
  const importKeys = useMutation({ mutationFn: (names: string[]) => sdk.cloudroom.importMacVariables(names), onSuccess: onImported });
  const saved = new Set(environment.variables.map((variable) => variable.name));
  const missing = (mac.data?.names ?? []).filter((macName) => !saved.has(macName));
  const locked = busy || importKeys.isPending;
  // Typed text keeps the form open even if the Mac scan finishes late.
  const showForm = adding || Boolean(name || value) || (!environment.variables.length && !missing.length);
  const nameProblem = name && !VARIABLE_NAME.test(name) ? "Names start with a letter or underscore." : null;
  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!name || !value.trim() || nameProblem) return;
    void onChange({ action: "set", variables: { [name]: value } }).then(() => {
      setName("");
      setValue("");
      setAdding(false);
    }, () => {});
  };
  const pasteLine = (event: ClipboardEvent<HTMLInputElement>) => {
    const line = event.clipboardData.getData("text").trim().replace(/^export\s+/, "");
    const at = line.indexOf("=");
    if (at < 1) return;
    event.preventDefault();
    setName(line.slice(0, at).trim());
    setValue(line.slice(at + 1).trim().replace(/^(["'])(.*)\1$/, "$2"));
  };
  return (
    <Card icon="Lock" title="API keys" description="Cloud threads get all of these as environment variables. Each Cloud loop gets only the ones picked for it. Values are hidden after saving.">
      {environment.variables.length > 0 && (
        <ul className="divide-y divide-border border-t border-border">
          {environment.variables.map((variable) => (
            <li key={variable.name} className="group flex items-center gap-3 px-4 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{variable.name}</code>
              {environment.loops?.[variable.name] ? (
                <span title="Cloud loops that picked this key" className="rounded-full border border-border px-1.5 text-2xs text-subtle-foreground">
                  {environment.loops[variable.name]} {environment.loops[variable.name] === 1 ? "loop" : "loops"}
                </span>
              ) : null}
              <span className="rounded-full border border-primary/30 px-1.5 text-2xs text-primary-text">in cloud</span>
              <span className="font-mono text-xs tracking-wider text-subtle-foreground" aria-label="Hidden value">
                ••••••••{variable.hint}
              </span>
              <Button
                size="icon"
                variant="ghost"
                className="size-7 text-subtle-foreground hover:text-destructive-text"
                aria-label={`Remove ${variable.name}`}
                disabled={locked}
                onClick={() => void onChange({ action: "remove", name: variable.name }).catch(() => {})}
              >
                <Icon name="Trash2" className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      {missing.length > 0 && (
        <>
          <div className="flex items-center justify-between gap-3 border-t border-border bg-primary/5 px-4 py-2">
            <p className="text-xs text-foreground">
              <span className="font-semibold">{missing.length} more on {here}</span>
              <span className="text-subtle-foreground"> · from your shell</span>
            </p>
            <Button size="sm" disabled={locked} onClick={() => importKeys.mutate(missing)}>
              {importKeys.isPending ? "Importing…" : missing.length > 1 ? `Import all ${missing.length}` : "Import"}
            </Button>
          </div>
          <ul className="divide-y divide-border border-t border-border bg-primary/[0.02]">
            {missing.map((macName) => (
              <li key={macName} className="flex items-center gap-3 px-4 py-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{macName}</code>
                <Button size="sm" variant="outline" className="h-7" disabled={locked} onClick={() => importKeys.mutate([macName])}>
                  <Icon name="Plus" />
                  Import
                </Button>
              </li>
            ))}
          </ul>
          {importKeys.error && (
            <p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive-text">
              {errorText(importKeys.error)}
            </p>
          )}
        </>
      )}
      {showForm ? (
        <form onSubmit={add} className="flex flex-col gap-2 border-t border-border bg-surface-recessed/40 px-4 py-3 sm:flex-row sm:items-start">
          <div className="sm:w-60">
            <Input
              className={`h-8 font-mono text-xs ${DIM_PLACEHOLDER}`}
              placeholder="OPENROUTER_API_KEY"
              aria-label="Variable name"
              aria-invalid={nameProblem !== null}
              autoComplete="off"
              spellCheck={false}
              autoFocus={adding}
              value={name}
              onPaste={pasteLine}
              onChange={(event) => setName(event.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_"))}
            />
            {nameProblem && <p className="mt-1 text-2xs text-destructive-text">{nameProblem}</p>}
          </div>
          <Input
            className={`h-8 min-w-0 flex-1 font-mono text-xs ${DIM_PLACEHOLDER}`}
            type="password"
            placeholder="Value"
            aria-label="Variable value"
            autoComplete="off"
            value={value}
            onChange={(event) => setValue(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={locked || !name || !value.trim() || nameProblem !== null}>
            <Icon name="Plus" />
            Add
          </Button>
        </form>
      ) : (
        <div className="border-t border-border px-2 py-1.5">
          <Button size="sm" variant="ghost" className="text-subtle-foreground" onClick={() => setAdding(true)}>
            <Icon name="Plus" />
            Add a key manually
          </Button>
        </div>
      )}
    </Card>
  );
}

function SkillsCard({ skillsSource, onClaimed }: { skillsSource?: CloudSkillsSource; onClaimed: (owner?: CloudSkillsSource | null) => void }) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const here = useThisComputer();
  // Refreshes, so skills added on this Mac and background upload problems show up.
  const skills = useQuery({ queryKey: SKILLS_KEY, queryFn: ({ signal }) => sdk.cloudroom.cloudSkills(signal), refetchInterval: 15_000, retry: false });
  const change = useMutation({
    mutationFn: (change: CloudSkillsChange) => sdk.cloudroom.setCloudSkills(change),
    onSuccess: (next, variables) => {
      queryClient.setQueryData(SKILLS_KEY, next);
      if ("claim" in variables) onClaimed(next.owner);
    },
  });
  const data = skills.data;
  const all = data?.skills ?? [];
  // An older server's answer, still in the phone app's offline cache, has neither field.
  const leftOut = data?.leftOut ?? [];
  const owner = skillsSource ?? data?.owner ?? null;
  const devBlocked = data?.devBlocked === true;
  const ownedElsewhere = Boolean(!devBlocked && owner && data?.computerId && owner.id !== data.computerId);
  const readOnly = devBlocked || ownedElsewhere;
  const claiming = change.isPending && Boolean(change.variables && "claim" in change.variables);
  const query = search.trim().toLowerCase();
  const shown = query ? all.filter((skill) => skill.name.includes(query) || skill.description.toLowerCase().includes(query)) : all;
  const set = (cloud: boolean) => {
    const names = shown.filter((skill) => skill.cloud !== cloud).map((skill) => skill.name);
    if (names.length) change.mutate({ names, cloud });
  };
  return (
    <Card
      icon="Brain"
      title="Skills"
      description="Click a skill to add it to or remove it from every new cloud thread."
      action={
        all.length > 0 && (
          <div className="relative w-56 shrink-0">
            <Icon name="Search" className="absolute inset-y-0 left-2.5 my-auto size-3.5 text-subtle-foreground" />
            <Input
              className={`h-8 pl-8 text-xs ${DIM_PLACEHOLDER}`}
              placeholder={`Search ${all.length} skills…`}
              aria-label="Search skills"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        )
      }
    >
      {!data ? (
        <p role={skills.isError ? "alert" : "status"} className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">
          {skills.isError ? errorText(skills.error) : `Looking for skills on ${here}…`}
        </p>
      ) : (
        <>
          {devBlocked && (
            <p className="border-t border-border bg-surface-recessed/60 px-4 py-2.5 text-xs text-subtle-foreground">
              Dev build — skill sync to production cloudroom.dev is off. Run against a local website or set <code>CLOUDROOM_DEV_SYNC=1</code> to enable.
            </p>
          )}
          {ownedElsewhere && owner && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-recessed/60 px-4 py-2.5">
              <p className="text-xs text-subtle-foreground">
                Cloud skills are synced from <span className="font-medium text-foreground">{owner.name}</span>. Skills on {here} won’t overwrite them.
              </p>
              <Button size="sm" variant="outline" disabled={change.isPending} onClick={() => change.mutate({ claim: true })}>
                {claiming ? "Switching…" : `Use ${here}`}
              </Button>
            </div>
          )}
          {!all.length ? (
            <p className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">
              No skills on {here} yet. Add them to <code>~/.agents/skills</code>.
            </p>
          ) : (
            <>
              <div className="max-h-52 overflow-y-auto border-t border-border">
                <div className="flex flex-wrap gap-1.5 px-4 pt-3">
                  {shown.map((skill) => (
                    <button
                      key={skill.name}
                      type="button"
                      title={skill.description || undefined}
                      aria-pressed={skill.cloud}
                      disabled={change.isPending || readOnly}
                      onClick={() => change.mutate({ names: [skill.name], cloud: !skill.cloud })}
                      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors ${
                        readOnly ? "disabled:cursor-not-allowed disabled:opacity-60" : "disabled:cursor-wait"
                      } ${
                        skill.cloud
                          ? "border-primary/40 bg-primary/15 text-primary-text hover:bg-primary/25"
                          : "border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                      }`}
                    >
                      <Icon name={skill.cloud ? "Check" : "Plus"} className="size-3" />
                      {skill.name}
                    </button>
                  ))}
                  {!shown.length && <p className="py-1 text-xs text-subtle-foreground">No skills match “{search}”.</p>}
                </div>
                {/* Fades the cut-off row while there is more to scroll; at the end it is just bottom padding. */}
                <div className="pointer-events-none sticky bottom-0 h-3 bg-gradient-to-t from-card to-transparent" />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-recessed/40 px-4 py-2">
                <label className="flex items-center gap-2 text-xs text-subtle-foreground">
                  <Switch checked={data.auto} disabled={change.isPending || readOnly} onCheckedChange={(auto) => change.mutate({ auto })} />
                  New skills go to the cloud automatically
                </label>
                <div className="flex items-center gap-1">
                  <span className="mr-1 text-xs text-subtle-foreground">
                    {all.filter((skill) => skill.cloud).length} of {all.length} in cloud
                  </span>
                  <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={change.isPending || readOnly || shown.every((skill) => skill.cloud)} onClick={() => set(true)}>
                    Select all
                  </Button>
                  <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={change.isPending || readOnly || shown.every((skill) => !skill.cloud)} onClick={() => set(false)}>
                    Clear
                  </Button>
                </div>
              </div>
            </>
          )}
        </>
      )}
      {(change.error || data?.issue) && (
        <p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive-text">
          {change.error ? errorText(change.error) : `Skills could not be copied to the cloud: ${data?.issue}`}
        </p>
      )}
      {/* When the cloud's copy is from, so a failing upload shows how stale Cloud threads' skills are (#214). */}
      {data && !readOnly && (owner != null || data.copiedAt != null || leftOut.length > 0) && (
        <p className="border-t border-border px-4 py-2 text-xs text-subtle-foreground">
          {owner != null && `Synced from ${owner.name}. `}
          {data.copiedAt != null &&
            `Last copied to the cloud: ${formatRelativeTime({ timestamp: data.copiedAt, now: skills.dataUpdatedAt })}. `}
          {leftOut.length > 0 &&
            `Left out dependency and cache folders: ${leftOut.slice(0, 5).join(", ")}${leftOut.length > 5 ? ` and ${leftOut.length - 5} more` : ""}.`}
        </p>
      )}
    </Card>
  );
}

/** MCP servers from this Mac's Claude Code and Codex. The Cloud environment says which ones are in the cloud. */
function McpCard({ inCloud, onSaved }: { inCloud: string[]; onSaved: (data: CloudEnvironment) => void }) {
  const here = useThisComputer();
  const mac = useQuery({ queryKey: MAC_MCP_KEY, queryFn: ({ signal }) => sdk.cloudroom.macMcpServers(signal), refetchInterval: 15_000, retry: false });
  const signIn = useMcpSignIn();
  const change = useMutation({ mutationFn: (change: { names: string[]; cloud: boolean }) => sdk.cloudroom.setCloudMcp(change), onSuccess: onSaved });
  const found = mac.data?.servers ?? [];
  // A server removed from this Mac, or now Mac only, stays a button while it is in the cloud, so it can be removed there too.
  const servers = [...found, ...inCloud.filter((name) => !found.some((server) => server.name === name)).map((name) => ({ name, macOnly: false }))]
    .map((server) => ({ ...server, cloud: inCloud.includes(server.name), macOnly: server.macOnly && !inCloud.includes(server.name) }))
    .sort((a, b) => Number(a.macOnly) - Number(b.macOnly) || a.name.localeCompare(b.name));
  const usable = servers.filter((server) => !server.macOnly);
  const needSignIn = servers.filter((server) => server.cloud && "signIn" in server && server.signIn === "needed");
  const set = (cloud: boolean) => {
    const names = usable.filter((server) => server.cloud !== cloud).map((server) => server.name);
    if (names.length) change.mutate({ names, cloud });
  };
  return (
    <Card icon="Plug02" title="MCP servers" description={`${here === "this PC" ? "Your PC" : `Your ${COMPUTER}`}'s MCP servers from Claude Code and Codex. Click one to add it to every new cloud thread.`}>
      {!mac.data ? (
        <p role={mac.isError ? "alert" : "status"} className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">
          {mac.isError ? errorText(mac.error) : `Looking for MCP servers on ${here}…`}
        </p>
      ) : !servers.length ? (
        <p className="border-t border-border px-4 py-3 text-xs text-subtle-foreground">
          No MCP servers on {here} yet. Add one with <code>claude mcp add --scope user</code>.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1.5 border-t border-border px-4 py-3">
            {servers.map((server) =>
              server.macOnly ? (
                <span
                  key={server.name}
                  title={`It runs a program or uses a folder that only ${here} has.`}
                  className="inline-flex items-center gap-1 rounded-full border border-dashed border-border px-2.5 py-1 font-mono text-xs text-subtle-foreground/60"
                >
                  {server.name}
                  <span className="font-sans text-2xs">· {here === "this PC" ? "PC" : COMPUTER_TITLE} only</span>
                </span>
              ) : (
                <button
                  key={server.name}
                  type="button"
                  aria-pressed={server.cloud}
                  disabled={change.isPending}
                  onClick={() => change.mutate({ names: [server.name], cloud: !server.cloud })}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors disabled:cursor-wait ${
                    server.cloud
                      ? "border-primary/40 bg-primary/15 text-primary-text hover:bg-primary/25"
                      : "border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                  }`}
                >
                  <Icon name={server.cloud ? "Check" : "Plus"} className="size-3" />
                  {server.name}
                  {/* A cloud sign-in reaches only Claude Code: Codex shows the server as not logged in (#1773). */}
                  {"signIn" in server && server.signIn ? <span className="font-sans text-2xs">· works in Claude Code only</span> : null}
                </button>
              ),
            )}
          </div>
          {/* Servers that use OAuth need one sign-in for the cloud; the Mac's own login stays on the Mac. */}
          {needSignIn.map((server) => (
            <div key={server.name} className="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5 text-xs">
                <Icon name="Lock" className="size-3.5 shrink-0 text-subtle-foreground" />
                <span className="truncate font-mono text-foreground">{server.name}</span>
                <span className="shrink-0 text-subtle-foreground">needs a cloud sign-in</span>
              </div>
              <Button size="sm" variant="outline" disabled={signIn.waitingFor === server.name} onClick={() => signIn.start(server.name)}>
                {signIn.waitingFor === server.name ? "Waiting for your browser…" : "Sign in"}
              </Button>
            </div>
          ))}
          {signIn.error && (
            <p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive-text">
              {signIn.error}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-recessed/40 px-4 py-2">
            <span className="text-xs text-subtle-foreground">Keys in these servers are stored encrypted, like API keys.</span>
            <div className="flex items-center gap-1">
              <span className="mr-1 text-xs text-subtle-foreground">
                {usable.filter((server) => server.cloud).length} of {usable.length} in cloud
              </span>
              <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={change.isPending || usable.every((server) => server.cloud)} onClick={() => set(true)}>
                Select all
              </Button>
              <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={change.isPending || usable.every((server) => !server.cloud)} onClick={() => set(false)}>
                Clear
              </Button>
            </div>
          </div>
        </>
      )}
      {change.error && (
        <p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive-text">
          {errorText(change.error)}
        </p>
      )}
    </Card>
  );
}

const RECENT_REPOS = 8;
/** `owner/name` from a GitHub link, or the text as typed. */
const repoFromText = (text: string) => text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").split(/[/?#]/).slice(0, 2).join("/").replace(/\.git$/i, "");

function ReposCard({ repos, busy, onChange }: { repos: string[]; busy: boolean; onChange: (change: CloudEnvironmentChange) => Promise<unknown> }) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  // The account's GitHub repos, most recently pushed first.
  const github = useQuery({
    queryKey: ["cloudroom-github-repos"],
    queryFn: () => sdk.cloudroom.updateEnvironment({ action: "githubRepos" }),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const available = github.data?.available ?? [];
  const picked = (repo: string) => repos.find((each) => each.toLowerCase() === repo.toLowerCase());
  const toggle = (repo: string) => {
    const saved = picked(repo);
    void onChange(saved ? { action: "removeRepo", repo: saved } : { action: "addRepo", repo }).catch(() => {});
  };
  // The latest repos, then picks that are older, so every pick stays visible.
  const recent = available.slice(0, RECENT_REPOS);
  const chips = [...recent, ...repos.filter((repo) => !recent.some((each) => each.toLowerCase() === repo.toLowerCase()))];
  const label = (repo: string) => (repo.split("/")[0].toLowerCase() === github.data?.login?.toLowerCase() ? repo.split("/")[1] : repo);
  const query = search.trim().toLowerCase();
  const matches = query ? available.filter((repo) => repo.toLowerCase().includes(query)) : available;
  const typed = repoFromText(search);
  const addTyped = /^[\w.-]+\/[\w.-]+$/.test(typed) && !available.some((repo) => repo.toLowerCase() === typed.toLowerCase());
  const now = Date.now();
  return (
    <Card icon="Github" title="GitHub repos" description="Click a GitHub repo to clone it into every cloud sandbox, next to the project.">
      <div className="flex flex-wrap gap-1.5 border-t border-border px-4 py-3">
        {chips.map((repo) => {
          const on = Boolean(picked(repo));
          return (
            <button
              key={repo}
              type="button"
              title={repo}
              aria-pressed={on}
              disabled={busy}
              onClick={() => toggle(repo)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors disabled:cursor-wait ${
                on ? "border-primary/40 bg-primary/15 text-primary-text hover:bg-primary/25" : "border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground"
              }`}
            >
              <Icon name={on ? "Check" : "Plus"} className="size-3" />
              {label(repo)}
            </button>
          );
        })}
        <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setSearch(""); }}>
          <PopoverTrigger asChild>
            <button type="button" className="inline-flex items-center gap-1.5 rounded-full bg-surface-recessed px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground">
              <Icon name="Search" className="size-3" />
              {available.length > chips.length ? `All ${available.length} repos…` : "Add a GitHub repo…"}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" aria-label="GitHub repos" className="w-96 p-0">
            <Command shouldFilter={false} label="Search GitHub repos">
              <CommandInput value={search} onValueChange={setSearch} placeholder="Search your GitHub repos, or paste a link" className="h-9 text-xs" />
              <CommandList className="max-h-72">
                {addTyped && (
                  <CommandItem value={`add:${typed}`} onSelect={() => { toggle(typed); setSearch(""); }} className="gap-2 text-xs">
                    <Icon name="Plus" className="size-3.5" />
                    Add <span className="font-mono">{typed}</span>
                  </CommandItem>
                )}
                {matches.map((repo) => {
                  const on = Boolean(picked(repo));
                  const pushed = github.data?.pushed?.[repo];
                  return (
                    <CommandItem key={repo} value={repo} onSelect={() => toggle(repo)} disabled={busy} className="gap-2 text-xs">
                      <span className={`flex size-4 shrink-0 items-center justify-center rounded border ${on ? "border-primary bg-primary text-primary-foreground" : "border-border"}`}>
                        {on && <Icon name="Check" className="size-3" />}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono">{repo}</span>
                      {pushed && <span className="shrink-0 text-2xs text-subtle-foreground">{formatRelativeTime({ timestamp: pushed, now })}</span>}
                    </CommandItem>
                  );
                })}
                {!addTyped && !matches.length && (
                  <p className="px-3 py-4 text-center text-xs text-subtle-foreground">
                    {github.isPending ? "Loading your GitHub repos…" : query ? "No repos match. Paste a GitHub link to add any repo." : "Connect GitHub above to pick from your repos, or paste a link."}
                  </p>
                )}
              </CommandList>
              <div className="flex items-center justify-between border-t border-border px-3 py-1.5 text-2xs text-subtle-foreground">
                <span>↑↓ move · Enter picks</span>
                <span>{repos.length} in every sandbox</span>
              </div>
            </Command>
          </PopoverContent>
        </Popover>
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-border bg-surface-recessed/40 px-4 py-2 text-xs text-subtle-foreground">
        <span>
          {repos.length ? <><span className="text-foreground">{repos.length} GitHub {repos.length === 1 ? "repo" : "repos"}</span> clone into <code>{"/repos/<owner>/<repo>"}</code> in every cloud sandbox</> : <>Picked repos clone into <code>{"/repos/<owner>/<repo>"}</code> in every cloud sandbox</>}
        </span>
        {available.length > 0 && <span>Most recently pushed first</span>}
      </div>
    </Card>
  );
}

/** CLI chips add or remove their Linux install lines, so the script stays the one place they live. */
function SetupScriptCard({ setup, keys, onSave }: { setup: string; keys: string[]; onSave: (setup: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const clis = useQuery({ queryKey: CLIS_KEY, queryFn: ({ signal }) => sdk.cloudroom.macClis(signal), retry: false }).data?.clis ?? [];
  const script = draft ?? setup;
  const dirty = draft !== null && draft !== setup;
  const toggle = (install: string) => {
    const part = [`\n\n${install}`, `${install}\n\n`, install].find((text) => script.includes(text));
    setDraft(part ? script.replace(part, "") : script.trim() ? `${script.trimEnd()}\n\n${install}` : install);
  };
  const unsigned = clis.filter((cli) => cli.key && script.includes(cli.install) && !keys.includes(cli.key));
  const save = () => {
    setSaving(true);
    void onSave(script).then(() => setDraft(null), () => {}).finally(() => setSaving(false));
  };
  return (
    <Card icon="Terminal" title="Setup script" description="Runs once in each new cloud sandbox, in the background. Output: /var/log/cloudroom/setup.log">
      {clis.length > 0 && (
        <div className="border-t border-border px-4 py-3">
          <p className="mb-2 text-xs text-subtle-foreground">Add a CLI from your {COMPUTER}. A click adds its Linux install lines below.</p>
          <div className="flex flex-wrap gap-1.5">
            {clis.map((cli) => {
              const added = script.includes(cli.install);
              return (
                <button
                  key={cli.name}
                  type="button"
                  title={cli.title}
                  aria-pressed={added}
                  disabled={saving}
                  onClick={() => toggle(cli.install)}
                  className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 font-mono text-xs transition-colors disabled:cursor-wait ${
                    added
                      ? "border-primary/40 bg-primary/15 text-primary-text hover:bg-primary/25"
                      : "border-dashed border-border text-muted-foreground hover:border-foreground/30 hover:text-foreground"
                  }`}
                >
                  <Icon name={added ? "Check" : "Plus"} className="size-3" />
                  {cli.name}
                </button>
              );
            })}
          </div>
        </div>
      )}
      <div className="border-t border-border p-3">
        <Textarea
          className={`min-h-36 resize-y font-mono text-xs leading-relaxed ${DIM_PLACEHOLDER}`}
          placeholder={SCRIPT_PLACEHOLDER}
          aria-label="Setup script"
          spellCheck={false}
          value={script}
          onChange={(event) => setDraft(event.target.value)}
        />
      </div>
      {unsigned.map((cli) => (
        <p key={cli.name} className="flex items-center gap-2.5 border-t border-border px-4 py-2.5 text-xs text-subtle-foreground">
          <Icon name="Lock" className="size-3.5 shrink-0" />
          <span>
            <span className="font-mono text-foreground">{cli.name}</span> signs in with <code className="font-mono text-foreground/80">{cli.key}</code>. Add it under API keys.
          </span>
        </p>
      ))}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-recessed/40 px-4 py-3">
        <p className="min-w-0 text-xs text-subtle-foreground">
          Already installed: <span className="text-foreground/80">{PREINSTALLED}</span>
        </p>
        <div className="flex gap-2">
          {dirty && (
            <Button size="sm" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
              Discard
            </Button>
          )}
          <Button size="sm" disabled={!dirty || saving} onClick={save}>
            {saving ? "Saving…" : dirty ? "Save script" : "Saved"}
          </Button>
        </div>
      </div>
    </Card>
  );
}

/** The email cloud agents put on commits. Empty means the GitHub account's private noreply address. */
function CommitEmailCard({ email, onSave }: { email: string; onSave: (email: string) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const value = draft ?? email;
  const dirty = draft !== null && draft.trim() !== email;
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!dirty || saving) return;
    setSaving(true);
    void onSave(value.trim()).then(() => setDraft(null), () => {}).finally(() => setSaving(false));
  };
  return (
    <Card icon="Mail" title="Commit email" description="The email on commits your cloud agents make. Leave it empty to use your private GitHub address, which keeps your own email out of public repos.">
      <form onSubmit={save} className="flex items-center gap-2 border-t border-border p-3">
        <Input type="email" className={`h-8 flex-1 text-xs ${DIM_PLACEHOLDER}`} placeholder="Your private GitHub address" aria-label="Commit email" autoComplete="off" spellCheck={false} value={value} onChange={(event) => setDraft(event.target.value)} />
        <Button type="submit" size="sm" disabled={!dirty || saving}>
          {saving ? "Saving…" : dirty ? "Save" : "Saved"}
        </Button>
      </form>
    </Card>
  );
}

/** Off switch for laptop hints (docs/scopes/laptop-hints.md). Keeps the persisted hideLaptopHints key. */
function CloudSuggestionsCard() {
  const config = useSystemConfig();
  const updateExperiments = useUpdateExperiments();
  const experiments = config.data?.experiments ?? defaultExperiments;
  const enabled = !experiments.hideLaptopHints;
  return (
    <Card
      icon="Cloud"
      title="Cloud suggestions"
      description={`Suggest Cloud when your ${COMPUTER} is low on battery, memory, or disk, or the internet is patchy.`}
      action={
        <Switch
          aria-label="Cloud suggestions"
          checked={enabled}
          disabled={config.data === undefined || updateExperiments.isPending}
          onCheckedChange={(on) =>
            updateExperiments.mutate({ ...experiments, hideLaptopHints: !on })
          }
        />
      }
    >
      {updateExperiments.error && (
        <p role="alert" className="border-t border-border px-4 py-3 text-xs text-destructive-text">
          {errorText(updateExperiments.error)}
        </p>
      )}
    </Card>
  );
}
