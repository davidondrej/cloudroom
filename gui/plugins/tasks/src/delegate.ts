import type { RoomPluginApi, PluginRpcHandlers } from "@cloudroom/plugin-sdk";
import {
  delegationRpcContract,
  errText,
  isHiddenSideChat,
  type Attachment,
  type Comment,
  type Preset,
  type Project,
  type Task,
  type TaskThread,
  type TaskThreadLiveStatus,
} from "./contract.js";
import type { TasksDb } from "./store.js";

const RECONCILE_ACTIVE_MS = 5 * 60_000;
const RECONCILE_IDLE_MS = 60_000;

type SdkThread = Awaited<ReturnType<RoomPluginApi["sdk"]["threads"]["get"]>>;
type SpawnEnv = Parameters<RoomPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

export function mapSdkLiveStatus(thread: Pick<SdkThread, "status" | "deletedAt">): TaskThreadLiveStatus {
  if (thread.status === "error") return "failed";
  if (thread.deletedAt !== null) return "completed";
  if (thread.status === "pending" || thread.status === "starting") return "starting";
  if (thread.status === "active" || thread.status === "stopping") return "working";
  return "idle";
}

export function buildDelegationPrompt(input: {
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  recentComments: readonly Comment[];
  presetInstructions: string;
  extraInstructions?: string;
}): string {
  const parts: string[] = [
    `# ${input.task.key} · ${input.task.title}`,
    `## Description\n\n${input.task.description.trim() || "No description provided."}`,
    `## Project context\n\n- Name: ${input.project.name}\n- Linked Cloudroom project: ${input.project.linkedRoomProjectId ?? "Not linked"}`,
    `## Sub-tasks\n\n${
      input.subtasks.length
        ? input.subtasks.map((s) => `- ${s.key} · ${s.title} (${s.status})`).join("\n")
        : "None."
    }`,
    `## Attachments\n\n${
      input.attachments.length
        ? input.attachments
            .map((a) => `- ${a.fileName} · ${a.id}\n  Fetch with: room-cli tasks attachment get ${a.id} --out <path>`)
            .join("\n")
        : "None."
    }`,
    `## Recent comments\n\n${
      input.recentComments.length
        ? input.recentComments.map((c) => `### ${c.authorName} · ${c.kind} · ${c.createdAt}\n\n${c.body}`).join("\n\n")
        : "None."
    }`,
    `## Report-back contract\n\nYou are working on task ${input.task.key}. Use \`room-cli tasks\`: post milestone comments (\`room-cli tasks comment ${input.task.key} --body ...\`), attach artifacts, and update status when done (\`room-cli tasks update ${input.task.key} --status in_review\`) or explain blockers. This thread is already attached to the task.`,
  ];

  if (input.presetInstructions.trim()) {
    parts.push(`## Preset instructions\n\n${input.presetInstructions.trim()}`);
  }
  if (input.extraInstructions?.trim()) {
    parts.push(`## Additional instructions\n\n${input.extraInstructions.trim()}`);
  }
  return `${parts.join("\n\n")}\n`;
}

async function resolveSpawnEnvironment(api: RoomPluginApi, preset: Preset): Promise<SpawnEnv> {
  if (preset.environmentKind === "project-default") return { type: "project-default" };
  const hostId = preset.machineId ?? (await api.sdk.system.config()).primaryHostId;
  if (!hostId) {
    throw new Error("Could not create a worktree because Cloudroom has no default machine");
  }
  return {
    type: "host",
    hostId,
    workspace: {
      type: "managed-worktree",
      baseBranch: preset.baseBranch ? { kind: "named", name: preset.baseBranch } : { kind: "default" },
    },
  };
}

