import type { RoomPluginApi, PluginRpcHandlers } from "@cloudroom/plugin-sdk";
import { AttachmentInUseError, type AttachmentService } from "./attachments.js";
import {
  humanizeToken,
  tasksRpcContract,
  type Comment,
  type CommentProvider,
  type DisplayComment,
  type Task,
  type TaskPullRequest,
  type TasksDomainError,
} from "./contract.js";
import { notifyLatestAgent } from "./delegate.js";
import { escapeLike, stripBlobPath, type TasksDb } from "./store.js";

class DomainViolation extends Error {
  constructor(readonly detail: TasksDomainError) {
    super(detail.message);
  }
}

const violate = (code: TasksDomainError["code"], message: string): never => {
  throw new DomainViolation({ code, message });
};

function validateParent(store: TasksDb, projectId: string, parentTaskId: string | null, selfId?: string): void {
  if (!parentTaskId) return;
  if (parentTaskId === selfId) violate("task_parent_invalid", "A task cannot be its own parent");
  const parent = store.getTask(parentTaskId);
  if (!parent) throw new Error(`Task not found: ${parentTaskId}`);
  if (parent.projectId !== projectId) {
    violate("subtask_project_mismatch", "Sub-tasks must belong to the same project as their parent");
  }
  if (parent.parentTaskId !== null) {
    violate("subtask_depth_exceeded", "Tasks support at most one level of sub-tasks");
  }
  if (selfId && store.listSubtasks(selfId).length > 0) {
    violate("subtask_depth_exceeded", "A task with sub-tasks cannot itself become a sub-task");
  }
}

function validateLabels(store: TasksDb, projectId: string, labelIds: readonly string[]): void {
  for (const lid of labelIds) {
    const label = store.getLabel(lid);
    if (!label || label.projectId !== projectId) {
      violate("label_project_mismatch", `Label does not belong to project: ${lid}`);
    }
  }
}

function diffLabels(before: readonly string[], after: readonly string[]): boolean {
  if (before.length !== after.length) return true;
  const set = new Set(after);
  return before.some((id) => !set.has(id));
}

async function hydrateComments(api: RoomPluginApi, comments: readonly Comment[]): Promise<DisplayComment[]> {
  const threadIds = [...new Set(comments.filter((c) => c.kind === "agent" && c.threadId).map((c) => c.threadId!))];
  const threadMeta = new Map<string, { title: string | null; providerId: string }>();

  await Promise.all(
    threadIds.map(async (tid) => {
      try {
        const t = await api.sdk.threads.get({ threadId: tid });
        threadMeta.set(tid, { title: t.title ?? t.titleFallback ?? null, providerId: t.providerId });
      } catch {}
    }),
  );

  const providers = new Map<string, CommentProvider>();
  if (threadMeta.size > 0) {
    try {
      const listed = await api.sdk.providers.list();
      for (const p of listed) {
        providers.set(p.id, {
          id: p.id,
          name: p.displayName,
          logoUrl: p.logoUrl ?? null,
          icon: p.icon ? { glyph: p.icon.glyph } : null,
          strings: {
            iconTint: p.strings?.iconTint ? { light: p.strings.iconTint.light, dark: p.strings.iconTint.dark } : null,
          },
        });
      }
    } catch {}
  }

  return comments.map((c) => {
    const info = c.kind === "agent" && c.threadId ? threadMeta.get(c.threadId) : undefined;
    return {
      ...c,
      threadTitle: info?.title ?? null,
      provider: info
        ? (providers.get(info.providerId) ?? {
            id: info.providerId,
            name: info.providerId,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
          })
        : null,
    };
  });
}

