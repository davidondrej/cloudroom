import { z } from "zod";
import type { CloudRuntime } from "./runtime.js";

export function createDeepapiConsent(runtime: CloudRuntime) {
  // Keep the last result for late batch members too. It only tells each CLI
  // whether to retry. The server independently checks every paid operation.
  let last: { id: string; result: Promise<boolean> } | undefined;

  return function deepapiConsent(threadId: string, id: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (last?.id !== id) last = { id, result: askDeepapi(threadId, id, signal) };
    return last.result;
  };

  // Local and Cloud commands can only name a card. Its terms and deadline come from the website.
  async function askDeepapi(threadId: string, id: string, signal: AbortSignal): Promise<boolean> {
    const interactions = runtime.host.deps.pendingInteractions;
    if (!interactions || signal.aborted) return false;
    const session = await runtime.sandboxes.consentSession(id);
    const claim = await session.send();
    if (z.object({ allow: z.literal(true) }).safeParse(claim).success) return true;
    // `day` comes only with the daily card: credits used today, and how many more a yes allows.
    const card = z.object({ card: z.literal(id), day: z.object({ used: z.number(), step: z.number() }).optional(), expires: z.number() }).safeParse(claim);
    if (!card.success) return false;
    const { day, expires } = card.data;
    const timeoutMs = Math.min(60_000, expires - Date.now());
    if (timeoutMs <= 0) return false;
    const result = await interactions.requestPluginInteraction({
      threadId, pluginId: "accounts", rendererId: "deepapi-consent", title: "DeepAPI",
      payload: { day: day ?? null }, timeoutMs, signal: AbortSignal.any([signal, session.signal]),
    });
    if (result.outcome !== "submitted" || signal.aborted) return false;
    const { approve } = z.object({ approve: z.boolean() }).parse(result.value);
    const decision = z.object({ allow: z.boolean(), days: z.number().optional() }).safeParse(await session.send(approve));
    if (!decision.success || decision.data.allow !== approve) return false;
    const message = day
      ? approve ? `DeepAPI can use ${day.step.toLocaleString("en-US")} more credits today.` : "DeepAPI is off for the rest of today."
      : approve ? "DeepAPI is on for 30 days." : `DeepAPI is off. I’ll ask again in ${decision.data.days} days.`;
    runtime.host.recordDeepapiChoice(threadId, id, message);
    return approve;
  }
}
