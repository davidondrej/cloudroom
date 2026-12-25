import { useMemo, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  STATUS_LABEL,
  TASK_STATUSES,
  type Label,
  type Task,
  type TaskMetadata,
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

const SUBTASK_CARD_STATUSES = new Set<TaskStatus>(["in_progress", "in_review", "done"]);

export function TaskBoardView({ projectId }: { projectId: string }) {
  const rpc = useTasksRpc();
  const nav = useTasksNav();
  const refresh = useTasksRefresh();

  const [dragTaskId, setDragTaskId] = useState<string | null>(null);
  const [dropColumn, setDropColumn] = useState<TaskStatus | null>(null);
  const [quickAddStatus, setQuickAddStatus] = useState<TaskStatus | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [savingQuick, setSavingQuick] = useState(false);

  const tasksQuery = useAsyncData(async () => {
    const all: Task[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await rpc.call("listTasks", {
        projectId,
        sort: "manual",
        limit: 500,
        ...(cursor ? { cursor } : {}),
      });
      all.push(...res.tasks);
      if (!res.nextCursor) break;
      cursor = res.nextCursor;
    }
    return all;
  }, [rpc, projectId, refresh.tasks, refresh.projects]);
  const labelsQuery = useAsyncData(
    async () => (await rpc.call("listLabels", { projectId })).labels,
    [rpc, projectId, refresh.projects],
  );

  const allTasks = tasksQuery.data ?? [];
  const tasks = useMemo(
    // Subtasks get a card only while live or just finished, so queued ones don't flood Backlog/Todo.
    () => allTasks.filter((t) => t.parentTaskId === null || SUBTASK_CARD_STATUSES.has(t.status)),
    [allTasks],
  );
  const titlesById = useMemo(
    () => new Map((tasksQuery.data ?? []).map((t) => [t.id, t.title])),
    [tasksQuery.data],
  );
  const subtaskProgress = useMemo(() => {
    const map = new Map<string, { done: number; total: number }>();
    for (const t of allTasks) {
      if (!t.parentTaskId) continue;
      const cur = map.get(t.parentTaskId) ?? { done: 0, total: 0 };
      cur.total += 1;
      if (t.status === "done") cur.done += 1;
      map.set(t.parentTaskId, cur);
    }
    return map;
  }, [allTasks]);

  const metaQuery = useAsyncData(
    async () => {
      if (!tasks.length) return new Map<string, TaskMetadata>();
      const out = new Map<string, TaskMetadata>();
      for (let i = 0; i < tasks.length; i += 500) {
        const res = await rpc.call("getTaskMetadata", { taskIds: tasks.slice(i, i + 500).map((t) => t.id) });
        for (const m of res.metadata) out.set(m.taskId, m);
      }
      return out;
    },
    [rpc, tasks.map((t) => t.id).join(","), refresh.threads, refresh.tasks],
  );

  const labelMap = useMemo(() => new Map((labelsQuery.data ?? []).map((l: Label) => [l.id, l])), [labelsQuery.data]);
  const grouped = useMemo(() => {
    const map = new Map<TaskStatus, Task[]>();
    for (const s of TASK_STATUSES) map.set(s, []);
    for (const t of tasks) map.get(t.status)?.push(t);
    return map;
  }, [tasks]);

  const handleDrop = async (targetStatus: TaskStatus, beforeTaskId?: string) => {
    const id = dragTaskId;
    setDragTaskId(null);
    setDropColumn(null);
    if (!id || id === beforeTaskId) return;
    await rpc.call("boardMove", { taskId: id, status: targetStatus, ...(beforeTaskId ? { beforeTaskId } : {}) });
    refresh.bump("tasks");
  };

  const submitQuickAdd = async (status: TaskStatus) => {
    if (!quickTitle.trim() || savingQuick) return;
    setSavingQuick(true);
    try {
      await rpc.call("createTask", { projectId, title: quickTitle.trim(), status });
      setQuickTitle("");
      setQuickAddStatus(null);
      refresh.bump("tasks");
    } finally {
      setSavingQuick(false);
    }
  };

  if (tasksQuery.error) return <div className="p-4 text-xs text-destructive">{tasksQuery.error}</div>;

  return (
    <div className="flex h-full min-h-0 gap-3 overflow-x-auto p-4">
      {TASK_STATUSES.map((status) => {
        const col = grouped.get(status) ?? [];
        const isTarget = dropColumn === status;
        return (
          <div
            key={status}
            onDragOver={(e) => {
              e.preventDefault();
              setDropColumn(status);
            }}
            onDragLeave={() => setDropColumn((prev) => (prev === status ? null : prev))}
            onDrop={(e) => {
              e.preventDefault();
              void handleDrop(status);
            }}
            className={`flex w-72 shrink-0 flex-col rounded-lg border ${
              isTarget ? "border-foreground/40 bg-foreground/5" : "border-border bg-muted/20"
            }`}
          >
            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs">
              <div className="flex items-center gap-1.5 font-medium">
                <StatusIcon status={status} />
                <span>{STATUS_LABEL[status]}</span>
                <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">{col.length}</span>
              </div>
              <button
                type="button"
                aria-label={`Add task to ${STATUS_LABEL[status]}`}
                onClick={() => {
                  setQuickAddStatus(status);
                  setQuickTitle("");
                }}
                className="rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <Icon name="Plus" className="size-3.5" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
              {quickAddStatus === status ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void submitQuickAdd(status);
                  }}
                  className="rounded-md border border-border bg-card p-2 space-y-1.5"
                >
                  <input
                    autoFocus
                    value={quickTitle}
                    onChange={(e) => setQuickTitle(e.target.value)}
                    placeholder="Task title…"
                    className="w-full rounded border border-border bg-background px-2 py-1 text-xs"
                  />
                  <div className="flex justify-end gap-1">
                    <Button type="button" size="sm" variant="ghost" onClick={() => setQuickAddStatus(null)}>
                      Cancel
                    </Button>
                    <Button type="submit" size="sm" disabled={savingQuick || !quickTitle.trim()}>
                      Add
                    </Button>
                  </div>
                </form>
              ) : null}

              {col.map((task) => {
                const meta = metaQuery.data?.get(task.id);
                return (
                  <div
                    key={task.id}
                    draggable
                    onDragStart={() => setDragTaskId(task.id)}
                    onDragEnd={() => {
                      setDragTaskId(null);
                      setDropColumn(null);
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      void handleDrop(status, task.id);
                    }}
                    onClick={() => nav.go({ kind: "task", taskKey: task.key })}
                    className="cursor-pointer rounded-md border border-border bg-card p-2.5 text-xs shadow-xs hover:border-foreground/30 transition-colors"
                  >
                    <div className="mb-1 flex items-center justify-between gap-1.5">
                      <span className="font-mono text-[11px] text-muted-foreground">{task.key}</span>
                      <div className="flex items-center gap-1">
                        {meta?.activeThreads.length ? <LiveThreadDot status={meta.activeThreads[0]!.liveStatus} /> : null}
                        <PriorityIcon priority={task.priority} />
                      </div>
                    </div>
                    {task.parentTaskId ? (
                      <div className="mb-1 flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
                        <Icon name="CornerDownRight" className="size-3 shrink-0" />
                        <span className="truncate">{titlesById.get(task.parentTaskId)}</span>
                      </div>
                    ) : null}
                    <p className="font-medium text-foreground line-clamp-2">{task.title}</p>
                    {(() => {
                      const sub = subtaskProgress.get(task.id);
                      if (!sub && task.labelIds.length === 0 && !task.dueDate) return null;
                      return (
                        <div className="mt-2 flex flex-wrap items-center gap-1">
                          {sub ? (
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                              {sub.done}/{sub.total}
                            </span>
                          ) : null}
                          {task.labelIds.map((lid) => {
                            const label = labelMap.get(lid);
                            if (!label) return null;
                            return (
                              <span
                                key={lid}
                                className="inline-flex items-center gap-1 rounded-full border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground"
                              >
                                <ColorDot color={label.color} className="size-1.5" />
                                {label.name}
                              </span>
                            );
                          })}
                          {task.dueDate ? (
                            <span className="ml-auto font-mono text-[10px] text-muted-foreground">{task.dueDate}</span>
                          ) : null}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
