import { useRef, useState, type FormEvent } from "react";
import type { CloudEnvironment, CloudEnvironmentChange, CloudEnvironmentSummary, CloudGithubAccountSummary } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { useConfirm } from "@cloudroom/shared-ui/confirm-dialog";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Card } from "./CloudEnvironmentSettingsSection";

const DIM_PLACEHOLDER = "placeholder:text-subtle-foreground/60";

/** The page's title: the environment being edited, with a menu to switch, rename or delete it (ADR 20261201-163000). */
export function EnvironmentSwitcher({
  selectedEnvId,
  environments,
  busy,
  outOfSync,
  onSelect,
  onChange,
}: {
  selectedEnvId: string | null;
  environments: CloudEnvironmentSummary[];
  busy: boolean;
  outOfSync: boolean;
  onSelect: (envId: string | null) => void;
  onChange: (change: CloudEnvironmentChange) => Promise<CloudEnvironment>;
}) {
  const [form, setForm] = useState<"create" | "rename" | null>(null);
  const [draft, setDraft] = useState("");
  const nameField = useRef<HTMLInputElement>(null);
  const { ask, popup } = useConfirm();

  const selected = environments.find((env) => env.id === selectedEnvId) ?? null;
  const title = selected?.name ?? "Default environment";
  const about = selected
    ? "Cloud threads in this environment start with this setup. Agent logins come from Default."
    : environments.length
      ? "New cloud threads start with this setup, unless they use another environment."
      : "Every new cloud thread starts with this setup.";

  const open = (next: "create" | "rename") => {
    setDraft(next === "rename" ? title : "");
    setForm(next);
  };
  const pick = (envId: string | null) => {
    setForm(null);
    onSelect(envId);
  };
  // Errors show as a toast and in the parent's alert, and keep the form open.
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = draft.trim();
    if (!name || busy) return;
    if (form === "create") void onChange({ action: "createEnv", name }).then((created) => pick(created.envId ?? null), () => {});
    else if (!selected || name === selected.name) setForm(null);
    else void onChange({ action: "updateEnv", envId: selected.id, name }).then(() => setForm(null), () => {});
  };
  const remove = async (env: CloudEnvironmentSummary) => {
    const sure = await ask({ title: `Delete ${env.name}?`, description: "Its saved API keys, setup script, and other settings are gone for good.", confirmLabel: "Delete" });
    if (sure) void onChange({ action: "deleteEnv", envId: env.id }).then(() => pick(null), () => {});
  };

  return (
    <div className="space-y-3">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0">
          <h2 className="flex">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`${title}, switch environment`}
                  className="-mx-2 -my-0.5 flex min-w-0 items-center gap-1.5 rounded-md px-2 py-0.5 text-lg font-semibold text-foreground transition-colors hover:bg-state-hover data-[state=open]:bg-state-active"
                >
                  <span className="truncate">{title}</span>
                  <Icon name="ChevronDown" className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="start"
                className="md:w-60"
                mobileTitle="Switch environment"
                onCloseAutoFocus={(event) => {
                  // The closing menu takes the focus, so Rename hands it to the name field.
                  if (!nameField.current) return;
                  event.preventDefault();
                  nameField.current.focus();
                }}
              >
                {[{ id: null, name: "Default" }, ...environments].map((env) => (
                  <DropdownMenuCheckboxItem key={env.id ?? "default"} checked={env.id === selectedEnvId} onCheckedChange={() => pick(env.id)}>
                    <span className="truncate">{env.name}</span>
                  </DropdownMenuCheckboxItem>
                ))}
                {selected && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem disabled={busy} onSelect={() => open("rename")}>
                      Rename
                    </DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" disabled={busy} onSelect={() => void remove(selected)}>
                      Delete
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </h2>
          {outOfSync ? (
            <p role="alert" className="mt-1 text-xs text-warning-text">Couldn’t sync with cloudroom.dev. This may be out of date.</p>
          ) : (
            <p className="mt-1 text-xs text-subtle-foreground">{about}</p>
          )}
        </div>
        {!form && (
          <Button size="sm" variant="contrast" className="shrink-0 self-start" disabled={busy} onClick={() => open("create")}>
            <Icon name="Plus" className="size-3.5" />
            New environment
          </Button>
        )}
      </header>

      {form && (
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-recessed px-3 py-2.5">
          <Input
            ref={nameField}
            className={`h-8 min-w-44 flex-1 text-xs ${DIM_PLACEHOLDER}`}
            placeholder="Environment name (e.g. Work, Client A)"
            aria-label={form === "create" ? "New environment name" : "Rename environment"}
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={busy || !draft.trim()}>
            {form === "create" ? (busy ? "Creating…" : "Create") : "Save"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setForm(null)}>
            Cancel
          </Button>
        </form>
      )}
      {popup}
    </div>
  );
}

