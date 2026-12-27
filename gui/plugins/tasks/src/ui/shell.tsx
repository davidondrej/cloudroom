import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginMessageDirectiveProps, PluginNavPanelProps, PluginThreadPanelProps } from "@cloudroom/plugin-sdk/app";
import { useRoomNavigate, useRealtime } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import {
  PRIORITY_LABEL,
  STATUS_LABEL,
  TASK_KEY_RE,
  type Folder,
  type Preset,
  type Project,
  type SidebarProjectSummary,
  type Task,
} from "../contract.js";
import { TaskBoardView } from "./board-view.js";
import { TaskDetailView } from "./detail-view.js";
import { TaskListView } from "./list-view.js";
import { ManageView, NewTaskModal } from "./manage-view.js";
import {
  ColorDot,
  parseTasksRoute,
  PriorityIcon,
  routeToSubPath,
  StatusIcon,
  TASKS_PANEL_PATH,
  TasksRealtimeProvider,
  useAsyncData,
  useTasksNav,
  useTasksRefresh,
  useTasksRpc,
  type TasksRoute,
  type ViewMode,
} from "./shared.js";

const VIEW_PREF_KEY = "room-tasks:view-preferences";

interface StoredViewPrefs {
  version: 1;
  lastUsed: ViewMode;
  projects: Record<string, ViewMode>;
}

function readViewPrefs(): StoredViewPrefs {
  try {
    const raw = window.localStorage.getItem(VIEW_PREF_KEY);
    if (!raw) return { version: 1, lastUsed: "list", projects: {} };
    const parsed = JSON.parse(raw) as { lastUsed?: unknown; projects?: Record<string, unknown> };
    const lastUsed: ViewMode = parsed?.lastUsed === "board" ? "board" : "list";
    const projects: Record<string, ViewMode> = {};
    if (parsed?.projects && typeof parsed.projects === "object") {
      for (const [k, v] of Object.entries(parsed.projects)) {
        if (v === "board" || v === "list") projects[k] = v;
      }
    }
    return { version: 1, lastUsed, projects };
  } catch {
    return { version: 1, lastUsed: "list", projects: {} };
  }
}

function loadViewPref(projectId: string): ViewMode {
  const prefs = readViewPrefs();
  return prefs.projects[projectId] ?? prefs.lastUsed;
}

function saveViewPref(projectId: string, view: ViewMode): void {
  try {
    const prefs = readViewPrefs();
    prefs.lastUsed = view;
    prefs.projects[projectId] = view;
    window.localStorage.setItem(VIEW_PREF_KEY, JSON.stringify(prefs));
  } catch {}
}

