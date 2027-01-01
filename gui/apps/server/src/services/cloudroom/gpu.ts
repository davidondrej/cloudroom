import { pendingInteractions } from "@cloudroom/db";
import { and, eq, gt, inArray } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "../../errors.js";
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

type Deps = Partial<Pick<AppDeps, "db" | "pendingInteractions" | "logger">>;
type Website = (body: Record<string, unknown>) => Promise<unknown>;
type Asked = Partial<SessionRecord>;
type Decide<T> = (approval: T, approve: boolean, volume?: unknown) => Promise<unknown>;
/** Gets the website's answer to an approval. */
type Approved = (answer: Promise<unknown>) => Promise<void>;

/** The session a request names, unless its card is too old. */
const sessionOf = ({ data, timestamp_ms }: Asked) =>
  timestamp_ms && Date.now() - timestamp_ms > CARD_MS ? undefined : z.object({ id: z.string().uuid() }).safeParse(data).data?.id;

export class GpuApprovals {
  private readonly open = new Map<string, { threadId: string; controller: AbortController; api: Website }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  /** `website` posts to /api/desktop/gpu; `resizeWebsite` posts to /api/desktop/sandbox-resize. `tellLocal` sends a Local
   *  agent a note, unless it `heard`; the website tells Cloud ones (web/lib/gpu-answer.ts). */
  constructor(private readonly deps: Deps, private readonly website: Website, private readonly resizeWebsite?: Website, private readonly tellLocal?: (threadId: string, note: string, heard: () => Promise<boolean>) => Promise<void>) {}

  /** Only new records: a replayed request is answered already, or shown again by `reopen` or the agent's next `wait`. */
  follow(threadId: string, record: Asked): void {
    const id = sessionOf(record);
    if (id) this.askGpu(threadId, id);
  }

  /** Elastic Machines V1 resize card (`sandbox_resize_request` from Core; fetched from website so agent cannot forge it). */
  followResize(threadId: string, record: Asked): void {
    const id = sessionOf(record), api = this.resizeWebsite;
    if (id && api) this.ask(threadId, id, api, RESIZE_RENDERER_ID, resizeApprovalSchema, ({ payload }, approve) =>
      api({ decide: { id, approve, target_vcpus: payload.target_vcpus, target_memory_mib: payload.target_memory_mib, target_disk_gb: payload.target_disk_gb } }));
  }

  /** A card from the website's reply to this server's own call: Local threads, and a click on a GPU offer
   *  (gpu-offer.ts). No agent waits for that click's GPU, so `approved` moves the job there. */
  show(threadId: string, approval: unknown, approved?: Approved): void {
    const { data } = approvalSchema.safeParse(approval);
    if (data) this.askGpu(threadId, data.id, data, approved);
  }

  /** After an app restart: the cards that quitting or a crash closed, if the website says they still wait. */
  reopen(): void {
    const { pluginId, statusReason, createdAt } = pendingInteractions;
    const closed = this.deps.db?.select().from(pendingInteractions)
      .where(and(eq(pluginId, GPU_PLUGIN_ID), inArray(statusReason, ["plugin-disposed", "server-restarted"]), gt(createdAt, Date.now() - CARD_MS))).all() ?? [];
    for (const row of closed) {
      const record = { data: JSON.parse(row.payload).data, timestamp_ms: row.createdAt };
      if (row.rendererId === RENDERER_ID) this.follow(row.threadId, record);
      else this.followResize(row.threadId, record);
    }
  }

  private askGpu(threadId: string, id: string, first?: Approval, approved?: Approved): void {
    this.ask(threadId, id, this.website, RENDERER_ID, approvalSchema, ({ payload }, approve, volume) =>
      this.website({ decide: { id, approve, max_credits: payload.max_credits, volume } }), first, approved);
  }

  private ask<T extends { id: string; title: string; payload: Record<string, unknown> }>(
    threadId: string, id: string, api: Website, rendererId: string, schema: z.ZodType<T>, decide: Decide<T>, first?: T, approved?: Approved,
  ): void {
    if (!this.deps.pendingInteractions || this.open.has(id)) return;
    const slot = { threadId, controller: new AbortController(), api };
    this.open.set(id, slot);
    this.watch();
    // No card: the session is no longer pending, or isn't this account's.
    const card = async () => z.object({ approval: schema.optional() }).parse(await api({ card: id })).approval;
    void (async () => {
      try {
        let approval = first ?? await card(), error: string | undefined;
        while (approval?.id === id) {
          // A check during the last try may have aborted that card.
          slot.controller = new AbortController();
          // The ID is for `reopen`. A GPU offer's card stays closed: its job may be over.
          const payload = { ...approval.payload, ...(approved ? {} : { id }), ...(error ? { error } : {}) };
          const result = await this.request({ pluginId: GPU_PLUGIN_ID, rendererId, threadId, title: approval.title, payload: payload as never, timeoutMs: CARD_MS, signal: slot.controller.signal });
          const answer = result.outcome === "submitted"
            ? z.object({ approve: z.boolean(), volume: z.unknown().optional() }).parse(result.value)
            : result.reason === "user" ? { approve: false, volume: undefined } : null;
          if (!answer) return;
          let note: string | undefined;
          try {
            const reply = decide(approval, answer.approve, answer.volume);
            note = z.object({ note: z.string() }).safeParse(await (answer.approve && approved ? approved(reply) : reply)).data?.note;
            approval = undefined;
          } catch (problem) {
            this.deps.logger?.warn({ threadId, err: problem }, "Hardware approval could not be sent");
            error = (problem instanceof Error ? problem.message : String(problem)).slice(0, 300);
            note = `[Cloudroom] ${error}`;
            // Still waiting, or the website can't be reached: the card comes back with the error.
            approval = await card().catch(() => approval);
          }
          if (!approval && note) await this.tellLocal?.(threadId, note, () => this.heard(id, api));
        }
      } catch (error) {
        this.deps.logger?.warn({ threadId, err: error }, "Hardware approval could not be sent");
      } finally {
        this.open.delete(id);
        this.watch();
      }
    })();
  }

  /** An agent whose `room-cli gpu wait` runs hears the answer within seconds. */
  private async heard(id: string, api: Website): Promise<boolean> {
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    return z.object({ heard: z.literal(true) }).safeParse(await api({ card: id, check: true }).catch(() => null)).success;
  }

  /** A thread shows one card at a time, so this one waits while another is open. */
  private async request(...args: Parameters<AppDeps["pendingInteractions"]["requestPluginInteraction"]>) {
    for (;;) {
      try { return await this.deps.pendingInteractions!.requestPluginInteraction(...args); }
      catch (error) { if (!(error instanceof ApiError && error.status === 409)) throw error; }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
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