/** Auto-match rules for a named environment: exact repos beat GitHub orgs/owners. */
export function AutoMatchCard({
  envId,
  matchOrgs,
  matchRepos,
  busy,
  onChange,
}: {
  envId: string;
  matchOrgs: string[];
  matchRepos: string[];
  busy: boolean;
  onChange: (change: CloudEnvironmentChange) => Promise<unknown>;
}) {
  const [orgInput, setOrgInput] = useState("");
  const [repoInput, setRepoInput] = useState("");

  const addOrg = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = orgInput.trim().replace(/^@/, "").replace(/^https?:\/\/(www\.)?github\.com\//i, "").split(/[/?#]/)[0]?.toLowerCase() ?? "";
    if (!cleaned || busy || matchOrgs.includes(cleaned)) return;
    void onChange({ action: "updateEnv", envId, matchOrgs: [...matchOrgs, cleaned] }).then(() => setOrgInput(""), () => {});
  };

  const removeOrg = (org: string) => {
    void onChange({ action: "updateEnv", envId, matchOrgs: matchOrgs.filter((item) => item !== org) }).catch(() => {});
  };

  const addRepo = (event: FormEvent) => {
    event.preventDefault();
    const cleaned = repoInput.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "").split(/[/?#]/).slice(0, 2).join("/").replace(/\.git$/i, "").toLowerCase();
    if (!/^[\w.-]+\/[\w.-]+$/.test(cleaned) || busy || matchRepos.includes(cleaned)) return;
    void onChange({ action: "updateEnv", envId, matchRepos: [...matchRepos, cleaned] }).then(() => setRepoInput(""), () => {});
  };

  const removeRepo = (repo: string) => {
    void onChange({ action: "updateEnv", envId, matchRepos: matchRepos.filter((item) => item !== repo) }).catch(() => {});
  };

  return (
    <Card
      icon="GitBranch"
      title="Auto-match projects"
      description="New cloud threads in these GitHub orgs or repos use this environment automatically. Exact repos win over orgs."
    >
      <div className="space-y-3 border-t border-border px-4 py-3">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-subtle-foreground">GitHub orgs:</span>
            {matchOrgs.map((org) => (
              <span key={org} className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/15 px-2.5 py-0.5 font-mono text-xs text-primary-text">
                {org}/*
                <button type="button" aria-label={`Remove ${org}`} disabled={busy} onClick={() => removeOrg(org)} className="opacity-70 hover:opacity-100">
                  <Icon name="X" className="size-3" />
                </button>
              </span>
            ))}
            {!matchOrgs.length && <span className="text-xs text-subtle-foreground/70">None</span>}
          </div>
          <form onSubmit={addOrg} className="flex items-center gap-2">
            <Input
              className={`h-8 max-w-xs font-mono text-xs ${DIM_PLACEHOLDER}`}
              placeholder="acme-corp"
              aria-label="Add GitHub org"
              spellCheck={false}
              value={orgInput}
              onChange={(event) => setOrgInput(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !orgInput.trim()}>
              <Icon name="Plus" className="size-3.5" />
              Add org
            </Button>
          </form>
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-xs text-subtle-foreground">Exact repos:</span>
            {matchRepos.map((repo) => (
              <span key={repo} className="inline-flex items-center gap-1 rounded-full border border-primary/40 bg-primary/15 px-2.5 py-0.5 font-mono text-xs text-primary-text">
                {repo}
                <button type="button" aria-label={`Remove ${repo}`} disabled={busy} onClick={() => removeRepo(repo)} className="opacity-70 hover:opacity-100">
                  <Icon name="X" className="size-3" />
                </button>
              </span>
            ))}
            {!matchRepos.length && <span className="text-xs text-subtle-foreground/70">None</span>}
          </div>
          <form onSubmit={addRepo} className="flex items-center gap-2">
            <Input
              className={`h-8 max-w-xs font-mono text-xs ${DIM_PLACEHOLDER}`}
              placeholder="owner/repo"
              aria-label="Add GitHub repo"
              spellCheck={false}
              value={repoInput}
              onChange={(event) => setRepoInput(event.target.value)}
            />
            <Button type="submit" size="sm" variant="outline" disabled={busy || !repoInput.trim()}>
              <Icon name="Plus" className="size-3.5" />
              Add repo
            </Button>
          </form>
        </div>
      </div>
    </Card>
  );
}

/** Multi-account GitHub selector shown inside GithubCard for named envs (and extra accounts on Default). */
export function GithubAccountsRow({
  envId,
  selectedAccountId,
  accounts,
  busy,
  onSelectAccount,
  onAddAccount,
  onRemoveAccount,
}: {
  envId: string | null;
  selectedAccountId: string | null;
  accounts: CloudGithubAccountSummary[];
  busy: boolean;
  onSelectAccount: (accountId: string | null) => void;
  onAddAccount: () => void;
  onRemoveAccount: (accountId: string) => void;
}) {
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-subtle-foreground">
          {envId ? "GitHub account for this environment" : "Connected GitHub accounts"}
        </span>
        <Button size="sm" variant="outline" disabled={busy} onClick={onAddAccount}>
          <Icon name="Plus" className="size-3.5" />
          Add GitHub account
        </Button>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {envId && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onSelectAccount(null)}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors ${
              selectedAccountId === null
                ? "border-primary/40 bg-primary/15 text-primary-text"
                : "border-dashed border-border text-muted-foreground hover:text-foreground"
            }`}
          >
            {selectedAccountId === null && <Icon name="Check" className="size-3" />}
            Use Default
          </button>
        )}
        {accounts.map((acct) => {
          const active = envId ? selectedAccountId === acct.id : false;
          return (
            <span
              key={acct.id}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ${
                active
                  ? "border-primary/40 bg-primary/15 text-primary-text"
                  : "border-border bg-surface-recessed text-foreground"
              }`}
            >
              {envId ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onSelectAccount(acct.id)}
                  className="inline-flex items-center gap-1.5"
                >
                  {active && <Icon name="Check" className="size-3" />}
                  {acct.avatarUrl && <img src={acct.avatarUrl} alt="" className="size-4 rounded-full" />}
                  <span className="font-mono">@{acct.login}</span>
                </button>
              ) : (
                <span className="inline-flex items-center gap-1.5">
                  {acct.avatarUrl && <img src={acct.avatarUrl} alt="" className="size-4 rounded-full" />}
                  <span className="font-mono">@{acct.login}</span>
                </span>
              )}
              <button
                type="button"
                aria-label={`Remove @${acct.login}`}
                disabled={busy}
                onClick={() => onRemoveAccount(acct.id)}
                className="ml-0.5 text-subtle-foreground hover:text-destructive-text"
              >
                <Icon name="X" className="size-3" />
              </button>
            </span>
          );
        })}
        {!accounts.length && (
          <span className="text-xs text-subtle-foreground">No extra GitHub accounts connected yet.</span>
        )}
      </div>
    </div>
  );
}