function SidebarNavList({
  route,
  folders,
  projects,
  summaries,
}: {
  route: TasksRoute;
  folders: readonly Folder[];
  projects: readonly Project[];
  summaries: readonly SidebarProjectSummary[];
}) {
  const nav = useTasksNav();
  const summaryMap = useMemo(() => new Map(summaries.map((s) => [s.projectId, s])), [summaries]);
  const topProjects = useMemo(() => projects.filter((p) => !p.folderId), [projects]);

  const itemCls = (active: boolean) =>
    `flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors ${
      active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground"
    }`;

  return (
    <nav className="flex h-full flex-col gap-3 overflow-y-auto p-2.5 text-xs">
      <div className="space-y-0.5">
        <button type="button" className={itemCls(route.kind === "all")} onClick={() => nav.go({ kind: "all" })}>
          <span className="flex items-center gap-2">
            <Icon name="ListTodo" className="size-3.5" />
            All tasks
          </span>
        </button>
        <button type="button" className={itemCls(route.kind === "active")} onClick={() => nav.go({ kind: "active" })}>
          <span className="flex items-center gap-2">
            <Icon name="Sparkles" className="size-3.5" />
            Active agents
          </span>
        </button>
        <button type="button" className={itemCls(route.kind === "manage")} onClick={() => nav.go({ kind: "manage" })}>
          <span className="flex items-center gap-2">
            <Icon name="Settings" className="size-3.5" />
            Manage
          </span>
        </button>
      </div>

      <div className="space-y-1">
        <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Projects</div>
        {topProjects.map((proj) => {
          const sum = summaryMap.get(proj.id);
          const active = route.kind === "project" && route.projectId === proj.id;
          return (
            <button
              key={proj.id}
              type="button"
              className={itemCls(active)}
              onClick={() => nav.go({ kind: "project", projectId: proj.id, view: loadViewPref(proj.id) })}
            >
              <span className="flex min-w-0 items-center gap-2">
                <ColorDot color={proj.color} />
                <span className="truncate">{proj.name}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                {sum && sum.activeAgentCount > 0 ? (
                  <span className="inline-block size-1.5 rounded-full bg-amber-500" title={`${sum.activeAgentCount} active`} />
                ) : null}
                <span>{sum?.taskCount ?? 0}</span>
              </span>
            </button>
          );
        })}

        {folders.map((folder) => {
          const children = projects.filter((p) => p.folderId === folder.id);
          return (
            <div key={folder.id} className="space-y-0.5 pt-1">
              <div className="flex items-center gap-1.5 px-2 text-[11px] font-medium text-muted-foreground">
                <Icon name="Folder" className="size-3" />
                <span className="truncate">{folder.name}</span>
              </div>
              <div className="pl-2 space-y-0.5">
                {children.map((proj) => {
                  const sum = summaryMap.get(proj.id);
                  const active = route.kind === "project" && route.projectId === proj.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      className={itemCls(active)}
                      onClick={() => nav.go({ kind: "project", projectId: proj.id, view: loadViewPref(proj.id) })}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        <ColorDot color={proj.color} />
                        <span className="truncate">{proj.name}</span>
                      </span>
                      <span className="text-[10px] text-muted-foreground">{sum?.taskCount ?? 0}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </nav>
  );
}

function TasksWorkspaceInner({ subPath }: PluginNavPanelProps) {
  const rpc = useTasksRpc();
  const nav = useTasksNav();
  const refresh = useTasksRefresh();
  const route = parseTasksRoute(subPath);
  const [newTaskProject, setNewTaskProject] = useState<string | null | undefined>(undefined);

  const foldersQuery = useAsyncData(
    async () => (await rpc.call("listFolders", null)).folders,
    [rpc, refresh.projects],
  );
  const projectsQuery = useAsyncData(
    async () => (await rpc.call("listProjects", {})).projects,
    [rpc, refresh.projects],
  );
  const summariesQuery = useAsyncData(
    async () => (await rpc.call("sidebarSummary", null)).projects,
    [rpc, refresh.tasks, refresh.projects, refresh.threads],
  );
  const presetsQuery = useAsyncData(
    async () => (await rpc.call("listPresets", null)).presets,
    [rpc, refresh.projects],
  );

  const folders = foldersQuery.data ?? ([] as Folder[]);
  const projects = projectsQuery.data ?? ([] as Project[]);
  const summaries = summariesQuery.data ?? ([] as SidebarProjectSummary[]);
  const presets = presetsQuery.data ?? ([] as Preset[]);

  const activeProject = route.kind === "project" ? projects.find((p) => p.id === route.projectId) ?? null : null;
  const projectView: ViewMode =
    route.kind === "project" ? (route.view ?? loadViewPref(route.projectId)) : "list";

  const switchView = (mode: ViewMode) => {
    if (route.kind !== "project") return;
    saveViewPref(route.projectId, mode);
    nav.go({ kind: "project", projectId: route.projectId, view: mode }, { replace: true });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-4 text-xs">
        <div className="flex min-w-0 items-center gap-2 font-medium">
          {route.kind === "all" ? (
            <span>All Tasks</span>
          ) : route.kind === "active" ? (
            <span>Active Agents</span>
          ) : route.kind === "manage" ? (
            <span>Manage Workspace</span>
          ) : route.kind === "task" ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => nav.go({ kind: "all" })}>
                <Icon name="ArrowLeft" className="mr-1 size-3.5" />
                Tasks
              </Button>
              <span className="font-mono text-muted-foreground">{route.taskKey}</span>
            </>
          ) : (
            <span className="flex items-center gap-2 truncate">
              {activeProject ? <ColorDot color={activeProject.color} /> : null}
              <span>{activeProject?.name ?? "Project"}</span>
              {activeProject ? <span className="font-mono text-muted-foreground">{activeProject.prefix}</span> : null}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {route.kind === "project" ? (
            <div className="flex rounded-md border border-border p-0.5">
              <button
                type="button"
                onClick={() => switchView("list")}
                className={`rounded px-2 py-0.5 text-xs ${projectView === "list" ? "bg-muted font-medium text-foreground" : "text-muted-foreground"}`}
              >
                List
              </button>
              <button
                type="button"
                onClick={() => switchView("board")}
                className={`rounded px-2 py-0.5 text-xs ${projectView === "board" ? "bg-muted font-medium text-foreground" : "text-muted-foreground"}`}
              >
                Board
              </button>
            </div>
          ) : null}
          {projects.length > 0 && route.kind !== "manage" ? (
            <Button size="sm" variant="outline" onClick={() => setNewTaskProject(activeProject?.id ?? null)}>
              <Icon name="Plus" className="mr-1 size-3.5" />
              New task
            </Button>
          ) : null}
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        <div className="hidden w-56 shrink-0 border-r border-border md:block">
          <SidebarNavList route={route} folders={folders} projects={projects} summaries={summaries} />
        </div>
        <main className="min-w-0 flex-1 overflow-hidden">
          {route.kind === "all" ? (
            <TaskListView projects={projects} onNewTask={(pid) => setNewTaskProject(pid ?? null)} />
          ) : route.kind === "active" ? (
            <TaskListView activeOnly projects={projects} onNewTask={(pid) => setNewTaskProject(pid ?? null)} />
          ) : route.kind === "manage" ? (
            <ManageView folders={folders} projects={projects} presets={presets} />
          ) : route.kind === "task" ? (
            <TaskDetailView taskKey={route.taskKey} />
          ) : projectView === "board" ? (
            <TaskBoardView projectId={route.projectId} />
          ) : (
            <TaskListView
              projectId={route.projectId}
              projects={projects}
              onNewTask={(pid) => setNewTaskProject(pid ?? route.projectId)}
            />
          )}
        </main>
      </div>

      {newTaskProject !== undefined ? (
        <NewTaskModal
          projects={projects}
          defaultProjectId={newTaskProject ?? undefined}
          onClose={() => setNewTaskProject(undefined)}
        />
      ) : null}
    </div>
  );
}

export function TasksAppShell(props: PluginNavPanelProps) {
  return (
    <TasksRealtimeProvider>
      <TasksWorkspaceInner {...props} />
    </TasksRealtimeProvider>
  );
}

function TasksNavigationInner({ subPath }: PluginNavPanelProps) {
  const rpc = useTasksRpc();
  const refresh = useTasksRefresh();
  const route = parseTasksRoute(subPath);
  const folders = useAsyncData(async () => (await rpc.call("listFolders", null)).folders, [rpc, refresh.projects]);
  const projects = useAsyncData(async () => (await rpc.call("listProjects", {})).projects, [rpc, refresh.projects]);
  const summaries = useAsyncData(
    async () => (await rpc.call("sidebarSummary", null)).projects,
    [rpc, refresh.tasks, refresh.projects, refresh.threads],
  );
  return (
    <SidebarNavList
      route={route}
      folders={folders.data ?? []}
      projects={projects.data ?? []}
      summaries={summaries.data ?? []}
    />
  );
}

export function TasksNavigationPanel(props: PluginNavPanelProps) {
  return (
    <TasksRealtimeProvider>
      <TasksNavigationInner {...props} />
    </TasksRealtimeProvider>
  );
}

export function TasksSidebarAccessory() {
  const rpc = useTasksRpc();
  const [count, setCount] = useState<number | null>(null);

  const load = useCallback(() => {
    void rpc
      .call("sidebarOpenTaskCount", null)
      .then((res) => setCount(res.openTaskCount))
      .catch(() => {});
  }, [rpc]);

  useEffect(() => {
    load();
  }, [load]);

  useRealtime("tasks:changed", load);
  useRealtime("projects:changed", load);

  if (!count) return null;
  return <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{count}</span>;
}

type EmbedState = { kind: "loading" } | { kind: "found"; task: Task } | { kind: "missing" } | { kind: "error" };

export function TaskDirectiveCard({ attributes }: PluginMessageDirectiveProps) {
  const rpc = useTasksRpc();
  const nav = useRoomNavigate();
  const rawKey = attributes.key?.trim() ?? "";
  const fallbackTitle = attributes.title?.trim() || null;
  const valid = TASK_KEY_RE.test(rawKey);
  const [state, setState] = useState<EmbedState>({ kind: "loading" });
  const seq = useRef(0);

  const load = useCallback(() => {
    if (!valid) return;
    const id = ++seq.current;
    rpc.call("getTaskByKey", { taskKey: rawKey }).then(
      ({ task }) => {
        if (id !== seq.current) return;
        setState(task ? { kind: "found", task } : { kind: "missing" });
      },
      () => {
        if (id !== seq.current) return;
        setState({ kind: "error" });
      },
    );
  }, [rpc, rawKey, valid]);

  useEffect(() => {
    setState({ kind: "loading" });
    load();
  }, [load]);

  useRealtime("tasks:changed", load);
  useRealtime("projects:changed", load);

  if (!valid) {
    return (
      <div className="my-2 flex h-11 items-center gap-2 rounded-lg border border-dashed border-border bg-muted/30 px-3 text-xs text-muted-foreground">
        <Icon name="AlertCircle" className="size-3.5 shrink-0" />
        <span>Invalid task key</span>
      </div>
    );
  }

  if (state.kind === "loading") {
    return (
      <div className="my-2 flex h-11 items-center gap-2 rounded-lg border border-border bg-card px-3">
        <Skeleton className="h-3.5 w-16" />
        <Skeleton className="h-3.5 flex-1" />
      </div>
    );
  }

  if (state.kind === "missing") {
    return (
      <div className="my-2 flex h-11 items-center gap-2 rounded-lg border border-dashed border-border bg-muted/30 px-3 text-xs text-muted-foreground">
        <span className="font-mono">{rawKey}</span>
        <span className="truncate">{fallbackTitle ? `${fallbackTitle} (not found)` : "Task not found"}</span>
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="my-2 flex h-11 items-center justify-between gap-2 rounded-lg border border-dashed border-border bg-muted/30 px-3 text-xs text-muted-foreground">
        <span className="truncate">Could not load {rawKey}</span>
        <Button size="sm" variant="ghost" onClick={load}>
          Retry
        </Button>
      </div>
    );
  }

  const { task } = state;
  const openSide = () => {
    const ok = nav.openThreadPanel({ actionId: "task", title: task.key, params: { taskKey: task.key } });
    if (!ok) nav.toPluginPanel(TASKS_PANEL_PATH, { subPath: routeToSubPath({ kind: "task", taskKey: task.key }) });
  };

  return (
    <div className="my-2 flex h-11 items-center gap-1 rounded-lg border border-border bg-card px-2 shadow-xs hover:bg-muted/30 transition-colors">
      <button
        type="button"
        onClick={openSide}
        aria-label={`${task.key} — ${task.title}, ${STATUS_LABEL[task.status].toLowerCase()}${
          task.priority !== "none" ? `, ${PRIORITY_LABEL[task.priority].toLowerCase()} priority` : ""
        } — open in side panel`}
        className="flex min-w-0 flex-1 items-center gap-2 rounded px-1 py-1 text-left"
      >
        <StatusIcon status={task.status} />
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{task.key}</span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium">{task.title}</span>
        {task.priority !== "none" ? <PriorityIcon priority={task.priority} /> : null}
      </button>
      <Button
        size="icon"
        variant="ghost"
        aria-label={`Open ${task.key} in Tasks`}
        onClick={() => nav.toPluginPanel(TASKS_PANEL_PATH, { subPath: routeToSubPath({ kind: "task", taskKey: task.key }) })}
        className="size-8 shrink-0"
      >
        <Icon name="ArrowUpRight" className="size-4" />
      </Button>
    </div>
  );
}

export function TaskEmbedPanel({ params }: PluginThreadPanelProps) {
  const nav = useRoomNavigate();
  const key =
    params && typeof params === "object" && !Array.isArray(params) && typeof params.taskKey === "string"
      ? params.taskKey.trim()
      : "";
  if (!key || !TASK_KEY_RE.test(key)) {
    return <div className="p-4 text-xs text-muted-foreground">Open a task card from a message to inspect it here.</div>;
  }
  return (
    <TasksRealtimeProvider>
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3">
          <span className="font-mono text-xs text-muted-foreground">{key}</span>
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Open ${key} in Tasks`}
            onClick={() => nav.toPluginPanel(TASKS_PANEL_PATH, { subPath: routeToSubPath({ kind: "task", taskKey: key }) })}
            className="size-8"
          >
            <Icon name="ArrowUpRight" className="size-4" />
          </Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TaskDetailView taskKey={key} compact />
        </div>
      </div>
    </TasksRealtimeProvider>
  );
}
