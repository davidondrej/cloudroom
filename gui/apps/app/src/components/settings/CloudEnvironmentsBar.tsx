import { useState, type FormEvent } from "react";
import type { CloudEnvironment, CloudEnvironmentChange, CloudEnvironmentSummary, CloudGithubAccountSummary } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Card } from "./CloudEnvironmentSettingsSection";

const DIM_PLACEHOLDER = "placeholder:text-subtle-foreground/60";

/** Clean pill switcher for Default + named Cloud environments, plus inline create / rename / delete (ADR 20261201-163000). */
export function EnvironmentSwitcher({
  selectedEnvId,
  environments,
  busy,
  onSelect,
  onChange,
}: {
  selectedEnvId: string | null;
  environments: CloudEnvironmentSummary[];
  busy: boolean;
  onSelect: (envId: string | null) => void;
  onChange: (change: CloudEnvironmentChange) => Promise<CloudEnvironment>;
}) {
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const selected = selectedEnvId ? environments.find((env) => env.id === selectedEnvId) ?? null : null;

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    try {
      const result = await onChange({ action: "createEnv", name: trimmed });
      setNewName("");
      setCreating(false);
      onSelect(result.envId ?? null);
    } catch {
      // Error surfaces in the parent alert.
    }
  };

  const rename = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = renameDraft.trim();
    if (!selected || !trimmed || busy) return;
    if (trimmed === selected.name) {
      setRenaming(false);
      return;
    }
    try {
      await onChange({ action: "updateEnv", envId: selected.id, name: trimmed });
      setRenaming(false);
    } catch {
      // Error surfaces in the parent alert.
    }
  };

  const remove = async () => {
    if (!selected || busy) return;
    try {
      await onChange({ action: "deleteEnv", envId: selected.id });
      setConfirmDelete(false);
      onSelect(null);
    } catch {
      // Error surfaces in the parent alert.
    }
  };

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => { setRenaming(false); setConfirmDelete(false); onSelect(null); }}
          className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
            selectedEnvId === null
              ? "border-primary/40 bg-primary/15 text-primary-text"
              : "border-border bg-surface-recessed text-muted-foreground hover:text-foreground"
          }`}
        >
          Default
        </button>
        {environments.map((env) => {
          const active = selectedEnvId === env.id;
          const matches = env.matchOrgs.length + env.matchRepos.length;
          return (
            <button
              key={env.id}
              type="button"
              onClick={() => { setRenaming(false); setConfirmDelete(false); onSelect(env.id); }}
              className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
                active
                  ? "border-primary/40 bg-primary/15 text-primary-text"
                  : "border-border bg-surface-recessed text-muted-foreground hover:text-foreground"
              }`}
            >
              <span>{env.name}</span>
              {matches > 0 && <span className="text-2xs opacity-70">{matches}</span>}
            </button>
          );
        })}
        {!creating && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 rounded-full px-2.5 text-xs text-subtle-foreground hover:text-foreground"
            disabled={busy}
            onClick={() => setCreating(true)}
          >
            <Icon name="Plus" className="size-3.5" />
            New environment
          </Button>
        )}
      </div>

      {creating && (
        <form onSubmit={(event) => void create(event)} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface-recessed px-3 py-2.5">
          <Input
            className={`h-8 min-w-44 flex-1 text-xs ${DIM_PLACEHOLDER}`}
            placeholder="Environment name (e.g. Work, Client A)"
            aria-label="New environment name"
            autoFocus
            value={newName}
            onChange={(event) => setNewName(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={busy || !newName.trim()}>
            {busy ? "Creating…" : "Create"}
          </Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setCreating(false); setNewName(""); }}>
            Cancel
          </Button>
        </form>
      )}

      {selected && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface-recessed/70 px-3.5 py-2 text-xs">
          {renaming ? (
            <form onSubmit={(event) => void rename(event)} className="flex flex-1 flex-wrap items-center gap-2">
              <Input
                className="h-7 min-w-40 flex-1 text-xs"
                aria-label="Rename environment"
                autoFocus
                value={renameDraft}
                onChange={(event) => setRenameDraft(event.target.value)}
              />
              <Button type="submit" size="sm" className="h-7" disabled={busy || !renameDraft.trim()}>
                Save
              </Button>
              <Button type="button" size="sm" variant="ghost" className="h-7" disabled={busy} onClick={() => setRenaming(false)}>
                Cancel
              </Button>
            </form>
          ) : (
            <>
              <p className="min-w-0 text-subtle-foreground">
                Editing <span className="font-medium text-foreground">{selected.name}</span>. Agent logins inherit from Default.
              </p>
              <div className="flex shrink-0 items-center gap-1">
                {!confirmDelete ? (
                  <>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-subtle-foreground"
                      disabled={busy}
                      onClick={() => { setRenameDraft(selected.name); setRenaming(true); }}
                    >
                      Rename
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs text-destructive-text"
                      disabled={busy}
                      onClick={() => setConfirmDelete(true)}
                    >
                      Delete
                    </Button>
                  </>
                ) : (
                  <>
                    <span className="mr-1 text-destructive-text">Delete {selected.name}?</span>
                    <Button size="sm" variant="destructive" className="h-7 text-xs" disabled={busy} onClick={() => void remove()}>
                      Confirm
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 text-xs" disabled={busy} onClick={() => setConfirmDelete(false)}>
                      Cancel
                    </Button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      )}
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