export async function notifyLatestAgent(
  api: RoomPluginApi,
  store: TasksDb,
  input: { taskId: string; commentId: string; authorName: string; body: string },
): Promise<number> {
  const task = store.getTask(input.taskId);
  if (!task) throw new Error(`Task not found: ${input.taskId}`);
  const latest = store.getLatestAgentComment(input.taskId, input.commentId);
  if (!latest?.threadId) return 0;

  try {
    const thread = await api.sdk.threads.get({ threadId: latest.threadId });
    if (isHiddenSideChat(thread)) return 0;
    const text =
      `New comment on task ${task.key} from ${input.authorName}: ${input.body}\n\n` +
      `Treat this as updated context for your work on this task; reply via \`room-cli tasks comment ${task.key}\` when relevant.`;
    await api.sdk.threads.send({
      threadId: latest.threadId,
      mode: "steer-if-active",
      input: [{ type: "text", text, mentions: [] }],
    });
    return 1;
  } catch (err) {
    api.log.warn(`Failed steering comment ${input.commentId} to ${latest.threadId}: ${errText(err)}`);
    return 0;
  }
}

export function createDelegationHandlers(
  api: RoomPluginApi,
  store: TasksDb,
): PluginRpcHandlers<typeof delegationRpcContract> {
  const publishThreads = (taskId: string) => api.realtime.publish("threads:changed", { taskId });
  const publishComments = (taskId: string) => api.realtime.publish("comments:changed", { taskId });
  const publishTasks = (taskId: string, projectId: string) => api.realtime.publish("tasks:changed", { taskId, projectId });

  return {
    async delegate(input) {
      const task = store.getTask(input.taskId);
      if (!task) throw new Error(`Task not found: ${input.taskId}`);
      const project = store.getProject(task.projectId);
      if (!project) throw new Error(`Project not found: ${task.projectId}`);
      if (!project.linkedRoomProjectId) {
        throw new Error(`Task project "${project.name}" is not linked to a Cloudroom project`);
      }
      const preset = store.getPreset(input.presetId);
      if (!preset) throw new Error(`Preset not found: ${input.presetId}`);

      const comments = store.listComments(task.id);
      const attachments = store.listAllAttachmentsForTaskTree([task.id]);
      const title = `${task.key} · ${task.title}`.slice(0, 120);
      const prompt = buildDelegationPrompt({
        task,
        project,
        subtasks: store.listSubtasks(task.id),
        attachments,
        recentComments: comments.slice(-5),
        presetInstructions: preset.instructions,
        extraInstructions: input.extraInstructions,
      });

      const environment = await resolveSpawnEnvironment(api, preset);
      const spawned = await api.sdk.threads.spawn({
        projectId: project.linkedRoomProjectId,
        environment,
        providerId: preset.providerId,
        model: preset.modelId,
        reasoningLevel: preset.reasoningLevel,
        ...(preset.serviceTier ? { serviceTier: preset.serviceTier } : {}),
        permissionMode: preset.permissionMode,
        title,
        prompt,
      });

      const attached = store.tx(() => {
        const tt = store.upsertTaskThread({
          taskId: task.id,
          threadId: spawned.id,
          presetName: preset.name,
          title,
          liveStatus: "starting",
        });
        if (task.status === "backlog" || task.status === "todo") {
          store.updateTask(task.id, { status: "in_progress" });
          store.createComment({
            taskId: task.id,
            kind: "system",
            authorName: "Tasks",
            presetName: preset.name,
            threadId: spawned.id,
            body: `Status changed to In Progress · dispatched to ${preset.name}`,
          });
        }
        store.createComment({
          taskId: task.id,
          kind: "system",
          authorName: "Tasks",
          presetName: preset.name,
          threadId: spawned.id,
          body: `Dispatched to ${preset.name}`,
        });
        return tt;
      });

      try {
        const fresh = await api.sdk.threads.get({ threadId: spawned.id });
        const live = mapSdkLiveStatus(fresh);
        if (live !== attached.liveStatus) store.updateTaskThreadStatus(attached.id, live);
      } catch (err) {
        api.log.warn(`Could not inspect delegated thread ${spawned.id}: ${errText(err)}`);
      }

      publishThreads(task.id);
      publishTasks(task.id, task.projectId);
      publishComments(task.id);
      return { threadId: spawned.id };
    },

    async taskThreadsAttach(input) {
      const task = store.getTask(input.taskId);
      if (!task) throw new Error(`Task not found: ${input.taskId}`);
      const thread = await api.sdk.threads.get({ threadId: input.threadId });
      const title = (thread.title ?? thread.titleFallback ?? `Thread ${thread.id}`).slice(0, 120);
      const liveStatus = mapSdkLiveStatus(thread);

      store.tx(() => {
        store.upsertTaskThread({
          taskId: task.id,
          threadId: thread.id,
          presetName: "Attached",
          title,
          liveStatus,
        });
        store.createComment({
          taskId: task.id,
          kind: "system",
          authorName: "Tasks",
          presetName: "Attached",
          threadId: thread.id,
          body: `Attached thread "${title}" · ${thread.id}`,
        });
      });

      publishThreads(task.id);
      publishComments(task.id);
      return { threadId: thread.id };
    },

    async taskThreadsDetach(input) {
      const task = store.getTask(input.taskId);
      if (!task) throw new Error(`Task not found: ${input.taskId}`);
      const removed = store.tx(() => {
        const ok = store.deleteTaskThread(task.id, input.threadId);
        if (ok) {
          store.createComment({
            taskId: task.id,
            kind: "system",
            authorName: "Tasks",
            presetName: "Attached",
            threadId: input.threadId,
            body: `Detached thread · ${input.threadId}`,
          });
        }
        return ok;
      });
      if (removed) {
        publishThreads(task.id);
        publishComments(task.id);
      }
      return { threadId: input.threadId };
    },
  };
}

