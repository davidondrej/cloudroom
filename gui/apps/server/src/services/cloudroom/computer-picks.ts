import { z } from "zod";
import type { AppDeps } from "../../types.js";
import type { CloudroomClient, SessionRecord } from "./client.js";
import { HARNESS_NAMES, isCloudProvider } from "./events.js";
import { checkPreviewsNow, helperDevice } from "./previews.js";

// When two or more of the user's computers could run a Cloud agent's Mac command, Core asks which one
// (core/src/mac/pick.rs, #232). This shows the Connect plugin's card in the chat and sends the answer back to Core.
const PLUGIN_ID = "connect";
const RENDERER_ID = "computer-pick"; // COMPUTER_PICK_RENDERER_ID in plugins/connect/computer-pick.tsx
const CARD_MS = 5 * 60_000; // Core waits as long.

const requestSchema = z.discriminatedUnion("state", [
  z.object({
    id: z.string(), state: z.literal("open"), kind: z.string(), command: z.string(), write: z.boolean(),
    computers: z.array(z.object({ id: z.string(), name: z.string().nullable(), os: z.string().nullable() })).min(2).max(20),
  }),
  z.object({ id: z.string(), state: z.literal("closed") }),
]);
const answerSchema = z.object({ computer: z.string().nullable(), remember: z.boolean() });

type Deps = Partial<Pick<AppDeps, "pendingInteractions" | "logger">> & Pick<AppDeps, "config">;

export class ComputerPicks {
  private readonly open = new Map<string, AbortController>();
  constructor(private readonly deps: Deps, private readonly agentOf: (threadId: string) => string | undefined) {}

  follow(client: CloudroomClient, threadId: string, record: SessionRecord): void {
    const parsed = requestSchema.safeParse(record.data);
    if (!parsed.success) return;
    const request = parsed.data;
    // Closed: answered here or on another computer, or the command stopped waiting.
    this.open.get(request.id)?.abort();
    if (request.state === "closed") return;
    const controller = new AbortController();
    this.open.set(request.id, controller);
    void (async () => {
      try {
        const interactions = this.deps.pendingInteractions;
        if (!interactions) return;
        const here = await helperDevice(this.deps).catch(() => null);
        // Every Cloud agent by name (#3539), with the card's shorter "Claude". Looked up here, not at load, as events.js is in an import cycle with this file.
        const provider = this.agentOf(threadId);
        const agent = provider === "claude-code" ? "Claude" : isCloudProvider(provider) ? HARNESS_NAMES[provider] : "The agent";
        const computers = request.computers.map((c) => ({ ...c, here: Boolean(here?.startsWith(c.id)) }));
        const result = await interactions.requestPluginInteraction({
          pluginId: PLUGIN_ID, rendererId: RENDERER_ID, threadId, title: `Which computer should ${agent} use?`,
          payload: { agent, kind: request.kind, command: request.command, write: request.write, computers },
          timeoutMs: CARD_MS, signal: controller.signal,
        });
        if (result.outcome === "submitted") {
          const answer = answerSchema.parse(result.value);
          await client.answerComputerPick(record.session_id, request.id, answer.computer, answer.remember);
          // This Mac's helper connects now instead of on its next try.
          if (answer.computer && here?.startsWith(answer.computer)) await checkPreviewsNow(this.deps).catch(() => {});
        } else if (result.reason === "user") {
          await client.answerComputerPick(record.session_id, request.id, null, false);
        }
      } catch (error) {
        // Another computer may have answered first: Core then says the pick is unknown.
        this.deps.logger?.warn({ threadId, err: error }, "Computer pick could not be shown or answered");
      } finally {
        if (this.open.get(request.id) === controller) this.open.delete(request.id);
      }
    })();
  }
}
