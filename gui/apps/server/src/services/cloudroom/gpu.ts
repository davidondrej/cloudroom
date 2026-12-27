import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { CloudroomError, type SessionRecord } from "./client.js";

// GPU approval cards (ADR 0331, 0333). This server alone shows them and sends the user's answer to the website, for
// Local threads (the website's reply to `room-cli gpu`, via routes.ts) and Cloud threads (Core's `gpu_request`
// record). The agent controls its sandbox and so that record: it only names the session, and the card comes from the
// website. The answer carries the spending limit the card showed, and the website starts nothing that costs more. No
// HTTP route takes an answer from an agent, and the card only accepts one from the app window (APP_ONLY_PLUGINS in
// routes/threads/interactions.ts).
export const GPU_PLUGIN_ID = "gpu";
const RENDERER_ID = "gpu-approval"; // APPROVAL_RENDERER_ID in plugins/gpu/contract.ts
const RESIZE_RENDERER_ID = "sandbox-resize-approval"; // SANDBOX_RESIZE_RENDERER_ID in plugins/gpu/contract.ts
const CARD_MS = 60 * 60_000;
/** While a card is open, how often to ask whether its request still waits (docs/scopes/gpus.md). */
const RECHECK_MS = 60_000;

const approvalSchema = z.object({ id: z.string().uuid(), title: z.string().max(200), payload: z.object({ max_credits: z.number() }).passthrough() });
const resizeApprovalSchema = z.object({ id: z.string().uuid(), title: z.string().max(200), payload: z.object({ target_vcpus: z.number(), target_memory_mib: z.number(), target_disk_gb: z.number().optional() }).passthrough() });
type Approval = z.infer<typeof approvalSchema>;
type ResizeApproval = z.infer<typeof resizeApprovalSchema>;

type Deps = Partial<Pick<AppDeps, "pendingInteractions" | "logger">>;
type Website = (body: Record<string, unknown>) => Promise<unknown>;

export class GpuApprovals {
  private readonly open = new Map<string, { threadId: string; controller: AbortController; api: Website }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  /** `website` posts to /api/desktop/gpu; `resizeWebsite` posts to /api/desktop/sandbox-resize. */
  constructor(private readonly deps: Deps, private readonly website: Website, private readonly resizeWebsite?: Website) {}

