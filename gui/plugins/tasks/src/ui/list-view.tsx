import { useEffect, useMemo, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  TASK_PRIORITIES,
  TASK_SORTS,
  TASK_STATUSES,
  type Label,
  type Project,
  type Task,
  type TaskMetadata,
  type TaskPriority,
  type TaskSort,
  type TaskStatus,
} from "../contract.js";
import {
  ColorDot,
  LiveThreadDot,
  PriorityIcon,
  StatusIcon,
  useAsyncData,
  useTasksNav,
  useTasksRefresh,
  useTasksRpc,
} from "./shared.js";

const LIST_PREF_KEY = "room-tasks:list-preferences";

interface StoredScopePref {
  filters?: { statuses?: TaskStatus[]; priorities?: TaskPriority[]; search?: string };
  sort?: TaskSort;
}

function readScopePref(scope: string): StoredScopePref {
  try {
    const raw = window.localStorage.getItem(LIST_PREF_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { scopes?: Record<string, StoredScopePref> };
    return parsed?.scopes?.[scope] ?? {};
  } catch {
    return {};
  }
}

function writeScopePref(scope: string, pref: StoredScopePref): void {
  try {
    const raw = window.localStorage.getItem(LIST_PREF_KEY);
    const doc = raw ? (JSON.parse(raw) as { version?: number; scopes?: Record<string, StoredScopePref> }) : {};
    const scopes = doc?.scopes && typeof doc.scopes === "object" ? { ...doc.scopes } : {};
    scopes[scope] = pref;
    window.localStorage.setItem(LIST_PREF_KEY, JSON.stringify({ version: 1, scopes }));
  } catch {}
}

export function TaskListView({
  projectId,
  activeOnly = false,
  projects,
  onNewTask,
}: {
  projectId?: string;
  activeOnly?: boolean;
  projects: readonly Project[];
  onNewTask: (defaultProjectId?: string) => void;
}) {
  const rpc = useTasksRpc();
  const nav = useTasksNav();
  const refresh = useTasksRefresh();
  const prefScope = projectId ? `project:${projectId}` : activeOnly ? "active" : "all";
  const initialPref = useMemo(() => readScopePref(prefScope), [prefScope]);

  const [search, setSearch] = useState(initialPref.filters?.search ?? "");
  const [statusFilter, setStatusFilter] = useState<TaskStatus | "all">(initialPref.filters?.statuses?.[0] ?? "all");
  const [priorityFilter, setPriorityFilter] = useState<TaskPriority | "all">(initialPref.filters?.priorities?.[0] ?? "all");
  const [sort, setSort] = useState<TaskSort>(initialPref.sort && TASK_SORTS.includes(initialPref.sort) ? initialPref.sort : "manual");
  const [extraTasks, setExtraTasks] = useState<Task[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    const p = readScopePref(prefScope);
    setSearch(p.filters?.search ?? "");
    setStatusFilter(p.filters?.statuses?.[0] ?? "all");
    setPriorityFilter(p.filters?.priorities?.[0] ?? "all");
    setSort(p.sort && TASK_SORTS.includes(p.sort) ? p.sort : "manual");
  }, [prefScope]);

  useEffect(() => {
    writeScopePref(prefScope, {
      filters: {
        statuses: statusFilter === "all" ? [] : [statusFilter],
        priorities: priorityFilter === "all" ? [] : [priorityFilter],
        search,
      },
      sort,
    });
  }, [prefScope, statusFilter, priorityFilter, search, sort]);

  const labelsQuery = useAsyncData(
    async () => (projectId ? (await rpc.call("listLabels", { projectId })).labels : ([] as Label[])),
    [rpc, projectId, refresh.projects],
  );

  const pageQuery = useAsyncData(
    async () => {
      const res = await rpc.call("listTasks", {
        ...(projectId ? { projectId } : {}),
        ...(statusFilter !== "all" ? { statuses: [statusFilter] } : {}),
        ...(priorityFilter !== "all" ? { priorities: [priorityFilter] } : {}),
        activeOnly,
        parentTaskId: null,
        ...(search.trim() ? { search: search.trim() } : {}),
        sort,
        limit: 100,
      });
      return res;
    },
    [rpc, projectId, statusFilter, priorityFilter, activeOnly, search, sort, refresh.tasks, refresh.projects, refresh.threads],
  );

  useEffect(() => {
    setExtraTasks([]);
    setNextCursor(pageQuery.data?.nextCursor ?? null);
  }, [pageQuery.data]);

  const tasks = useMemo(() => [...(pageQuery.data?.tasks ?? []), ...extraTasks], [pageQuery.data, extraTasks]);

  const metaQuery = useAsyncData(
    async () => {
      if (tasks.length === 0) return new Map<string, TaskMetadata>();
      const res = await rpc.call("getTaskMetadata", { taskIds: tasks.slice(0, 500).map((t) => t.id) });
      return new Map(res.metadata.map((m) => [m.taskId, m]));
    },
    [rpc, tasks.map((t) => t.id).join(","), refresh.threads, refresh.tasks],
  );

  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);
  const labelMap = useMemo(() => new Map((labelsQuery.data ?? []).map((l) => [l.id, l])), [labelsQuery.data]);

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await rpc.call("listTasks", {
        ...(projectId ? { projectId } : {}),
        ...(statusFilter !== "all" ? { statuses: [statusFilter] } : {}),
        ...(priorityFilter !== "all" ? { priorities: [priorityFilter] } : {}),
        activeOnly,
        parentTaskId: null,
        ...(search.trim() ? { search: search.trim() } : {}),
        sort,
        limit: 100,
        cursor: nextCursor,
      });
      setExtraTasks((prev) => [...prev, ...res.tasks]);
      setNextCursor(res.nextCursor);
    } finally {
      setLoadingMore(false);
    }
  };

  const quickUpdate = async (taskId: string, patch: { status?: TaskStatus; priority?: TaskPriority }) => {
    await rpc.call("updateTask", { taskId, ...patch });
    refresh.bump("tasks");
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs">
        <div className="relative flex-1 min-w-44">
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search tasks by key or title…"
            className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
        <select
          aria-label="Filter by status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value as TaskStatus | "all")}
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
        >
          <option value="all">All statuses</option>
          {TASK_STATUSES.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABEL[s]}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter by priority"
          value={priorityFilter}
          onChange={(e) => setPriorityFilter(e.target.value as TaskPriority | "all")}
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
        >
          <option value="all">All priorities</option>
          {TASK_PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {PRIORITY_LABEL[p]}
            </option>
          ))}
        </select>
        <select
          aria-label="Sort tasks"
          value={sort}
          onChange={(e) => setSort(e.target.value as TaskSort)}
          className="rounded-md border border-border bg-background px-2 py-1 text-xs"
        >
          {TASK_SORTS.map((s) => (
            <option key={s} value={s}>
              Sort: {s}
            </option>
          ))}
        </select>
        <Button size="sm" onClick={() => onNewTask(projectId)}>
          <Icon name="Plus" className="mr-1 size-3.5" />
          New task
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {pageQuery.error ? (
          <div className="p-4 text-xs text-destructive">{pageQuery.error}</div>
        ) : pageQuery.loading && tasks.length === 0 ? (
          <div className="p-6 text-xs text-muted-foreground">Loading tasks…</div>
        ) : tasks.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-10 text-center text-xs text-muted-foreground">
            <Icon name="ListTodo" className="size-6 opacity-50" />
            <p>{activeOnly ? "No tasks have active agents right now." : "No matching tasks yet."}</p>
            {projects.length > 0 ? (
              <Button size="sm" variant="outline" onClick={() => onNewTask(projectId)}>
                Create a task
              </Button>
            ) : null}
          </div>
        ) : (
          <div className="divide-y divide-border">
            {tasks.map((task) => {
              const meta = metaQuery.data?.get(task.id);
              const proj = projectMap.get(task.projectId);
              return (
                <div
                  key={task.id}
                  className="flex items-center gap-2.5 px-4 py-2 text-xs hover:bg-muted/40 transition-colors"
                >
                  <select
                    aria-label={`Status for ${task.key}`}
                    value={task.status}
                    onChange={(e) => void quickUpdate(task.id, { status: e.target.value as TaskStatus })}
                    className="rounded border border-transparent bg-transparent py-0.5 text-xs hover:border-border"
                  >
                    {TASK_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {STATUS_LABEL[s]}
                      </option>
                    ))}
                  </select>

                  <StatusIcon status={task.status} />
                  <span className="w-20 shrink-0 font-mono text-muted-foreground">{task.key}</span>

                  <button
                    type="button"
                    onClick={() => nav.go({ kind: "task", taskKey: task.key })}
                    className="min-w-0 flex-1 truncate text-left text-sm font-medium text-foreground hover:underline"
                  >
                    {task.title}
                  </button>

                  {task.labelIds.map((lid) => {
                    const label = labelMap.get(lid);
                    if (!label) return null;
                    return (
                      <span
                        key={lid}
                        className="inline-flex items-center gap-1 rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground"
                      >
                        <ColorDot color={label.color} className="size-1.5" />
                        {label.name}
                      </span>
                    );
                  })}

                  {!projectId && proj ? (
                    <span className="hidden sm:inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                      <ColorDot color={proj.color} className="size-1.5" />
                      {proj.prefix}
                    </span>
                  ) : null}

                  {meta?.activeThreads.length ? (
                    <span
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-600 dark:text-amber-400"
                      title={`${meta.activeThreads.length} active agent thread(s)`}
                    >
                      <LiveThreadDot status={meta.activeThreads[0]!.liveStatus} />
                      {meta.activeThreads.length}
                    </span>
                  ) : null}

                  {meta && meta.attachmentCount > 0 ? (
                    <span className="inline-flex items-center gap-0.5 text-muted-foreground" title={`${meta.attachmentCount} attachment(s)`}>
                      <Icon name="Paperclip" className="size-3" />
                      {meta.attachmentCount}
                    </span>
                  ) : null}

                  {task.dueDate ? (
                    <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{task.dueDate}</span>
                  ) : null}

                  <button
                    type="button"
                    title={`Priority: ${PRIORITY_LABEL[task.priority]}`}
                    onClick={() => {
                      const idx = TASK_PRIORITIES.indexOf(task.priority);
                      const next = TASK_PRIORITIES[(idx + 1) % TASK_PRIORITIES.length]!;
                      void quickUpdate(task.id, { priority: next });
                    }}
                    className="rounded p-1 hover:bg-muted"
                  >
                    <PriorityIcon priority={task.priority} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {nextCursor ? (
          <div className="flex justify-center p-3">
            <Button size="sm" variant="outline" disabled={loadingMore} onClick={() => void loadMore()}>
              {loadingMore ? "Loading…" : "Load more"}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
