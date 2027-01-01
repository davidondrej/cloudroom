import { randomUUID } from "node:crypto";
import { listUnarchivedAssignedChildThreads, updateThread } from "@cloudroom/db";
import type { Thread } from "@cloudroom/domain";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { CloudroomError } from "../cloudroom/client.js";
import { cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { cloudPromptLimit } from "../cloudroom/protocol.js";
import { sandboxThread } from "../cloudroom/sandboxes.js";
import { binding } from "../cloudroom/store.js";
import { requirePublicThread } from "../lib/entity-lookup.js";
import { prepareCloudInstructionInput, resolveCustomInstructions } from "./custom-instructions.js";
import { createThreadOnce } from "./thread-create.js";

type Request = Parameters<typeof createThreadOnce>[1];

/** "Fresh thread" (ADR 20270101-193103): a new thread takes over from thread `old`, with its open subagents. Neither
 *  thread gets a notice per subagent, since the first message says so. The app then moves its Local loops and archives it. */
export async function startFreshThread(deps: AppDeps, old: string, request: Request): Promise<Thread> {
  const from = requirePublicThread(deps.db, old), cloud = isCloudThread(from);
  const fresh = await (cloud ? startInNewSandbox : createThreadOnce)(deps, request, from);
  for (const child of listUnarchivedAssignedChildThreads(deps.db, { parentThreadId: from.id })) {
    const move = async () => void updateThread(deps.db, deps.hub, child.id, { parentThreadId: fresh.id });
    // The website moved a Cloud thread's Cloud subagents, but this app's list may not say so yet, and one left here would be
    // archived with the old thread. One that shares the old thread's sandbox can't move.
    if (!isCloudThread(child) || (cloud && sandboxThread(binding(deps.db, child.id)?.coreUrl ?? "") === child.id)) await move();
    else if (!cloud) await cloudroom(deps).changeParent(child.id, fresh.id, move);
  }
  return fresh;
}

/** A Cloud thread's sandbox is its own, so the website starts the new thread in another one with a copy of the code, and
 *  moves the Cloud subagents and loops (web/lib/fresh-thread.ts). The thread list then brings all of that here. */
async function startInNewSandbox(deps: AppDeps, request: Request, from: Thread): Promise<Thread> {
  if (sandboxThread(binding(deps.db, from.id)?.coreUrl ?? "") !== from.id) throw new ApiError(409, "cloudroom_fresh_thread", "Only a Cloud thread in its own sandbox can move to a fresh one.");
  const text = request.input.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  const { sandboxes, sync } = cloudroom(deps);
  const { id, started } = await sandboxes.fresh(from.id, {
    request_id: request.requestId ?? randomUUID(),
    prompt: prepareCloudInstructionInput({ text }, resolveCustomInstructions({ threadId: from.id, projectId: from.projectId }), cloudPromptLimit(null)).text,
    title: request.title ?? from.titleFallback ?? undefined, harness: request.providerId, model: request.model, reasoning: request.reasoningLevel, service_tier: request.serviceTier,
  }).catch((error: unknown) => {
    throw error instanceof CloudroomError ? new ApiError((error.status ?? 503) as 503, error.code ?? "cloudroom_fresh_thread", error.message) : error;
  });
  if (started) await sync.run();
  const fresh = started ? updateThread(deps.db, deps.hub, id, { sectionId: from.sectionId }) : null;
  // Started but not in this app's list yet: the app asks again with the same request ID (503). Not started: it stops waiting.
  if (!fresh) throw new ApiError(started ? 503 : 409, "cloudroom_fresh_thread", "The new thread is still starting. It shows in the sidebar once it's ready.");
  return fresh;
}
