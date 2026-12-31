import { z } from "zod";
import type { AppDeps } from "../../types.js";
import type { CloudroomClient, SessionRecord } from "./client.js";
import { HARNESS_NAMES, isCloudProvider } from "./events.js";
import { checkPreviewsNow, helperDevice } from "./previews.js";
import { sandboxThread, type SandboxDirectory } from "./sandboxes.js";
import { binding } from "./store.js";

// When two or more of the user's computers could run a Cloud agent's Mac command, Core asks which one
// (core/src/mac/pick.rs, #232). This shows the Connect plugin's card in the chat and sends the answer back to Core.
const PLUGIN_ID = "connect";
const RENDERER_ID = "computer-pick"; // COMPUTER_PICK_RENDERER_ID in plugins/connect/computer-pick.tsx
const MAC_ACCESS_RENDERER_ID = "mac-access"; // MAC_ACCESS_RENDERER_ID in plugins/connect/computer-pick.tsx
const ACCESS_UNLOCK_RENDERER_ID = "access-unlock"; // Built-in AccessUnlockCard in apps/app
const CARD_MS = 5 * 60_000; // Core waits as long.

const requestSchema = z.discriminatedUnion("state", [
  z.object({
    id: z.string(), state: z.literal("open"), kind: z.string(), command: z.string(), write: z.boolean(),
    computers: z.array(z.object({ id: z.string(), name: z.string().nullable(), os: z.string().nullable() })).min(2).max(20),
  }),
  z.object({ id: z.string(), state: z.literal("closed") }),
]);
const answerSchema = z.object({ computer: z.string().nullable(), remember: z.boolean() });
const macAccessSchema = z.discriminatedUnion("state", [
  z.object({ id: z.string(), state: z.literal("open"), kind: z.string(), command: z.string(), write: z.boolean() }),
  z.object({ id: z.string(), state: z.literal("closed") }),
]);
const accessUnlockSchema = z.discriminatedUnion("state", [
  z.object({
    id: z.string(),
    state: z.literal("open"),
    action: z.string(),
    detail: z.string().nullable().optional(),
    kind: z.string().optional(),
    write: z.boolean().optional(),
  }),
  z.object({ id: z.string(), state: z.literal("closed") }),
]);
const macAccessAnswerSchema = z.object({ allowed: z.boolean() });

type Deps = Partial<Pick<AppDeps, "pendingInteractions" | "logger" | "db">> & Pick<AppDeps, "config">;
type MacGrant = Pick<SandboxDirectory, "sandboxReach" | "allowMac" | "unlockAccess"> & Partial<Pick<SandboxDirectory, "invalidateReach">>;

export class ComputerPicks {
  private readonly open = new Map<string, AbortController>();
  constructor(
    private readonly deps: Deps,
    private readonly agentOf: (threadId: string) => string | undefined,
    private readonly mac?: MacGrant,
    /** Syncs the thread list and detaches a shared-sandbox parent weaker than the thread's new access (#5045). */
    private readonly afterGrant?: (sandbox: string, sync?: boolean) => Promise<void>,
  ) {}

  private agentName(threadId: string): string {
    // Every Cloud agent by name (#3539), with the card's shorter "Claude". Looked up here, not at load, as events.js is in an import cycle with this file.
    const provider = this.agentOf(threadId);
    return provider === "claude-code" ? "Claude" : isCloudProvider(provider) ? HARNESS_NAMES[provider] : "The agent";
  }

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
        const agent = this.agentName(threadId);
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