async function resolvePullRequests(
  api: RoomPluginApi,
  store: TasksDb,
  taskId: string,
): Promise<{ pullRequests: TaskPullRequest[]; unavailableThreadIds: string[] }> {
  const taskThreads = store.listTaskThreads(taskId);
  const unavailable = new Set<string>();
  const byEnv = new Map<string, string[]>();

  await Promise.all(
    taskThreads.map(async (tt) => {
      try {
        const thread = await api.sdk.threads.get({ threadId: tt.threadId });
        if (!thread.environmentId) return;
        const list = byEnv.get(thread.environmentId) ?? [];
        list.push(tt.threadId);
        byEnv.set(thread.environmentId, list);
      } catch {
        unavailable.add(tt.threadId);
      }
    }),
  );

  const byUrl = new Map<string, TaskPullRequest>();
  const envEntries = [...byEnv.entries()];
  const concurrency = 4;
  let cursor = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, envEntries.length) }, async () => {
      while (cursor < envEntries.length) {
        const [envId, tids] = envEntries[cursor++]!;
        try {
          const res = await api.sdk.environments.pullRequest({ environmentId: envId });
          if (res.outcome === "unavailable") {
            tids.forEach((id) => unavailable.add(id));
            continue;
          }
          if (res.outcome !== "available") continue;
          const pr = res.pullRequest;
          const prev = byUrl.get(pr.url);
          if (!prev) {
            byUrl.set(pr.url, {
              url: pr.url,
              number: pr.number,
              title: pr.title,
              state: pr.state,
              updatedAt: pr.updatedAt,
              threadIds: [...tids],
            });
          } else {
            const mergedIds = [...new Set([...prev.threadIds, ...tids])];
            if (pr.updatedAt.localeCompare(prev.updatedAt) > 0) {
              byUrl.set(pr.url, { ...pr, threadIds: mergedIds });
            } else {
              prev.threadIds = mergedIds;
            }
          }
        } catch {
          tids.forEach((id) => unavailable.add(id));
        }
      }
    }),
  );

  const order = new Map(taskThreads.map((tt, idx) => [tt.threadId, idx]));
  const cmp = (a: string, b: string) => (order.get(a) ?? 1e9) - (order.get(b) ?? 1e9);

  return {
    pullRequests: [...byUrl.values()]
      .map((pr) => ({ ...pr, threadIds: [...pr.threadIds].sort(cmp) }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    unavailableThreadIds: [...unavailable].sort(cmp),
  };
}

export async function postComment(
  api: RoomPluginApi,
  store: TasksDb,
  input: {
    taskId: string;
    kind: Comment["kind"];
    authorName: string;
    presetName?: string | null;
    threadId?: string | null;
    body: string;
    notify: boolean;
  },
): Promise<Comment> {
  if (!store.getTask(input.taskId)) throw new Error(`Task not found: ${input.taskId}`);
  let comment = store.createComment({
    taskId: input.taskId,
    kind: input.kind,
    authorName: input.authorName,
    presetName: input.presetName ?? null,
    threadId: input.threadId ?? null,
    body: input.body,
    notifiedCount: 0,
  });
  if (input.notify) {
    const delivered = await notifyLatestAgent(api, store, {
      taskId: input.taskId,
      commentId: comment.id,
      authorName: comment.authorName,
      body: comment.body,
    });
    if (delivered > 0) comment = store.updateCommentNotified(comment.id, delivered);
  }
  api.realtime.publish("comments:changed", { taskId: input.taskId });
  return comment;
}

export function createTasksHandlers(
  api: RoomPluginApi,
  store: TasksDb,
  attachments: AttachmentService,
): PluginRpcHandlers<typeof tasksRpcContract> {
  const pubTasks = (taskId: string, projectId: string) => api.realtime.publish("tasks:changed", { taskId, projectId });
  const pubProjects = (projectId: string | null) => api.realtime.publish("projects:changed", { projectId });
  const pubComments = (taskId: string) => api.realtime.publish("comments:changed", { taskId });

  return {
    createFolder(input) {
      const folder = store.createFolder(input);
      pubProjects(null);
      return { folder };
    },
    renameFolder(input) {
      const folder = store.updateFolder(input.folderId, { name: input.name });
      pubProjects(null);
      return { folder };
    },
    moveFolder(input) {
      const folder = store.updateFolder(input.folderId, { parentFolderId: input.parentFolderId });
      pubProjects(null);
      return { folder };
    },
    deleteFolder(input) {
      const res = store.deleteFolder(input.folderId);
      if (res.deleted) pubProjects(null);
      return res;
    },
    listFolders() {
      return { folders: store.listFolders() };
    },

    createProject(input) {
      const project = store.createProject(input);
      pubProjects(project.id);
      return { project };
    },
    updateProject(input) {
      const { projectId, ...changes } = input;
      const project = store.updateProject(projectId, changes);
      pubProjects(project.id);
      return { project };
    },
    renameProjectPrefix(input) {
      if (store.hasProjectPrefix(input.prefix, input.projectId)) {
        return { ok: false, error: { code: "project_prefix_conflict", message: `Prefix "${input.prefix}" is already in use` } };
      }
      const project = store.renameProjectPrefix(input.projectId, input.prefix);
      pubProjects(project.id);
      return { ok: true, project };
    },
    async deleteProject(input) {
      const proj = store.getProject(input.projectId);
      if (!proj) return { ok: true, deleted: false };
      const count = store.projectTaskCount(proj.id);
      if (count > 0 && !input.force) {
        return {
          ok: false,
          error: {
            code: "project_not_empty",
            message: `Project "${proj.name}" still contains ${count} task${count === 1 ? "" : "s"}`,
          },
        };
      }
      const taskIds = store.db
        .prepare<[string], { id: string }>("SELECT id FROM tasks WHERE project_id = ?")
        .all(proj.id)
        .map((r) => r.id);
      const blobs = store.listAllAttachmentsForTaskTree(taskIds);
      const deleted = store.deleteProject(proj.id);
      if (deleted) {
        await attachments.removeBlobs(blobs);
        pubProjects(proj.id);
      }
      return { ok: true, deleted };
    },
    listProjects(input) {
      return { projects: store.listProjects(input.folderId) };
    },

    createTask(input) {
      try {
        const task = store.tx(() => {
          validateParent(store, input.projectId, input.parentTaskId);
          validateLabels(store, input.projectId, input.labelIds);
          return store.createTask(input);
        });
        pubTasks(task.id, task.projectId);
        return { ok: true, task };
      } catch (err) {
        if (err instanceof DomainViolation) return { ok: false, error: err.detail };
        throw err;
      }
    },
    getTask(input) {
      return { task: store.getTask(input.taskId) };
    },
    getTaskByKey(input) {
      return { task: store.getTaskByKey(input.taskKey) };
    },
    updateTask(input) {
      try {
        const cur = store.getTask(input.taskId);
        if (!cur) throw new Error(`Task not found: ${input.taskId}`);
        const { task, notes } = store.tx(() => {
          if (input.parentTaskId !== undefined) validateParent(store, cur.projectId, input.parentTaskId, cur.id);
          if (input.labelIds !== undefined) validateLabels(store, cur.projectId, input.labelIds);
          const updated = store.updateTask(cur.id, {
            title: input.title,
            description: input.description,
            status: input.status,
            priority: input.priority,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
            labelIds: input.labelIds,
          });
          const changes: string[] = [];
          if (updated.status !== cur.status) {
            changes.push(`Status changed to ${humanizeToken(updated.status)} by ${input.authorName}`);
          }
          if (updated.priority !== cur.priority) {
            changes.push(`Priority changed to ${humanizeToken(updated.priority)} by ${input.authorName}`);
          }
          if (updated.dueDate !== cur.dueDate) {
            changes.push(
              updated.dueDate
                ? `Due date set to ${updated.dueDate} by ${input.authorName}`
                : `Due date cleared by ${input.authorName}`,
            );
          }
          if (input.labelIds !== undefined && diffLabels(cur.labelIds, updated.labelIds)) {
            const names = store.listLabelsForTask(updated.id).map((l) => l.name);
            changes.push(
              names.length
                ? `Labels changed to ${names.join(", ")} by ${input.authorName}`
                : `Labels cleared by ${input.authorName}`,
            );
          }
          for (const body of changes) {
            store.createComment({ taskId: cur.id, kind: "system", authorName: "Tasks", body });
          }
          return { task: updated, notes: changes };
        });
        pubTasks(task.id, task.projectId);
        if (notes.length) pubComments(task.id);
        return { ok: true, task };
      } catch (err) {
        if (err instanceof DomainViolation) return { ok: false, error: err.detail };
        throw err;
      }
    },
    async deleteTask(input) {
      const task = store.getTask(input.taskId);
      const blobs = store.listAllAttachmentsForTaskTree([input.taskId]);
      const deleted = store.deleteTask(input.taskId);
      if (deleted && task) {
        await attachments.removeBlobs(blobs);
        pubTasks(task.id, task.projectId);
      }
      return { deleted };
    },
    listTasks(input) {
      return store.listTasksPage(input);
    },
    boardMove(input) {
      const cur = store.getTask(input.taskId);
      if (!cur) throw new Error(`Task not found: ${input.taskId}`);
      const { task, statusChanged } = store.tx(() => {
        const moved = store.boardMove(cur.id, {
          status: input.status,
          beforeTaskId: input.beforeTaskId,
          afterTaskId: input.afterTaskId,
        });
        const changed = moved.status !== cur.status;
        if (changed) {
          store.createComment({
            taskId: cur.id,
            kind: "system",
            authorName: "Tasks",
            body: `Status changed to ${humanizeToken(moved.status)} by ${input.authorName}`,
          });
        }
        return { task: moved, statusChanged: changed };
      });
      pubTasks(task.id, task.projectId);
      if (statusChanged) pubComments(task.id);
      return { ok: true, task };
    },

    createLabel(input) {
      const label = store.createLabel(input);
      pubProjects(label.projectId);
      return { label };
    },
    updateLabel(input) {
      const label = store.updateLabel(input.labelId, { name: input.name, color: input.color });
      pubProjects(label.projectId);
      return { label };
    },
    deleteLabel(input) {
      const existing = store.getLabel(input.labelId);
      const deleted = store.deleteLabel(input.labelId);
      if (deleted && existing) pubProjects(existing.projectId);
      return { deleted };
    },
    listLabels(input) {
      return { labels: store.listLabels(input.projectId) };
    },

    async createComment(input) {
      const comment = await postComment(api, store, {
        taskId: input.taskId,
        kind: "user",
        authorName: "You",
        body: input.body,
        notify: input.notify,
      });
      return { comment };
    },
    async listComments(input) {
      const raw = store.listComments(input.taskId);
      return { comments: await hydrateComments(api, raw) };
    },

    listAttachments(input) {
      const rows = "taskId" in input ? store.listAttachmentsForTask(input.taskId) : store.listAttachmentsForComment(input.commentId);
      return { attachments: rows.map(stripBlobPath) };
    },
    async deleteAttachment(input) {
      try {
        const removed = await attachments.deleteById(input.attachmentId, input.removeDescriptionReferences);
        return removed
          ? { ok: true, deleted: true, attachment: stripBlobPath(removed) }
          : { ok: true, deleted: false, attachment: null };
      } catch (err) {
        if (err instanceof AttachmentInUseError) {
          return { ok: false, error: { code: "attachment_referenced", message: err.message } };
        }
        throw err;
      }
    },

    listTaskThreads(input) {
      return { taskThreads: store.listTaskThreads(input.taskId) };
    },
    getTaskMetadata(input) {
      return { metadata: store.getTaskMetadata(input.taskIds) };
    },
    async listTaskPullRequests(input) {
      return resolvePullRequests(api, store, input.taskId);
    },

    createPreset(input) {
      const preset = store.createPreset({ ...input, builtin: false });
      pubProjects(null);
      return { preset };
    },
    updatePreset(input) {
      const { presetId, ...changes } = input;
      const preset = store.updatePreset(presetId, changes);
      pubProjects(null);
      return { preset };
    },
    deletePreset(input) {
      const deleted = store.deletePreset(input.presetId);
      if (deleted) pubProjects(null);
      return { deleted };
    },
    listPresets() {
      return { presets: store.listPresets() };
    },

    async listMachines() {
      const hosts = await api.sdk.hosts.list();
      return { machines: hosts.map((h) => ({ id: h.id, name: h.name })) };
    },
    async searchThreads(input) {
      const q = input.query.trim();
      const cap = Math.min(input.limit ?? 10, 10);
      const raw =
        q.length >= 2
          ? await api.sdk.threads
              .search({ query: q, limitPerGroup: "10" })
              .then((res) => [...res.active.results, ...res.archived.results].map((r) => r.thread))
          : (await api.sdk.threads.list({ limit: 10 })).filter((t) => {
              if (!q) return true;
              return (t.title ?? t.titleFallback ?? "").toLowerCase().includes(q.toLowerCase());
            });
      return {
        threads: raw
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, cap)
          .map((t) => ({ id: t.id, title: t.title ?? t.titleFallback ?? "Untitled thread", status: t.status })),
      };
    },
    async listRoomProjects() {
      const list = await api.sdk.projects.list({ includePersonal: true });
      return { roomProjects: list.map((p) => ({ id: p.id, name: p.name })) };
    },
    sidebarOpenTaskCount() {
      return { openTaskCount: store.openTaskCount() };
    },
    sidebarSummary() {
      return { projects: store.sidebarSummary() };
    },
  };
}

