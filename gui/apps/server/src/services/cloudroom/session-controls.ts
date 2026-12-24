import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Thread } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import { projectFollowUp } from "./events.js";
import { feature, harnessProfile } from "./protocol.js";
import type { CloudQueue } from "./queue.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import { requireSignedIn } from "./signed-out.js";
import { binding, command, commands, saveCommandState, teleportBlocked, type Binding } from "./store.js";

/** Cloud session controls that queue one Core command: compact, clear context, and Goal. Split out of messaging.ts,
 *  with a few checks the other modules share. */
type Deliver = (threadId: string) => Promise<void>;
export type CloudGoal = { status?: "active" | "paused"; objective?: string; clear?: boolean };

export async function compact(rt: CloudRuntime, queue: CloudQueue, deliverWhenAwake: Deliver, thread: Thread, then?: string): Promise<void> {
  if (teleportBlocked(rt.host.db, thread.id)) throw new ApiError(409, "teleport_in_progress", "Compaction is disabled until Teleport finishes.");
  if (rt.peek(thread.id)?.switching) throw new ApiError(409, "thread_busy", "This thread is switching agents. Try again in a moment.");
  const saved = binding(rt.host.db, thread.id);
  if (!saved?.sessionId) throw new ApiError(409, "cloudroom_missing_binding", "Cloud session is unavailable");
  await rt.requireOwnThread(saved);
  await requireSignedIn(rt, saved);
  if (!["idle", "error", "active"].includes(thread.status)) throw new ApiError(409, "invalid_request", `Context can't be compacted while the thread is ${thread.status}.`);
  // The saved ones, as a message uses: a live answer first lists every agent's models, up to 20 s in a sandbox that just woke.
  const capabilities = await rt.queueCapabilities(saved);
  if (!feature(capabilities, "compact") || harnessProfile(capabilities, thread.providerId)?.compact === false) throw new ApiError(409, "cloudroom_unsupported", "Cloud compaction is not enabled for this harness.");
  if (!feature(capabilities, "compact_after_turn")) {
    if (thread.status === "active") throw new ApiError(409, "cloudroom_update", "Update the cloud core to compact a thread while it works. Until then, compact it once it is idle.");
    if (then) throw new ApiError(409, "cloudroom_update", "Update the cloud core to send a follow-up after compaction, or use --no-then.");
  }
  const id = randomUUID(), { db } = rt.host;
  queue.enqueue(thread.id, id, "compact", then ? { then } : {});
  if (db.transaction((tx) => projectFollowUp(tx, thread.id, id))) rt.notify(thread.id);
  try { await deliverWhenAwake(thread.id); }
  catch (error) {
    // The caller hears it failed, so it never runs later by itself, and the thread stops showing it.
    if (command(db, id)?.state === "sending") { saveCommandState(db, thread.id, id, "failed"); rt.notify(thread.id); }
    throw error;
  }
}

/** Stop ends a /compact that its sandbox hasn't received, before any wait for that sandbox: Core can't stop one that runs. */
export function cancelUnsentCompact(rt: CloudRuntime, threadId: string): void {
  for (const item of commands(rt.host.db, threadId, "sending")) {
    if (item.command !== "compact") continue;
    saveCommandState(rt.host.db, threadId, item.id, "cancelled");
    rt.notify(threadId);
  }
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
  const capabilities = await rt.capabilities(await rt.client(saved), undefined, { models: false });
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
  const capabilities = await rt.capabilities(await rt.client(saved), undefined, { models: false });
  if (!feature(capabilities, "goal") || harnessProfile(capabilities, thread.providerId)?.goal !== true) {
    throw new ApiError(409, "cloudroom_unsupported", `Cloud Goal controls need a Codex thread and an updated cloud core (this thread runs ${thread.providerId}).`);
  }
  queue.enqueue(thread.id, randomUUID(), "goal", goal);
  await deliverWhenAwake(thread.id);
}

/**
 * Running child agents and Cloud automations stay tied to the old session, which a switch closes.
 * Core's own "Resume after … plan limit" and "Resume when … is back" loops don't block; their ids come back to delete after the switch.
 */
export async function requireNoSessionDependents(rt: CloudRuntime, saved: Binding, sandbox: string | null): Promise<string[]> {
  if (!sandbox) return [];
  const listed = z.object({
    automations: z.array(z.object({ id: z.string().catch(""), name: z.string().catch(""), session_id: z.string().nullable(), enabled: z.boolean() }).passthrough()),
  }).safeParse(await rt.sandboxes.automations({ action: "list", thread: sandbox }).catch(() => null));
  if (!listed.success) throw new ApiError(503, "cloudroom_switch", "Couldn't check this thread's loops. Try again in a moment.");
  const own = listed.data.automations.filter((automation) => automation.enabled && automation.session_id === saved.sessionId);
  const resume = own.filter((automation) => automation.id && /^Resume (after (\w+ )?plan limit|when .+ is back) · /.test(automation.name));
  if (own.length > resume.length) throw new ApiError(409, "cloudroom_switch", "This thread has a Cloud loop or wake event. Pause or cancel it, then switch.");
  return resume.map((automation) => automation.id);
}

/** A new Cloud child or fork gets only the API keys of the sandbox its source runs in (ADR 0342), so a run with
 *  some keys never hands out more: a --shared-sandbox source runs in its parent's. Without `.env` in that list, it
 *  gets no `.env` files from this Mac either. Decided once, before it starts, and saved with its first message. */
export async function keyFields(rt: CloudRuntime, source: string | undefined): Promise<{ key_source?: string; no_env?: true }> {
  const sandbox = source ? sandboxThread(binding(rt.host.db, source)?.coreUrl ?? "") : null;
  if (!sandbox) return {};
  const keys = await rt.sandboxes.loopSecrets(sandbox);
  return { key_source: sandbox, ...(keys && !keys.includes(".env") ? { no_env: true as const } : {}) };
}
