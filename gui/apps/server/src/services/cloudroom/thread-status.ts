import { getThreadSpeed } from "@cloudroom/db";
import { serviceTierSchema } from "@cloudroom/domain";
import { authRequiredMessages } from "./client.js";
import { memoryOffer } from "./memory-offer.js";
import type { CloudQueue } from "./queue.js";
import type { CloudRuntime } from "./runtime.js";
import { sandboxThread } from "./sandboxes.js";
import { binding, commands, effectivePrompt, initialPromptCommand, isFailedStart, type Command } from "./store.js";

/** A Cloud thread's live status for the app: start, sleep, wake, move, restore, limits, and delivery. */
export function cloudThreadStatus(rt: CloudRuntime, queue: CloudQueue, threadId: string) {
  const saved = binding(rt.host.db, threadId);
  if (!saved) return null;
  const allCommands = commands(rt.host.db, threadId);
  const prompts: Command[] = [];
  let transfer: Command | undefined;
  let pendingDelivery = 0, undelivered = 0;
  // An idle thread's queue hides prompts still being sent, e.g. while a stopped thread's sandbox wakes (#4202).
  const idle = !["active", "pending", "starting"].includes(rt.host.getThread(threadId)?.status ?? "");
  for (const item of allCommands) {
    // A model or effort pick isn't work: it may wait days for the next wake.
    if (item.state === "sending" && item.command !== "model") pendingDelivery++;
    if (item.command === "prompt" && !JSON.parse(item.input).teleport_handoff) {
      prompts.push(item);
      if (idle && item.state === "sending") undelivered++;
    }
    else if (transfer === undefined && item.command === "teleport") transfer = item;
  }
  const latestPrompt = prompts.at(-1);
  const reasoning = queue.currentReasoning(threadId, saved, prompts);
  const input = latestPrompt ? effectivePrompt(rt.host.db, threadId, latestPrompt.id, false, allCommands) : transfer ? JSON.parse(transfer.input).manifest ?? {} : {};
  const serviceTier = serviceTierSchema.catch("default").parse(getThreadSpeed(rt.host.db, threadId) ?? input.service_tier);
  const initial = initialPromptCommand(rt.host.db, threadId, allCommands);
  const entry = rt.peek(threadId);
  const issues = Object.values(entry?.connectionIssues ?? {});
  const sandbox = sandboxThread(saved.coreUrl);
  return {
    cloudEnvironmentId: sandbox ? rt.sandboxes.knownEnvironment(sandbox) : null,
    authRequired: !saved.sessionId && authRequiredMessages.has(saved.error ?? ""),
    starting: !saved.queuePaused && Boolean(initial?.command === "prompt" && ["sending", "accepted"].includes(initial.state)),
    sessionId: saved.sessionId,
    paused: saved.queuePaused,
    failedStart: isFailedStart(rt.host.db, threadId, saved, allCommands),
    model: saved.model,
    reasoning,
    serviceTier,
    // While its server holds the thread back, that wait is the news, not an older error.
    error: rt.sandboxes.held(sandbox ?? "") ? null : saved.error ?? issues.find((issue) => !issue.reconnecting)?.message ?? null,
    reconnecting: issues.some((issue) => issue.reconnecting),
    reconnectReason: sandbox && !saved.sessionId && entry?.connectionIssues?.delivery?.reconnecting
      ? rt.sandboxes.reconnectReason(sandbox) : undefined,
    usageLimit: Boolean(sandbox) && (rt.sandboxes.usageLimited() || rt.sandboxes.agentLimited(sandbox ?? "")),
    launchCap: !rt.sandboxes.usageLimited() && rt.sandboxes.agentLimited(sandbox ?? ""),
    disk: entry?.disk ?? null,
    awake: !sandbox || rt.sandboxes.isAwake(sandbox ?? ""),
    waking: Boolean(sandbox) && rt.sandboxes.isWaking(sandbox ?? ""),
    agentWaking: Boolean(entry?.agentWaking),
    commandWaiting: Boolean(entry?.commandWaiting),
    vps: rt.sandboxes.onVps(sandbox ?? ""),
    move: rt.sandboxes.moveState(sandbox ?? ""),
    waiting: rt.sandboxes.waitNotice(sandbox ?? ""),
    restore: rt.sandboxes.restoreState(sandbox ?? ""),
    fromCopy: rt.sandboxes.copyChoice(sandbox ?? ""),
    outOfMemory: Boolean(entry?.outOfMemory),
    memoryOffer: memoryOffer(rt.host.db, threadId),
    pendingDelivery,
    undelivered,
  };
}
