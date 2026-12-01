import { useCallback, useEffect, useMemo, useState } from "react";
import {
  definePluginApp,
  useRoomNavigate,
  useRealtime,
  useRpc,
  type PluginNavPanelProps,
} from "@cloudroom/plugin-sdk/app";
import { Badge } from "@cloudroom/shared-ui/badge";
import { Button } from "@cloudroom/shared-ui/button";
import { Input } from "@cloudroom/shared-ui/input";
import { Tabs, TabsList, TabsTrigger } from "@cloudroom/shared-ui/tabs";
import { toast } from "sonner";
import type { CachedItem, githubRpcContract, RepoBinding, ThreadLink } from "./src/contract.js";
import { IssueDetailView, NewIssueForm, PullDetailView, ThreadPullTab } from "./src/detail.js";
import {
  formatRoute,
  isUntrustedAuthor,
  matchesFilter,
  parseFilterQuery,
  parseRoute,
  suggestQualifiers,
  type PanelRoute,
} from "./src/query.js";

function PanelHeader() {
  const rpc = useRpc<typeof githubRpcContract>();
  const [syncing, setSyncing] = useState(false);
  const refresh = async () => {
    setSyncing(true);
    try {
      const res = await rpc.call("refresh", null);
      toast.success(`Synced ${res.items} items across ${res.repos} repos`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sync failed");
    } finally {
      setSyncing(false);
    }
  };
  return (
    <Button variant="outline" size="sm" disabled={syncing} onClick={() => void refresh()}>
      {syncing ? "Syncing…" : "Refresh"}
    </Button>
  );
}

function GithubPanel({ subPath = "" }: PluginNavPanelProps) {
  const rpc = useRpc<typeof githubRpcContract>();
  const nav = useRoomNavigate();
  const route = useMemo(() => parseRoute(subPath), [subPath]);

  const [status, setStatus] = useState<{
    ghOk: boolean;
    ghState: "ready" | "needs_configuration" | "unavailable";
    ghError: string | null;
    repos: RepoBinding[];
    lastSyncedAt: string | null;
  } | null>(null);
  const [items, setItems] = useState<CachedItem[]>([]);
  const [links, setLinks] = useState<Record<string, ThreadLink[]>>({});
  const [viewer, setViewer] = useState<string | null>(null);
  const [query, setQuery] = useState("is:open ");
  const [showHints, setShowHints] = useState(false);

  const go = useCallback((next: PanelRoute) => nav.toPluginPanel("github", { subPath: formatRoute(next) }), [nav]);

  const loadAll = useCallback(async () => {
    const [st, list, lnk] = await Promise.all([
      rpc.call("status", null),
      rpc.call("listItems", {}),
      rpc.call("listLinks", null),
    ]);
    setStatus(st);
    setItems(list.items);
    setLinks(lnk.links);
    if (st.ghOk) {
      void rpc.call("viewer", null).then((v) => setViewer(v.login)).catch(() => {});
    }
  }, [rpc]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useRealtime("data-changed", () => void loadAll());
  useRealtime("links-changed", () => void rpc.call("listLinks", null).then((r) => setLinks(r.links)).catch(() => {}));

  const kind: "issue" | "pr" = route.view === "pulls" ? "pr" : "issue";
  const kindItems = useMemo(() => items.filter((i) => i.kind === kind), [items, kind]);
  const parsed = useMemo(() => parseFilterQuery(query), [query]);
  const visible = useMemo(() => kindItems.filter((i) => matchesFilter(i, parsed, viewer)), [kindItems, parsed, viewer]);

  const vocab = useMemo(() => {
    const users = new Set<string>();
    const labels = new Set<string>();
    const repos = new Set<string>();
    for (const i of kindItems) {
      users.add(i.author);
      for (const a of i.assignees) users.add(a);
      for (const l of i.labels) labels.add(l);
      repos.add(i.repo);
    }
    return { users: [...users].sort(), labels: [...labels].sort(), repos: [...repos].sort() };
  }, [kindItems]);

  const lastToken = query.split(/\s+/).at(-1) ?? "";
  const hints = useMemo(() => suggestQualifiers(lastToken, vocab, kind, viewer), [kind, lastToken, viewer, vocab]);

  const applyHint = (insert: string) => {
    const parts = query.split(/\s+/);
    parts[parts.length - 1] = insert.trimEnd();
    setQuery(`${parts.join(" ")}${insert.endsWith(" ") ? " " : ""}`);
  };

  const quickDispatch = async (item: CachedItem) => {
    try {
      const fn = item.kind === "pr" ? "startReview" : "startWork";
      const { threadId } = await rpc.call(fn, { repo: item.repo, number: item.number });
      nav.toThread(threadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start agent");
    }
  };

  if (status && !status.ghOk) {
    return (
      <div className="p-4 text-xs space-y-2">
        <p className="font-medium text-destructive">GitHub CLI is not ready ({status.ghState}).</p>
        <pre className="whitespace-pre-wrap rounded bg-surface-recessed p-2.5 text-muted-foreground">{status.ghError}</pre>
      </div>
    );
  }

  if (status && status.repos.length === 0) {
    return (
      <p className="p-4 text-xs text-muted-foreground">
        No GitHub repos tracked yet. Add a Cloudroom project with a GitHub origin remote, or list repos in the extraRepos plugin setting.
      </p>
    );
  }

  if (route.view === "issue") {
    const key = `issue:${route.repo}#${route.number}`;
    return (
      <div className="p-4">
        <IssueDetailView repo={route.repo} number={route.number} viewer={viewer} links={links[key] ?? []} onBack={() => go({ view: "issues" })} />
      </div>
    );
  }

  if (route.view === "pull") {
    const key = `pr:${route.repo}#${route.number}`;
    return (
      <div className="p-4">
        <PullDetailView repo={route.repo} number={route.number} viewer={viewer} links={links[key] ?? []} onBack={() => go({ view: "pulls" })} />
      </div>
    );
  }

  if (route.view === "new") {
    return (
      <div className="p-4">
        <NewIssueForm
          repos={status?.repos ?? []}
          onCreated={(repo, num) => go(num ? { view: "issue", repo, number: num } : { view: "issues" })}
          onCancel={() => go({ view: "issues" })}
        />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 p-4">
      <div className="flex items-center gap-2">
        <Tabs value={route.view} onValueChange={(v) => go(v === "pulls" ? { view: "pulls" } : { view: "issues" })}>
          <TabsList>
            <TabsTrigger value="issues">Issues</TabsTrigger>
            <TabsTrigger value="pulls">Pull requests</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex-1" />
        {route.view === "issues" ? <Button size="sm" onClick={() => go({ view: "new" })}>New issue</Button> : null}
      </div>

      <div className="relative">
        <Input
          value={query}
          onFocus={() => setShowHints(true)}
          onBlur={() => setTimeout(() => setShowHints(false), 150)}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Filter with is:open, repo:, label:, assignee:@me…"
          aria-label="Filter GitHub items"
        />
        {showHints && hints.length > 0 ? (
          <div className="absolute z-30 mt-1 max-h-48 w-full overflow-y-auto rounded-md border bg-popover p-1 shadow-md">
            {hints.slice(0, 10).map((h) => (
              <button
                key={h.insert}
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyHint(h.insert);
                }}
                className="flex w-full cursor-pointer items-center justify-between rounded px-2 py-1 text-left text-xs hover:bg-state-hover"
              >
                <span className="font-mono">{h.label}</span>
                {h.note ? <span className="text-muted-foreground">{h.note}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="divide-y divide-border-hairline rounded-lg border border-border-hairline bg-card">
        {visible.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">No matching {kind === "pr" ? "pull requests" : "issues"}.</p>
        ) : (
          visible.map((item) => {
            const itemLinks = links[`${item.kind}:${item.repo}#${item.number}`] ?? [];
            const external = isUntrustedAuthor(item, viewer);
            return (
              <div key={`${item.repo}#${item.number}`} className="flex items-center gap-3 px-3 py-2.5 text-xs hover:bg-state-hover/40">
                <button
                  type="button"
                  onClick={() => go({ view: item.kind === "pr" ? "pull" : "issue", repo: item.repo, number: item.number })}
                  className="min-w-0 flex-1 cursor-pointer text-left"
                >
                  <div className="flex items-center gap-1.5">
                    <Badge variant={item.state === "OPEN" ? "default" : "secondary"}>{item.state}</Badge>
                    <span className="truncate font-medium text-foreground">{item.title}</span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="font-mono">{item.repo}#{item.number}</span>
                    <span>@{item.author}</span>
                    {item.labels.slice(0, 3).map((l) => <Badge key={l} variant="outline">{l}</Badge>)}
                  </div>
                </button>
                {itemLinks.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => nav.toThread(itemLinks[itemLinks.length - 1]!.threadId)}
                    className="cursor-pointer rounded-full bg-surface-selected px-2 py-0.5 text-[11px] font-medium"
                  >
                    ⚡ {itemLinks.length}
                  </button>
                ) : null}
                {external ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => go({ view: item.kind === "pr" ? "pull" : "issue", repo: item.repo, number: item.number })}
                  >
                    View
                  </Button>
                ) : (
                  <Button variant="outline" size="sm" onClick={() => void quickDispatch(item)}>
                    {item.kind === "pr" ? "Review" : "Send agent"}
                  </Button>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "github",
    title: "GitHub",
    icon: "Github",
    path: "github",
    component: GithubPanel,
    headerContent: PanelHeader,
  });
  app.slots.threadPanelAction({
    id: "pull",
    title: "GitHub PR",
    icon: "Github",
    component: ThreadPullTab,
  });
});
