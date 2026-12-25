import { useCallback, useEffect, useState } from "react";
import {
  experimental_Diff as Diff,
  experimental_FileLink as FileLink,
  UrlLink,
  useRoomNavigate,
  useRpc,
  type PluginThreadPanelProps,
} from "@cloudroom/plugin-sdk/app";
import { Badge } from "@cloudroom/shared-ui/badge";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Input } from "@cloudroom/shared-ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@cloudroom/shared-ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@cloudroom/shared-ui/tabs";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import { toast } from "sonner";
import type { githubRpcContract, IssueDetail, PullDetail, RepoBinding, SourceThread, ThreadLink } from "./contract.js";
import { isUntrustedAuthor, SafeMarkdown } from "./query.js";

function ExternalAuthorWarning({ author }: { author: string }) {
  return (
    <div className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
      Opened by external author <span className="font-mono font-medium">@{author}</span>. Inspect before handing off to an agent.
    </div>
  );
}

export function SourceThreadLink({ source }: { source: SourceThread }) {
  const navigate = useRoomNavigate();
  const rpc = useRpc<typeof githubRpcContract>();
  const [restoring, setRestoring] = useState(false);

  const restore = async () => {
    setRestoring(true);
    try {
      await rpc.call("unarchiveThread", { threadId: source.threadId });
      navigate.toThread(source.threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not unarchive thread");
    } finally {
      setRestoring(false);
    }
  };
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs">
      <button
        type="button"
        onClick={() => navigate.toThread(source.threadId)}
        title={`${source.title} (${source.threadId})`}
        className="flex min-w-0 cursor-pointer items-center gap-1.5 hover:underline"
      >
        <span className="shrink-0 text-muted-foreground">{source.archived ? "Archived thread" : "Thread"}</span>
        <span className="truncate text-file-accent">{source.title}</span>
      </button>
      {source.archived ? (
        <button
          type="button"
          disabled={restoring}
          onClick={() => void restore()}
          className="cursor-pointer font-medium text-foreground underline underline-offset-2 disabled:opacity-50"
        >
          {restoring ? "Restoring…" : "Unarchive and open"}
        </button>
      ) : null}
    </div>
  );
}

function LinkedThreads({ links }: { links: readonly ThreadLink[] }) {
  const navigate = useRoomNavigate();
  if (links.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {links.map((l) => (
        <button
          key={l.threadId}
          type="button"
          onClick={() => navigate.toThread(l.threadId)}
          className="cursor-pointer rounded-full bg-surface-selected px-2 py-0.5 text-[11px] font-medium text-foreground hover:opacity-80"
        >
          {l.kind === "pr" ? "Review" : "Thread"} {l.threadId.slice(0, 10)}
        </button>
      ))}
    </div>
  );
}

