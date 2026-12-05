import { randomUUID } from "node:crypto";
import type { Thread } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import { feature, harnessProfile } from "./protocol.js";
import type { CloudQueue } from "./queue.js";
import type { CloudRuntime } from "./runtime.js";
import { binding, command, saveCommandState, teleportBlocked } from "./store.js";

/** Cloud session controls that queue one Core command: compact, clear context, and Goal. Split out of messaging.ts. */
type Deliver = (threadId: string) => Promise<void>;
export type CloudGoal = { status?: "active" | "paused"; objective?: string; clear?: boolean };

export async function compact(rt: CloudRuntime, queue: CloudQueue, deliverWhenAwake: Deliver, thread: Thread, then?: string): Promise<void> {
  if (teleportBlocked(rt.host.db, thread.id)) throw new ApiError(409, "teleport_in_progress", "Compaction is disabled until Teleport finishes.");
  const saved = binding(rt.host.db, thread.id);
  if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
  await rt.requireOwnThread(saved);
  if (!["idle", "error", "active"].includes(thread.status)) throw new ApiError(409, "invalid_request", `Context can't be compacted while the thread is ${thread.status}.`);
  const capabilities = await rt.capabilities(await rt.client(saved));
  if (!feature(capabilities, "compact") || harnessProfile(capabilities, thread.providerId)?.compact === false) throw new ApiError(409, "cloudroom_unsupported", "Cloud compaction is not enabled for this harness.");
  if (!feature(capabilities, "compact_after_turn")) {
    if (thread.status === "active") throw new ApiError(409, "cloudroom_update", "Update the cloud core to compact a thread while it works. Until then, compact it once it is idle.");
    if (then) throw new ApiError(409, "cloudroom_update", "Update the cloud core to send a follow-up after compaction, or use --no-then.");
  }
  queue.enqueue(thread.id, randomUUID(), "compact", then ? { then } : {});
  await deliverWhenAwake(thread.id);
}

/** Resets the Cloud harness's conversation in place while keeping the Core session, workspace, and loops. */
export async function clearContext(rt: CloudRuntime, queue: CloudQueue, deliverWhenAwake: Deliver, thread: Thread): Promise<void> {
  if (teleportBlocked(rt.host.db, thread.id)) throw new ApiError(409, "teleport_in_progress", "Clearing context is disabled until Teleport finishes.");
  if (rt.peek(thread.id)?.switching) throw new ApiError(409, "thread_busy", "This thread is switching agents. Try again in a moment.");
  const saved = binding(rt.host.db, thread.id);
  if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
  await rt.requireOwnThread(saved);
  if (thread.archivedAt || thread.deletedAt) throw new ApiError(409, "thread_not_writable", "Thread is archived or deleted");
  if (!["idle", "error"].includes(thread.status)) throw new ApiError(409, "invalid_request", "Context can only be cleared when the thread is idle or failed");
  if (rt.host.deps.pendingInteractions?.hasPendingThreadInteraction(thread.id)) throw new ApiError(409, "awaiting_user_interaction", "Resolve the pending interaction before clearing context");
  if (queue.queue(thread.id).length > 0) throw new ApiError(409, "invalid_request", "Send or remove queued messages before clearing context");
  const capabilities = await rt.capabilities(await rt.client(saved));
  if (!feature(capabilities, "clear_context")) throw new ApiError(409, "cloudroom_update", "Update the cloud core to clear context in Cloud threads.");
  const id = randomUUID();
  queue.enqueue(thread.id, id, "clear", {});
  try { await deliverWhenAwake(thread.id); }
  catch (error) {
    if (command(rt.host.db, id)?.state === "sending") saveCommandState(rt.host.db, thread.id, id, "failed");
    throw error;
  }
  const state = () => command(rt.host.db, id)?.state ?? "";
  const failed = () => ["failed", "unknown", "unknown_after_restart"].includes(state());
  const settled = await rt.host.waitUntil(thread.id, () => failed() || rt.host.hasContextClear(thread.id, id), 15_000);
  if (failed() || !settled) {
    throw new ApiError(failed() ? 409 : 503, "cloudroom_command_failed", failed() ? "Could not clear Cloud context. Try again." : "Clearing Cloud context timed out. Check the thread before sending again.");
  }
}

/** Goal controls work the same as Local (ADR 0137): pause, resume, replace the objective, or clear. */
export async function setGoal(rt: CloudRuntime, queue: CloudQueue, deliverWhenAwake: Deliver, thread: Thread, goal: CloudGoal): Promise<void> {
  const saved = binding(rt.host.db, thread.id);
  if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
  const capabilities = await rt.capabilities(await rt.client(saved));
  if (!feature(capabilities, "goal") || harnessProfile(capabilities, thread.providerId)?.goal !== true) {
    throw new ApiError(409, "cloudroom_unsupported", `Cloud Goal controls need a Codex thread and an updated cloud core (this thread runs ${thread.providerId}).`);
  }
  queue.enqueue(thread.id, randomUUID(), "goal", goal);
  await deliverWhenAwake(thread.id);
}
