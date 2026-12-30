import { useEffect, useRef, useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  attachmentUrl,
  LIVE_STATUS_LABEL,
  PRIORITY_LABEL,
  STATUS_LABEL,
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Attachment,
  type DisplayComment,
  type Label,
  type Preset,
  type Task,
  type TaskPriority,
  type TaskPullRequest,
  type TaskStatus,
  type TaskThread,
} from "../contract.js";
import { TasksMarkdownEditor } from "./editor.js";
import {
  ColorDot,
  ConfirmBar,
  formatRelativeTime,
  LiveThreadDot,
  PriorityIcon,
  StatusIcon,
  useAsyncData,
  useTasksNav,
  useTasksRefresh,
  useTasksRpc,
} from "./shared.js";

let cachedPluginToken: Promise<string> | null = null;

function fetchPluginToken(forceRefresh = false): Promise<string> {
  if (forceRefresh) cachedPluginToken = null;
  cachedPluginToken ??= (async () => {
    const res = await fetch("/api/v1/plugins/tasks/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
    if (!res.ok || typeof body?.token !== "string" || !body.token) {
      cachedPluginToken = null;
      throw new Error("Could not obtain plugin upload token");
    }
    return body.token;
  })();
  return cachedPluginToken;
}

export function resetUploadTokenCache(): void {
  cachedPluginToken = null;
}

async function uploadTaskFile(taskId: string, file: File): Promise<{ attachmentId: string; url: string } | null> {
  const qs = new URLSearchParams({
    taskId,
    fileName: file.name,
    mime: file.type || "application/octet-stream",
  });
  const url = `/api/v1/plugins/tasks/http/attachments/upload?${qs.toString()}`;
  const send = async (refresh: boolean) => {
    const token = await fetchPluginToken(refresh);
    return fetch(url, {
      method: "POST",
      headers: { "x-room-plugin-token": token },
      body: file,
    });
  };
  try {
    let res = await send(false);
    if (res.status === 401) res = await send(true);
    if (!res.ok) return null;
    return (await res.json()) as { attachmentId: string; url: string };
  } catch {
    return null;
  }
}

export function TaskDetailView({ taskKey, compact = false }: { taskKey: string; compact?: boolean }) {
  const rpc = useTasksRpc();
  const nav = useTasksNav();
  const refresh = useTasksRefresh();

  const [titleDraft, setTitleDraft] = useState("");
  const [descDraft, setDescDraft] = useState("");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const [commentBody, setCommentBody] = useState("");
  const [commentNotify, setCommentNotify] = useState(true);
  const [postingComment, setPostingComment] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState("");
  const [extraInstructions, setExtraInstructions] = useState("");
  const [delegating, setDelegating] = useState(false);
  const [threadQuery, setThreadQuery] = useState("");
  const [threadResults, setThreadResults] = useState<Array<{ id: string; title: string; status: string }>>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingDesc = useRef<{ taskId: string; description: string } | null>(null);
  const mountedRef = useRef(true);

  const flushDescriptionSave = (target: { taskId: string; description: string } | null) => {
    if (saveTimer.current) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    if (!target) return;
    pendingDesc.current = null;
    void rpc.call("updateTask", { taskId: target.taskId, description: target.description }).then(
      (res) => {
        if (!mountedRef.current) return;
        if (!res.ok) {
          setBannerError(res.error.message);
          setSaveState("idle");
        } else {
          setSaveState("saved");
          refresh.bump("tasks");
        }
      },
      (err) => {
        if (!mountedRef.current) return;
        setBannerError(err instanceof Error ? err.message : String(err));
        setSaveState("idle");
      },
    );
  };

  const taskQuery = useAsyncData(
    async () => (await rpc.call("getTaskByKey", { taskKey })).task,
    [rpc, taskKey, refresh.tasks, refresh.projects],
  );
  const task = taskQuery.data ?? null;

  useEffect(() => {
    if (!task) return;
    setTitleDraft(task.title);
    setDescDraft(task.description);
  }, [task?.id, task?.title, task?.description]);

  const subtasksQuery = useAsyncData(
    async () => (task ? (await rpc.call("listTasks", { parentTaskId: task.id, limit: 200 })).tasks : ([] as Task[])),
    [rpc, task?.id, refresh.tasks],
  );
  const labelsQuery = useAsyncData(
    async () => (task ? (await rpc.call("listLabels", { projectId: task.projectId })).labels : ([] as Label[])),
    [rpc, task?.projectId, refresh.projects],
  );
  const commentsQuery = useAsyncData(
    async () => (task ? (await rpc.call("listComments", { taskId: task.id })).comments : ([] as DisplayComment[])),
    [rpc, task?.id, refresh.comments],
  );
  const attachmentsQuery = useAsyncData(
    async () => (task ? (await rpc.call("listAttachments", { taskId: task.id })).attachments : ([] as Attachment[])),
    [rpc, task?.id, refresh.tasks],
  );
  const threadsQuery = useAsyncData(
    async () => (task ? (await rpc.call("listTaskThreads", { taskId: task.id })).taskThreads : ([] as TaskThread[])),
    [rpc, task?.id, refresh.threads],
  );
  const prsQuery = useAsyncData(
    async () => (task ? (await rpc.call("listTaskPullRequests", { taskId: task.id })).pullRequests : ([] as TaskPullRequest[])),
    [rpc, task?.id, refresh.threads],
  );
  const presetsQuery = useAsyncData(
    async () => (await rpc.call("listPresets", null)).presets,
    [rpc, refresh.projects],
  );

  useEffect(() => {
    if (!selectedPresetId && presetsQuery.data?.length) {
      setSelectedPresetId(presetsQuery.data[0]!.id);
    }
  }, [presetsQuery.data, selectedPresetId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pendingDesc.current) flushDescriptionSave(pendingDesc.current);
      else if (saveTimer.current) clearTimeout(saveTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    // Flush any pending edit for a previously viewed task before switching
    if (pendingDesc.current && task && pendingDesc.current.taskId !== task.id) {
      flushDescriptionSave(pendingDesc.current);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [task?.id]);

  if (taskQuery.loading && !task) return <div className="p-4 text-xs text-muted-foreground">Loading {taskKey}…</div>;
  if (taskQuery.error) return <div className="p-4 text-xs text-destructive">{taskQuery.error}</div>;
  if (!task) return <div className="p-4 text-xs text-muted-foreground">Task {taskKey} was not found.</div>;

  const updateField = async (patch: Record<string, unknown>) => {
    setBannerError(null);
    const res = await rpc.call("updateTask", { taskId: task.id, ...patch } as never);
    if (!res.ok) setBannerError(res.error.message);
    else refresh.bump("tasks");
  };

  const commitTitle = async () => {
    const trimmed = titleDraft.trim();
    if (!trimmed || trimmed === task.title) {
      setTitleDraft(task.title);
      return;
    }
    await updateField({ title: trimmed });
  };

  const handleDescriptionChange = (md: string) => {
    setDescDraft(md);
    setSaveState("saving");
    pendingDesc.current = { taskId: task.id, description: md };
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      flushDescriptionSave(pendingDesc.current);
    }, 600);
  };

  const handleFileUpload = async (file: File): Promise<string | null> => {
    const res = await uploadTaskFile(task.id, file);
    if (!res) {
      setBannerError(`Failed to upload ${file.name}`);
      return null;
    }
    refresh.bump("tasks");
    return res.url;
  };

  const toggleLabel = async (labelId: string) => {
    const has = task.labelIds.includes(labelId);
    const next = has ? task.labelIds.filter((id) => id !== labelId) : [...task.labelIds, labelId];
    await updateField({ labelIds: next });
  };

  const createSubtask = async () => {
    if (!newSubtaskTitle.trim()) return;
    setBannerError(null);
    const res = await rpc.call("createTask", {
      projectId: task.projectId,
      parentTaskId: task.id,
      title: newSubtaskTitle.trim(),
      status: "todo",
    });
    if (!res.ok) setBannerError(res.error.message);
    else {
      setNewSubtaskTitle("");
      refresh.bump("tasks");
    }
  };

  const submitComment = async () => {
    if (!commentBody.trim() || postingComment) return;
    setPostingComment(true);
    setBannerError(null);
    try {
      await rpc.call("createComment", { taskId: task.id, body: commentBody.trim(), notify: commentNotify });
      setCommentBody("");
      refresh.bump("comments");
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setPostingComment(false);
    }
  };

  const runDelegate = async () => {
    if (!selectedPresetId || delegating) return;
    setDelegating(true);
    setBannerError(null);
    try {
      const { threadId } = await rpc.call("delegate", {
        taskId: task.id,
        presetId: selectedPresetId,
        ...(extraInstructions.trim() ? { extraInstructions: extraInstructions.trim() } : {}),
      });
      setExtraInstructions("");
      refresh.bump();
      nav.openThread(threadId);
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setDelegating(false);
    }
  };

  const runThreadSearch = async (q: string) => {
    setThreadQuery(q);
    try {
      const { threads } = await rpc.call("searchThreads", { query: q, limit: 8 });
      setThreadResults(threads);
    } catch {
      setThreadResults([]);
    }
  };

  const attachThread = async (threadId: string) => {
    await rpc.call("taskThreadsAttach", { taskId: task.id, threadId });
    setThreadQuery("");
    setThreadResults([]);
    refresh.bump("threads");
  };

  const detachThread = async (threadId: string) => {
    await rpc.call("taskThreadsDetach", { taskId: task.id, threadId });
    refresh.bump("threads");
  };

  const deleteAttachment = async (attId: string) => {
    const res = await rpc.call("deleteAttachment", { attachmentId: attId, removeDescriptionReferences: true });
    if (!res.ok) setBannerError(res.error.message);
    else refresh.bump("tasks");
  };

  const deleteTask = async () => {
    await rpc.call("deleteTask", { taskId: task.id });
    refresh.bump("tasks");
    nav.go({ kind: "project", projectId: task.projectId, view: null }, { replace: true });
  };

  return (
    <div className={`grid h-full min-h-0 ${compact ? "grid-cols-1" : "grid-cols-1 lg:grid-cols-[1fr_290px]"} overflow-y-auto`}>
      <div className="min-w-0 space-y-5 p-4">
        {bannerError ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {bannerError}
          </div>
        ) : null}

        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="font-mono">{task.key}</span>
              {saveState === "saving" ? <span>Saving…</span> : saveState === "saved" ? <span>Saved</span> : null}
            </div>
            <input
              aria-label="Task title"
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void commitTitle()}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
              className="w-full bg-transparent text-lg font-semibold text-foreground focus:outline-none"
            />
          </div>
          {!compact ? (
            <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(true)} aria-label="Delete task">
              <Icon name="Trash2" className="size-3.5 text-muted-foreground" />
            </Button>
          ) : null}
        </div>

        {confirmDelete ? (
          <ConfirmBar
            message={`Delete ${task.key}? This removes all comments and attachments.`}
            confirmLabel="Delete task"
            onConfirm={() => void deleteTask()}
            onCancel={() => setConfirmDelete(false)}
          />
        ) : null}

        <div>
          <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">Description</h3>
          <TasksMarkdownEditor value={descDraft} onChange={handleDescriptionChange} onUploadFile={handleFileUpload} />
        </div>

        {task.parentTaskId === null ? (
          <section className="space-y-2">
            <h3 className="text-xs font-medium text-muted-foreground">
              Sub-tasks ({subtasksQuery.data?.length ?? 0})
            </h3>
            <div className="space-y-1">
              {(subtasksQuery.data ?? []).map((sub) => (
                <div
                  key={sub.id}
                  className="flex items-center gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                >
                  <StatusIcon status={sub.status} />
                  <span className="font-mono text-muted-foreground">{sub.key}</span>
                  <button
                    type="button"
                    onClick={() => nav.go({ kind: "task", taskKey: sub.key })}
                    className="min-w-0 flex-1 truncate text-left font-medium hover:underline"
                  >
                    {sub.title}
                  </button>
                  <PriorityIcon priority={sub.priority} />
                </div>
              ))}
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void createSubtask();
              }}
              className="flex gap-1.5"
            >
              <input
                value={newSubtaskTitle}
                onChange={(e) => setNewSubtaskTitle(e.target.value)}
                placeholder="Add a sub-task…"
                className="flex-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs"
              />
              <Button type="submit" size="sm" variant="outline" disabled={!newSubtaskTitle.trim()}>
                Add
              </Button>
            </form>
          </section>
        ) : null}

        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-muted-foreground">
              Attachments ({attachmentsQuery.data?.length ?? 0})
            </h3>
            <label className="cursor-pointer rounded-md border border-border px-2 py-1 text-xs hover:bg-muted">
              Upload file
              <input
                type="file"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleFileUpload(file);
                  e.target.value = "";
                }}
              />
            </label>
          </div>
          {(attachmentsQuery.data ?? []).length > 0 ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {(attachmentsQuery.data ?? []).map((att) => (
                <div key={att.id} className="flex items-center gap-2 rounded-md border border-border bg-card p-2 text-xs">
                  {att.isImage ? (
                    <img data-streamer-mode-hide="Picture" src={attachmentUrl(att.id)} alt={att.fileName} className="size-10 rounded object-cover" />
                  ) : (
                    <Icon name="File" className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <a
                    href={attachmentUrl(att.id)}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 flex-1 truncate font-medium hover:underline"
                  >
                    {att.fileName}
                  </a>
                  <button
                    type="button"
                    aria-label={`Delete ${att.fileName}`}
                    onClick={() => void deleteAttachment(att.id)}
                    className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                  >
                    <Icon name="X" className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </section>

        <section className="space-y-3">
          <h3 className="text-xs font-medium text-muted-foreground">
            Activity ({commentsQuery.data?.length ?? 0})
          </h3>
          <div className="space-y-2">
            {(commentsQuery.data ?? []).map((c) => (
              <div
                key={c.id}
                className={`rounded-md border px-3 py-2 text-xs ${
                  c.kind === "system" ? "border-border/50 bg-muted/20 text-muted-foreground" : "border-border bg-card"
                }`}
              >
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {c.authorName}
                    {c.provider ? ` · ${c.provider.name}` : ""}
                  </span>
                  <span>
                    {formatRelativeTime(c.createdAt)}
                    {c.notifiedCount > 0 ? " · notified agent" : ""}
                  </span>
                </div>
                <p className="whitespace-pre-wrap text-xs text-foreground">{c.body}</p>
              </div>
            ))}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitComment();
            }}
            className="space-y-2 rounded-lg border border-border bg-card p-2.5"
          >
            <textarea
              rows={2}
              value={commentBody}
              onChange={(e) => setCommentBody(e.target.value)}
              placeholder="Write a comment…"
              className="w-full resize-none bg-transparent text-xs focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={commentNotify}
                  onChange={(e) => setCommentNotify(e.target.checked)}
                />
                Notify latest agent thread
              </label>
              <Button type="submit" size="sm" disabled={postingComment || !commentBody.trim()}>
                {postingComment ? "Posting…" : "Comment"}
              </Button>
            </div>
          </form>
        </section>
      </div>

      <aside className="space-y-4 border-t border-border p-4 text-xs lg:border-t-0 lg:border-l">
        <div className="space-y-2.5">
          <label className="block space-y-1">
            <span className="text-muted-foreground">Status</span>
            <select
              value={task.status}
              onChange={(e) => void updateField({ status: e.target.value as TaskStatus })}
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
            >
              {TASK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Priority</span>
            <select
              value={task.priority}
              onChange={(e) => void updateField({ priority: e.target.value as TaskPriority })}
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
            >
              {TASK_PRIORITIES.map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_LABEL[p]}
                </option>
              ))}
            </select>
          </label>

          <label className="block space-y-1">
            <span className="text-muted-foreground">Due date</span>
            <input
              type="date"
              value={task.dueDate ?? ""}
              onChange={(e) => void updateField({ dueDate: e.target.value || null })}
              className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
            />
          </label>

          {(labelsQuery.data ?? []).length > 0 ? (
            <div className="space-y-1">
              <span className="text-muted-foreground">Labels</span>
              <div className="flex flex-wrap gap-1">
                {(labelsQuery.data ?? []).map((label) => {
                  const active = task.labelIds.includes(label.id);
                  return (
                    <button
                      key={label.id}
                      type="button"
                      onClick={() => void toggleLabel(label.id)}
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                        active ? "border-primary bg-primary/10 text-foreground" : "border-border text-muted-foreground"
                      }`}
                    >
                      <ColorDot color={label.color} className="size-1.5" />
                      {label.name}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <h4 className="font-medium text-foreground">Delegate to agent</h4>
          {(presetsQuery.data ?? []).length > 0 ? (
            <>
              <select
                aria-label="Execution preset"
                value={selectedPresetId}
                onChange={(e) => setSelectedPresetId(e.target.value)}
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
              >
                {(presetsQuery.data ?? []).map((p: Preset) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({p.providerId})
                  </option>
                ))}
              </select>
              <textarea
                rows={2}
                value={extraInstructions}
                onChange={(e) => setExtraInstructions(e.target.value)}
                placeholder="Optional extra instructions…"
                className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
              />
              <Button size="sm" className="w-full" disabled={delegating || !selectedPresetId} onClick={() => void runDelegate()}>
                {delegating ? "Dispatching…" : "Dispatch agent"}
              </Button>
            </>
          ) : (
            <p className="text-muted-foreground">Create an execution preset in Manage to dispatch tasks.</p>
          )}
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <h4 className="font-medium text-foreground">Attached threads ({threadsQuery.data?.length ?? 0})</h4>
          <div className="space-y-1.5">
            {(threadsQuery.data ?? []).map((t) => (
              <div key={t.id} className="flex items-center gap-1.5 rounded border border-border bg-card px-2 py-1">
                <LiveThreadDot status={t.liveStatus} />
                <button
                  type="button"
                  onClick={() => nav.openThread(t.threadId)}
                  className="min-w-0 flex-1 truncate text-left hover:underline"
                  title={`${t.title} (${LIVE_STATUS_LABEL[t.liveStatus]})`}
                >
                  {t.title}
                </button>
                <button
                  type="button"
                  aria-label={`Detach ${t.threadId}`}
                  onClick={() => void detachThread(t.threadId)}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Icon name="X" className="size-3" />
                </button>
              </div>
            ))}
          </div>
          <input
            value={threadQuery}
            onChange={(e) => void runThreadSearch(e.target.value)}
            placeholder="Search thread to attach…"
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-xs"
          />
          {threadResults.length > 0 ? (
            <div className="max-h-32 overflow-y-auto rounded border border-border bg-card divide-y divide-border">
              {threadResults.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => void attachThread(t.id)}
                  className="block w-full truncate px-2 py-1 text-left hover:bg-muted"
                >
                  {t.title}
                </button>
              ))}
            </div>
          ) : null}
        </div>

        {(prsQuery.data ?? []).length > 0 ? (
          <div className="space-y-1.5 border-t border-border pt-3">
            <h4 className="font-medium text-foreground">Pull requests</h4>
            {(prsQuery.data ?? []).map((pr) => (
              <button
                key={pr.url}
                type="button"
                onClick={() => nav.openUrl(pr.url)}
                className="flex w-full items-center justify-between gap-2 rounded border border-border bg-card px-2 py-1 text-left hover:bg-muted"
              >
                <span className="truncate">
                  #{pr.number} {pr.title}
                </span>
                <span className="shrink-0 text-[10px] uppercase text-muted-foreground">{pr.state}</span>
              </button>
            ))}
          </div>
        ) : null}
      </aside>
    </div>
  );
}