function transitionThread(api: RoomPluginApi, store: TasksDb, tracked: TaskThread, nextStatus: TaskThreadLiveStatus): void {
  if (tracked.liveStatus === nextStatus || tracked.liveStatus === "completed") return;
  store.tx(() => {
    store.updateTaskThreadStatus(tracked.id, nextStatus);
    if (nextStatus === "completed" || nextStatus === "failed") {
      const outcome = nextStatus === "completed" ? "completed — final message posted" : "failed";
      store.createComment({
        taskId: tracked.taskId,
        kind: "system",
        authorName: "Tasks",
        presetName: tracked.presetName,
        threadId: tracked.threadId,
        body: `Thread "${tracked.title}" ${outcome} · ${tracked.threadId}`,
      });
    }
  });
  api.realtime.publish("threads:changed", { taskId: tracked.taskId });
  api.realtime.publish("comments:changed", { taskId: tracked.taskId });
}

function sleepAbortable(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", done);
      resolve();
    }, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

export async function registerLifecycle(api: RoomPluginApi, store: TasksDb): Promise<void> {
  const applyStatus = (threadId: string, status: TaskThreadLiveStatus) => {
    for (const row of store.listTaskThreadsByThread(threadId)) {
      transitionThread(api, store, row, status);
    }
  };

  api.events.on("thread.created", ({ thread }) => applyStatus(thread.id, mapSdkLiveStatus(thread)));
  api.events.on("thread.active", ({ thread }) => applyStatus(thread.id, "working"));
  api.events.on("thread.idle", ({ thread }) => applyStatus(thread.id, "idle"));
  api.events.on("thread.failed", ({ thread }) => applyStatus(thread.id, "failed"));
  api.events.on("thread.deleted", ({ thread }) => applyStatus(thread.id, "completed"));

  const reconcileAll = async () => {
    for (const tracked of store.listUnfinishedTaskThreads()) {
      try {
        const live = await api.sdk.threads.get({ threadId: tracked.threadId });
        transitionThread(api, store, tracked, mapSdkLiveStatus(live));
      } catch (err) {
        const code = typeof err === "object" && err && "code" in err ? (err as { code?: unknown }).code : undefined;
        if (code === "thread_not_found") {
          transitionThread(api, store, tracked, "completed");
        } else {
          api.log.warn(`Could not reconcile thread ${tracked.threadId}: ${errText(err)}`);
        }
      }
    }
  };

  api.background.service("thread-status-reconcile", {
    async start(signal) {
      while (!signal.aborted) {
        const waitMs = store.hasUnfinishedTaskThreads() ? RECONCILE_ACTIVE_MS : RECONCILE_IDLE_MS;
        await sleepAbortable(signal, waitMs);
        if (signal.aborted) break;
        await reconcileAll();
      }
    },
  });

  await reconcileAll();
}
