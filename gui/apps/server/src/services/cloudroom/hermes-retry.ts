import { randomUUID } from "node:crypto";
import { ApiError } from "../../errors.js";
import { projectFollowUp } from "./events.js";
import type { CloudQueue } from "./queue.js";
import type { CloudRuntime } from "./runtime.js";
import { byGuest } from "./cloud-threads.js";
import { binding, commands } from "./store.js";
import { copyLogins } from "./sync.js";

/** The Hermes login row's retry (ADR 20261109). With login copying on, this computer's Hermes login goes into the
 *  thread's sandbox first. A start Cloud rejected is then retried; an agent whose start failed in Core starts again
 *  (resume) and gets the message that failed with it once more, as if the user had sent it again. */
export async function retryHermes(rt: CloudRuntime, queue: CloudQueue, deliver: (threadId: string) => Promise<void>, retryStart: (threadId: string) => Promise<void>, threadId: string): Promise<void> {
  if (await copyLogins(rt.host.deps) === true) await rt.sandboxes.copyMacHermes(threadId).catch((error) => rt.host.warn("Hermes's login could not be copied to the cloud sandbox", error, { threadId }));
  const saved = binding(rt.host.db, threadId);
  if (!saved?.sessionId) return retryStart(threadId);
  const failed = commands(rt.host.db, threadId, "failed").filter((item) => item.command === "prompt").at(-1);
  if (!failed) throw new ApiError(409, "cloudroom_retry", "There is no failed message to send again. Send a new one.");
  // A teammate's message (Multiplayer threads) goes again as theirs.
  const id = `${byGuest(failed.id) ? "guest_" : ""}${randomUUID()}`;
  queue.enqueue(threadId, randomUUID(), "resume", saved.queuePaused ? { keep_paused: true } : {});
  queue.enqueue(threadId, id, "prompt", JSON.parse(failed.input));
  if (rt.host.db.transaction((tx) => projectFollowUp(tx, threadId, id))) rt.notify(threadId, ["client/turn/requested"]);
  await deliver(threadId);
}