  /** Only new records: a replayed request is answered already, or shown again by the agent's next `wait`. */
  follow(threadId: string, record: SessionRecord): void {
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > CARD_MS) return;
    const named = z.object({ id: z.string().uuid() }).safeParse(record.data);
    if (named.success) this.ask(threadId, named.data.id, this.website, RENDERER_ID,
      async () => z.object({ approval: approvalSchema.optional() }).parse(await this.website({ card: named.data.id })).approval,
      (approval, approve, volume) => this.website({ decide: { id: approval.id, approve, max_credits: approval.payload.max_credits, volume } }));
  }

  /** Elastic Machines V1 resize card (`sandbox_resize_request` from Core; fetched from website so agent cannot forge it). */
  followResize(threadId: string, record: SessionRecord): void {
    const api = this.resizeWebsite;
    if (!api || (record.timestamp_ms && Date.now() - record.timestamp_ms > CARD_MS)) return;
    const named = z.object({ id: z.string().uuid() }).safeParse(record.data);
    if (named.success) this.ask(threadId, named.data.id, api, RESIZE_RENDERER_ID,
      async () => z.object({ approval: resizeApprovalSchema.optional() }).parse(await api({ card: named.data.id })).approval,
      (approval: ResizeApproval, approve) => api({ decide: { id: approval.id, approve, target_vcpus: approval.payload.target_vcpus, target_memory_mib: approval.payload.target_memory_mib, target_disk_gb: approval.payload.target_disk_gb } }));
  }

  /** A card from the website's reply to this server's own call: Local threads, and a click on a GPU offer
   *  (gpu-offer.ts). No agent waits for that click's GPU, so `approved` gets the website's answer to an approval. */
  show(threadId: string, approval: unknown, approved?: (answer: Promise<unknown>) => Promise<void>): void {
    const parsed = approvalSchema.safeParse(approval);
    if (parsed.success) this.ask(threadId, parsed.data.id, this.website, RENDERER_ID,
      async () => parsed.data,
      (a: Approval, approve, volume) => {
        const answer = this.website({ decide: { id: a.id, approve, max_credits: a.payload.max_credits, volume } });
        return approve && approved ? approved(answer) : answer;
      });
  }

  private ask<T extends { id: string; title: string; payload: Record<string, unknown> }>(
    threadId: string, id: string, api: Website, rendererId: string, card: () => Promise<T | undefined>, decide: (approval: T, approve: boolean, volume?: unknown) => Promise<unknown>,
  ): void {
    const interactions = this.deps.pendingInteractions;
    if (!interactions || this.open.has(id)) return;
    const controller = new AbortController();
    this.open.set(id, { threadId, controller, api });
    this.watch();
    void (async () => {
      try {
        // No card: the session is no longer pending, or isn't this account's.
        let approval = await card();
        let lastError: string | undefined;
        for (let attempt = 0; attempt < 3 && approval?.id === id; attempt++) {
          const payload = lastError ? { ...approval.payload, error: lastError } : approval.payload;
          const result = await interactions.requestPluginInteraction({ pluginId: GPU_PLUGIN_ID, rendererId, threadId, title: approval.title, payload: payload as never, timeoutMs: CARD_MS, signal: controller.signal });
          const answer = result.outcome === "submitted"
            ? z.object({ approve: z.boolean(), volume: z.unknown().optional() }).parse(result.value)
            : result.reason === "user" ? { approve: false, volume: undefined } : null;
          if (!answer) return;
          const { approve, volume } = answer;
          try {
            await decide(approval, approve, volume);
            return;
          } catch (error) {
            this.deps.logger?.warn({ threadId, err: error }, "Hardware approval could not be sent");
            if (!approve || rendererId !== RESIZE_RENDERER_ID) return;
            // Re-open the card with the error inline if the resize request is still pending (e.g. turn draining, busy, out of credits).
            lastError = (error instanceof Error ? error.message : String(error)).slice(0, 300);
            approval = await card().catch(() => undefined);
          }
        }
      } catch (error) {
        this.deps.logger?.warn({ threadId, err: error }, "Hardware approval could not be sent");
      } finally {
        this.open.delete(id);
        this.watch();
      }
    })();
  }

  /**
   * Closes open cards whose request no longer waits: the agent cancelled it, another computer answered it, or it
   * expired. Closing is never a Deny. Runs every minute while a card is open (Cloud threads' `room-cli gpu stop` goes
   * from the sandbox to the website, past this server) and at once after a Local thread's stop (routes.ts).
   */
  async recheck(threadId?: string): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      for (const [id, card] of this.open) {
        if (threadId && card.threadId !== threadId) continue;
        // Websites before the check answer with the card itself, which they send only while it waits.
        const waiting = await card.api({ card: id, check: true }).then(
          (reply) => { const r = reply as { pending?: unknown; approval?: unknown }; return typeof r.pending === "boolean" ? r.pending : Boolean(r.approval); },
          // Gone or not this account's: close it. Any other error keeps the card, so an outage never hides one.
          (error: unknown) => !(error instanceof CloudroomError && error.status === 404));
        if (!waiting) card.controller.abort();
      }
    } finally {
      this.checking = false;
    }
  }

  private watch(): void {
    if (this.open.size === 0) {
      if (this.timer) clearInterval(this.timer);
      this.timer = null;
      return;
    }
    this.timer ??= setInterval(() => void this.recheck(), RECHECK_MS);
    this.timer.unref?.();
  }
}