export function IssueDetailView({
  repo,
  number,
  viewer,
  links,
  onBack,
}: {
  repo: string;
  number: number;
  viewer: string | null;
  links: readonly ThreadLink[];
  onBack: () => void;
}) {
  const rpc = useRpc<typeof githubRpcContract>();
  const navigate = useRoomNavigate();
  const [issue, setIssue] = useState<IssueDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [allLabels, setAllLabels] = useState<string[]>([]);
  const [allUsers, setAllUsers] = useState<string[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await rpc.call("getIssue", { repo, number });
      setIssue(res.issue);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load issue");
    } finally {
      setLoading(false);
    }
  }, [number, repo, rpc]);

  useEffect(() => {
    void load();
    void rpc.call("repositoryLabels", { repo }).then((r) => setAllLabels(r.labels)).catch(() => {});
    void rpc.call("assignableUsers", { repo }).then((r) => setAllUsers(r.users)).catch(() => {});
  }, [load, repo, rpc]);

  const toggleState = async () => {
    if (!issue) return;
    const next = issue.state === "OPEN" ? "closed" : "open";
    try {
      await rpc.call("setIssueState", { repo, number, state: next });
      setIssue({ ...issue, state: next.toUpperCase() });
      toast.success(next === "closed" ? "Issue closed" : "Issue reopened");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update state");
    }
  };

  const toggleLabel = async (label: string) => {
    if (!issue) return;
    const next = issue.labels.includes(label) ? issue.labels.filter((l) => l !== label) : [...issue.labels, label];
    try {
      const res = await rpc.call("setLabels", { repo, number, labels: next });
      setIssue({ ...issue, labels: res.labels });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update labels");
    }
  };

  const toggleAssignee = async (user: string) => {
    if (!issue) return;
    const next = issue.assignees.includes(user) ? issue.assignees.filter((u) => u !== user) : [...issue.assignees, user];
    try {
      const res = await rpc.call("setAssignees", { repo, number, assignees: next });
      setIssue({ ...issue, assignees: res.assignees });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update assignees");
    }
  };

  const postComment = async () => {
    if (!comment.trim()) return;
    setBusy(true);
    try {
      await rpc.call("commentIssue", { repo, number, body: comment });
      setComment("");
      toast.success("Comment posted");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to post comment");
    } finally {
      setBusy(false);
    }
  };

  const sendAgent = async () => {
    setBusy(true);
    try {
      const { threadId } = await rpc.call("startWork", { repo, number });
      navigate.toThread(threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start agent");
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <p className="p-4 text-xs text-muted-foreground">Loading issue…</p>;
  if (error || !issue) {
    return (
      <div className="space-y-2 p-4 text-xs">
        <Button variant="outline" size="sm" onClick={onBack}>Back</Button>
        <p className="text-destructive">{error ?? "Issue not found"}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={onBack}>Back</Button>
        <Badge variant={issue.state === "OPEN" ? "default" : "secondary"}>{issue.state}</Badge>
        <span className="font-mono text-xs text-muted-foreground">{repo}#{number}</span>
        <UrlLink href={issue.url} className="text-xs text-file-accent underline">Open on GitHub</UrlLink>
        <div className="flex-1" />
        <Button variant="outline" size="sm" onClick={() => void toggleState()}>
          {issue.state === "OPEN" ? "Close issue" : "Reopen issue"}
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void sendAgent()}>
          Send agent
        </Button>
      </div>

      <h2 className="text-base font-semibold text-foreground">{issue.title}</h2>
      {isUntrustedAuthor(issue, viewer) ? <ExternalAuthorWarning author={issue.author} /> : null}
      <LinkedThreads links={links} />

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">Labels ({issue.labels.length})</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuLabel>Labels</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {allLabels.map((l) => (
              <DropdownMenuCheckboxItem key={l} checked={issue.labels.includes(l)} onCheckedChange={() => void toggleLabel(l)}>
                {l}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">Assignees ({issue.assignees.length})</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuLabel>Assignees</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {allUsers.map((u) => (
              <DropdownMenuCheckboxItem key={u} checked={issue.assignees.includes(u)} onCheckedChange={() => void toggleAssignee(u)}>
                @{u}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        {issue.labels.map((l) => <Badge key={l} variant="secondary">{l}</Badge>)}
      </div>

      <div className="rounded-lg border border-border-hairline bg-card p-3.5">
        <div className="mb-2 text-[11px] text-muted-foreground">@{issue.author}</div>
        <SafeMarkdown text={issue.body} />
      </div>

      {issue.comments.length > 0 ? (
        <div className="space-y-2">
          <h3 className="text-xs font-semibold text-muted-foreground">Comments ({issue.comments.length})</h3>
          {issue.comments.map((c, idx) => (
            <div key={idx} className="rounded-lg border border-border-hairline bg-card p-3">
              <div className="mb-1.5 text-[11px] text-muted-foreground">@{c.author} · {c.createdAt.slice(0, 10)}</div>
              <SafeMarkdown text={c.body} />
            </div>
          ))}
        </div>
      ) : null}

      <div className="space-y-2">
        <Textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Write a comment…" rows={3} />
        <Button size="sm" disabled={busy || !comment.trim()} onClick={() => void postComment()}>
          Comment
        </Button>
      </div>
    </div>
  );
}

export function PullDetailView({
  repo,
  number,
  viewer,
  links,
  source,
  environmentId,
  onBack,
}: {
  repo: string;
  number: number;
  viewer: string | null;
  links: readonly ThreadLink[];
  source?: SourceThread;
  environmentId?: string | null;
  onBack?: () => void;
}) {
  const rpc = useRpc<typeof githubRpcContract>();
  const navigate = useRoomNavigate();
  const [pull, setPull] = useState<PullDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await rpc.call("getPull", { repo, number });
      setPull(res.pull);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load pull request");
    } finally {
      setLoading(false);
    }
  }, [number, repo, rpc]);

  useEffect(() => {
    void load();
  }, [load]);

  const startReview = async () => {
    setBusy(true);
    try {
      const { threadId } = await rpc.call("startReview", { repo, number });
      navigate.toThread(threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start review");
    } finally {
      setBusy(false);
    }
  };

  const postComment = async () => {
    if (!comment.trim()) return;
    setBusy(true);
    try {
      await rpc.call("commentPull", { repo, number, body: comment });
      setComment("");
      toast.success("Comment posted");
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to post comment");
    } finally {
      setBusy(false);
    }
  };

  if (loading) return <p className="p-4 text-xs text-muted-foreground">Loading pull request…</p>;
  if (error || !pull) {
    return (
      <div className="space-y-2 p-4 text-xs">
        {onBack ? <Button variant="outline" size="sm" onClick={onBack}>Back</Button> : null}
        <p className="text-destructive">{error ?? "Pull request not found"}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {onBack ? <Button variant="outline" size="sm" onClick={onBack}>Back</Button> : null}
        <Badge variant={pull.state === "OPEN" ? "default" : "secondary"}>{pull.state}</Badge>
        <span className="font-mono text-xs text-muted-foreground">{repo}#{number}</span>
        <span className="font-mono text-[11px] text-subtle-foreground">{pull.headRefName} → {pull.baseRefName}</span>
        <UrlLink href={pull.url} className="text-xs text-file-accent underline">GitHub</UrlLink>
        <div className="flex-1" />
        <Button size="sm" disabled={busy} onClick={() => void startReview()}>Review with agent</Button>
      </div>

      <h2 className="text-base font-semibold text-foreground">{pull.title}</h2>
      {source ? <SourceThreadLink source={source} /> : null}
      {isUntrustedAuthor(pull, viewer) ? <ExternalAuthorWarning author={pull.author} /> : null}
      <LinkedThreads links={links} />

      <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
        <span className="text-diff-added">+{pull.additions}</span>
        <span className="text-diff-removed">-{pull.deletions}</span>
        <span>{pull.changedFiles} files</span>
        {pull.reviewDecision ? <Badge variant="outline">{pull.reviewDecision}</Badge> : null}
      </div>

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="files">Files ({pull.files.length})</TabsTrigger>
          <TabsTrigger value="checks">Checks ({pull.checks.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="space-y-3 pt-2">
          <div className="rounded-lg border border-border-hairline bg-card p-3">
            <SafeMarkdown text={pull.body} />
          </div>
          {pull.comments.map((c, idx) => (
            <div key={idx} className="rounded-lg border border-border-hairline bg-card p-3">
              <div className="mb-1 text-[11px] text-muted-foreground">@{c.author}</div>
              <SafeMarkdown text={c.body} />
            </div>
          ))}
          <div className="space-y-2">
            <Textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Add a PR comment…" rows={3} />
            <Button size="sm" disabled={busy || !comment.trim()} onClick={() => void postComment()}>Comment</Button>
          </div>
        </TabsContent>

        <TabsContent value="files" className="space-y-3 pt-2">
          {pull.files.map((f) => (
            <div key={f.path} className="overflow-hidden rounded-lg border border-border-hairline bg-card">
              <div className="flex items-center justify-between border-b border-border-hairline px-3 py-1.5 text-xs">
                {environmentId ? (
                  <FileLink target={{ kind: "workspace", environmentId, path: f.path }}>{f.path}</FileLink>
                ) : (
                  <span className="font-mono text-foreground">{f.path}</span>
                )}
                <span className="font-mono text-[11px]">
                  <span className="text-diff-added">+{f.additions}</span>{" "}
                  <span className="text-diff-removed">-{f.deletions}</span>
                </span>
              </div>
              {f.patch ? <Diff patch={f.patch} path={f.path} /> : null}
            </div>
          ))}
        </TabsContent>

        <TabsContent value="checks" className="space-y-1.5 pt-2">
          {pull.checks.length === 0 ? (
            <p className="text-xs text-muted-foreground">No status checks reported.</p>
          ) : (
            pull.checks.map((chk, idx) => (
              <div key={idx} className="flex items-center justify-between rounded border border-border-hairline bg-card px-3 py-2 text-xs">
                <span>{chk.name}</span>
                <div className="flex items-center gap-2">
                  <Badge variant={chk.status === "failure" ? "destructive" : "secondary"}>{chk.status}</Badge>
                  {chk.url ? <UrlLink href={chk.url} className="text-file-accent underline">Details</UrlLink> : null}
                </div>
              </div>
            ))
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function NewIssueForm({
  repos,
  onCreated,
  onCancel,
}: {
  repos: readonly RepoBinding[];
  onCreated: (repo: string, number: number | null) => void;
  onCancel: () => void;
}) {
  const rpc = useRpc<typeof githubRpcContract>();
  const [repo, setRepo] = useState(repos[0]?.repo ?? "");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);

  const submit = async () => {
    if (!repo || !title.trim()) return;
    setSaving(true);
    try {
      const res = await rpc.call("createIssue", { repo, title, body });
      toast.success("Issue created");
      onCreated(repo, res.number);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to create issue");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-3">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">New issue</h2>
        <Button variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
      </div>
      <Select value={repo} onValueChange={setRepo}>
        <SelectTrigger className="h-8 text-xs">
          <SelectValue placeholder="Choose repository" />
        </SelectTrigger>
        <SelectContent>
          {repos.map((r) => <SelectItem key={r.repo} value={r.repo}>{r.repo}</SelectItem>)}
        </SelectContent>
      </Select>
      <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Issue title" />
      <Textarea value={body} onChange={(e) => setBody(e.target.value)} placeholder="Describe the issue (Markdown supported)…" rows={6} />
      <Button size="sm" disabled={saving || !repo || !title.trim()} onClick={() => void submit()}>
        Create issue
      </Button>
    </div>
  );
}

export function ThreadPullTab({ threadId }: PluginThreadPanelProps) {
  const rpc = useRpc<typeof githubRpcContract>();
  const [info, setInfo] = useState<{ repo: string; number: number; environmentId: string | null } | null>(null);
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    setDone(false);
    void rpc
      .call("pullForThread", { threadId })
      .then((res) => {
        if (active) setInfo(res.pull);
      })
      .finally(() => {
        if (active) setDone(true);
      });
    return () => {
      active = false;
    };
  }, [rpc, threadId]);

  if (!done) return <p className="p-4 text-xs text-muted-foreground">Looking up pull request…</p>;
  if (!info) return <p className="p-4 text-xs text-muted-foreground">No GitHub pull request linked to this thread.</p>;
  return (
    <div className="h-full min-h-0 overflow-y-auto p-4">
      <PullDetailView repo={info.repo} number={info.number} environmentId={info.environmentId} viewer={null} links={[]} />
    </div>
  );
}