  /** Shows an inline card when an interactive Cloud loop thread hits NO_MAC, granting thread-only Mac access on click. */
  followMacAccess(client: CloudroomClient, threadId: string, record: SessionRecord): void {
    const parsed = macAccessSchema.safeParse(record.data);
    if (!parsed.success) return;
    const request = parsed.data;
    this.open.get(request.id)?.abort();
    if (request.state === "closed") return;
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > CARD_MS) return;
    const controller = new AbortController();
    this.open.set(request.id, controller);
    void (async () => {
      const deny = () => client.answerMacAccess(record.session_id, request.id, false).catch(() => {});
      try {
        const interactions = this.deps.pendingInteractions;
        const sandbox = this.deps.db ? sandboxThread(binding(this.deps.db, threadId)?.coreUrl ?? "") : null;
        if (!interactions || !this.mac || !sandbox) {
          await deny();
          return;
        }
        const reach = await this.mac.sandboxReach(sandbox).catch(() => undefined);
        if (controller.signal.aborted) return;
        // Named Cloud environments, security scans, unconfirmed rows, and already-allowed sandboxes never show a card.
        if (!reach || reach.environment || reach.allowMac || reach.keys?.some((key) => /^(scan|exp):/.test(key))) {
          await deny();
          return;
        }
        const agent = this.agentName(threadId);
        const result = await interactions.requestPluginInteraction({
          pluginId: PLUGIN_ID, rendererId: MAC_ACCESS_RENDERER_ID, threadId,
          title: `Allow ${agent} to access this computer?`,
          payload: { agent, kind: request.kind, command: request.command, write: request.write },
          timeoutMs: CARD_MS, signal: controller.signal,
        });
        if (result.outcome === "submitted") {
          const { allowed } = macAccessAnswerSchema.parse(result.value);
          if (allowed) {
            try {
              await this.mac.allowMac(sandbox);
              // The website moves it to the top level if a parent lacks its new access; this app follows and also
              // detaches a parent sharing a weaker sandbox before Core hears (#5045).
              await this.afterGrant?.(sandbox).catch(() => {});
              await checkPreviewsNow(this.deps).catch(() => {});
            } catch (error) {
              this.deps.logger?.warn({ threadId, err: error }, "Thread Mac access could not be saved");
              await deny();
              return;
            }
          }
          await client.answerMacAccess(record.session_id, request.id, allowed);
        } else if (result.reason === "user") {
          await deny();
        }
      } catch (error) {
        this.deps.logger?.warn({ threadId, err: error }, "Thread Mac access request could not be shown or answered");
        if (!controller.signal.aborted) await deny();
      } finally {
        if (this.open.get(request.id) === controller) this.open.delete(request.id);
      }
    })();
  }

  /** Shows an inline card when an interactive Cloud loop thread hits a restricted action, upgrading that thread to full access on click. */
  followAccessUnlock(client: CloudroomClient, threadId: string, record: SessionRecord): void {
    const parsed = accessUnlockSchema.safeParse(record.data);
    if (!parsed.success) return;
    const request = parsed.data;
    this.open.get(request.id)?.abort();
    if (request.state === "closed") {
      const closedSandbox = this.deps.db ? sandboxThread(binding(this.deps.db, threadId)?.coreUrl ?? "") : null;
      if (closedSandbox) {
        this.mac?.invalidateReach?.(closedSandbox);
        void this.afterGrant?.(closedSandbox, false).catch(() => {});
      }
      return;
    }
    if (record.timestamp_ms && Date.now() - record.timestamp_ms > CARD_MS) return;
    const controller = new AbortController();
    this.open.set(request.id, controller);
    void (async () => {
      const deny = () => client.answerAccessUnlock(record.session_id, request.id, false).catch(() => {});
      try {
        const interactions = this.deps.pendingInteractions;
        const sandbox = this.deps.db ? sandboxThread(binding(this.deps.db, threadId)?.coreUrl ?? "") : null;
        if (!interactions || !this.mac || !sandbox) return;
        const reach = await this.mac.sandboxReach(sandbox, true).catch(() => undefined);
        if (controller.signal.aborted || !reach) return;
        // Named Cloud environments and security scans never show an unlock card.
        if (reach.environment || reach.keys?.some((key) => /^(scan|exp):/.test(key))) {
          await deny();
          return;
        }
        // Already unlocked (e.g. from another device): sync/detach any weaker parent before letting Core retry.
        if (reach.keys === null && reach.allowMac) {
          await this.afterGrant?.(sandbox).catch(() => {});
          await client.answerAccessUnlock(record.session_id, request.id, true);
          return;
        }
        // Read-only scans (`excludeGitlab`) and other non-unlockable sandboxes never show an unlock card.
        if (reach.unlockable === false) {
          await deny();
          return;
        }
        const agent = this.agentName(threadId);
        const result = await interactions.requestPluginInteraction({
          pluginId: PLUGIN_ID, rendererId: ACCESS_UNLOCK_RENDERER_ID, threadId,
          title: "Unlock full access for this thread?",
          payload: {
            agent,
            action: request.action,
            detail: request.detail ?? null,
            ...(request.kind ? { kind: request.kind } : {}),
            ...(typeof request.write === "boolean" ? { write: request.write } : {}),
          },
          timeoutMs: CARD_MS, signal: controller.signal,
        });
        if (result.outcome === "submitted") {
          const { allowed } = macAccessAnswerSchema.parse(result.value);
          if (allowed) {
            try {
              await this.mac.unlockAccess(sandbox);
              await this.afterGrant?.(sandbox).catch(() => {});
              await checkPreviewsNow(this.deps).catch(() => {});
            } catch (error) {
              this.deps.logger?.warn({ threadId, err: error }, "Thread full access could not be saved");
              await deny();
              return;
            }
          }
          await client.answerAccessUnlock(record.session_id, request.id, allowed);
        } else if (result.reason === "user") {
          await deny();
        }
      } catch (error) {
        this.deps.logger?.warn({ threadId, err: error }, "Thread access unlock request could not be shown or answered");
      } finally {
        if (this.open.get(request.id) === controller) this.open.delete(request.id);
      }
    })();
  }
}