export function registerTaskMentions(api: RoomPluginApi, store: TasksDb): void {
  api.ui.registerMentionProvider({
    id: "task",
    label: "Tasks",
    search({ query, projectId }) {
      const pattern = `%${escapeLike(query.trim())}%`;
      const rows = store.db
        .prepare<
          { roomProjectId: string | null; pattern: string },
          { id: string; key: string; title: string; project_name: string; status: Task["status"] }
        >(
          `SELECT t.id, p.prefix || '-' || t.number AS key, t.title, p.name AS project_name, t.status
           FROM tasks t JOIN projects p ON p.id = t.project_id
           WHERE @pattern = '%%'
              OR (p.prefix || '-' || t.number) LIKE @pattern ESCAPE '\\'
              OR CAST(t.number AS TEXT) LIKE @pattern ESCAPE '\\'
              OR t.title LIKE @pattern ESCAPE '\\'
           ORDER BY CASE WHEN @roomProjectId IS NOT NULL AND p.linked_room_project_id = @roomProjectId THEN 0 ELSE 1 END,
                    t.updated_at DESC, t.id DESC
           LIMIT 10`,
        )
        .all({ roomProjectId: projectId, pattern });
      return rows.map((r) => ({
        id: r.id,
        title: `${r.key} · ${r.title}`,
        subtitle: `${r.project_name} · ${humanizeToken(r.status)}`,
      }));
    },
    resolve(itemId) {
      const task = store.getTask(itemId);
      if (!task) throw new Error(`Task not found: ${itemId}`);
      const project = store.getProject(task.projectId);
      if (!project) throw new Error(`Project not found: ${task.projectId}`);
      const labels = store.listLabelsForTask(task.id);
      const subtasks = store.listSubtasks(task.id);
      const comments = store.listComments(task.id).slice(-5);
      const attachments = store.listAllAttachmentsForTaskTree([task.id]);
      const threads = store.listTaskThreads(task.id);

      const context = [
        `# ${task.key} · ${task.title}`,
        `## Task details\n\n- Status: ${humanizeToken(task.status)}\n- Priority: ${humanizeToken(task.priority)}\n- Labels: ${labels.length ? labels.map((l) => l.name).join(", ") : "None"}\n- Due: ${task.dueDate ?? "None"}\n- Project: ${project.name}`,
        `## Description\n\n${task.description.trim() || "No description provided."}`,
        `## Sub-tasks\n\n${subtasks.length ? subtasks.map((s) => `- ${s.key} · ${s.title} — ${humanizeToken(s.status)}`).join("\n") : "None."}`,
        `## Attachments\n\n${attachments.length ? attachments.map((a) => `- ${a.id} · ${a.fileName}\n  Fetch with: room-cli tasks attachment get ${a.id} --out <path>`).join("\n") : "None."}`,
        `## Last 5 comments\n\n${comments.length ? comments.map((c) => `### ${c.authorName} · ${humanizeToken(c.kind)} · ${c.createdAt}\n\n${c.body}`).join("\n\n") : "None."}`,
        `## Attached threads\n\n${threads.length ? threads.map((t) => `- ${t.threadId} · ${t.title} · ${humanizeToken(t.liveStatus)}`).join("\n") : "None."}`,
        `## Action contract\n\nUse \`room-cli tasks\`. If you start working on it, run \`room-cli tasks attach ${task.key}\` first, post updates with \`room-cli tasks comment ${task.key} --body ...\`, and update status with \`room-cli tasks update ${task.key} --status ...\`.`,
      ].join("\n\n");

      return { context: `${context}\n` };
    },
  });
}
