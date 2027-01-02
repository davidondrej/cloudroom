import { readRegularFile } from "@cloudroom/config/chat-file-copies";
import { COMPUTER, DIRECTOR_PLUGIN_ID, DIRECTOR_TELEPORT_MESSAGE, isStoredFile, maskStoredShellEnvValues, serviceTierSchema } from "@cloudroom/domain";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  like,
  ne,
  sql,
} from "drizzle-orm";
import {
  cloudroomThreads,
  cloudroomCommands,
  events,
  getAppSettings,
  getEnvironment,
  getProject,
  getThread,
  getThreadSpeed,
  isGuestQueuedMessage,
  listNonDeletedChildThreads,
  listQueuedThreadMessages,
  queuedThreadMessages,
  threadHasProviderSession,
  threads,
} from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import type { PromptInput, Thread } from "@cloudroom/domain";
import { isLocalProviderId } from "@cloudroom/process-utils/local-models";
import { HOST_ARTIFACT_MAX_BYTES } from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import { workspaceContextFromPath } from "../environments/workspace-command-target.js";
import {
  restoreParkedWorktree,
  startTeleportedWorktreeWait,
} from "../environments/environment-engine.js";
import {
  getLastExecutionOptions,
  getLastProviderThreadId,
} from "../threads/thread-events.js";
import {
  loadMergedJournalEventRows,
  rehydrateThreadJournalToSqlite,
} from "../threads/history-timeline.js";
import { pendingImportFork } from "../threads/thread-fork-history.js";
import { stopThreadForCurrentState } from "../threads/thread-lifecycle.js";
import { settleDanglingBackgroundTasksForStoppedThreadInTransaction } from "../threads/background-task-reconciliation.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { resolveThreadRuntimeCommandConfig } from "../threads/thread-runtime-config.js";
import { cloudroomSystemPrompt } from "../threads/custom-instructions.js";
import { withPluginContext } from "../plugins/plugin-mentions.js";
import { cloudPromptLimit, cloudroom, promptPayload } from "./commands.js";
import { clonePlace, cloudFolder, homeFolder, planProjectCopy, projectRepository, workspaceId } from "./project-copy.js";
import { capabilitiesSchema, coreModel, harnessProfile, refuseExperiment, telemetryErrorCode } from "./protocol.js";
import { SANDBOX_PREFIX } from "./sandboxes.js";
import { scrub } from "./setup-telemetry.js";
import {
  CloudroomError,
  type CloudroomClient,
  type TeleportManifest,
  type TeleportStatus,
} from "./client.js";
import {
  binding,
  command,
  pendingTeleports,
  saveBinding,
  saveTeleportProgress,
  teleportFailure,
  teleportProgress,
  TIMED_OUT,
  type TeleportProgress,
} from "./store.js";

interface State {
  id: string;
  threadId: string;
  hostId: string;
  environmentId: string;
  workspacePath: string;
  sessions: {
    threadId: string;
    nativeId: string;
    harness: Harness;
    environmentId: string;
    optional?: boolean;
  }[];
  attachments: string[];
  queuedIds: string[];
  queued: TeleportManifest["queued"];
  model: string;
  sourceModel?: string;
  reasoning: string;
  serviceTier: string;
  manifest?: TeleportManifest;
  queuedDisplay?: PromptInput[][];
  retryRequestId?: string;
  cancelRequested?: boolean;
  stopped?: boolean;
  activationRequested?: boolean;
  /** Every moved session looked idle when Teleport took it: a hint only, so the handoff warns against redoing work (#1394). */
  idle?: boolean;
}
// GUI provider ID → cloud core harness ID.
const HARNESSES = {
  codex: "codex",
  pi: "pi",
  "claude-code": "claude-code",
  "acp-cursor": "cursor",
  "acp-opencode": "opencode",
  "acp-antigravity": "antigravity",
  "acp-grok": "grok",
} as const;
type Harness = (typeof HARNESSES)[keyof typeof HARNESSES];
function harnessOf(providerId: string): Harness | undefined {
  return HARNESSES[providerId as keyof typeof HARNESSES];
}
export function assertTeleportAllowed(thread: Thread | null): void {
  if (thread?.originPluginId === DIRECTOR_PLUGIN_ID)
    throw new ApiError(409, "teleport_unavailable", DIRECTOR_TELEPORT_MESSAGE);
  refuseExperiment(thread);
}

// Core assigns new IDs to this queue, which would lose the guest mark and release held messages.
function checkGuestQueue(rows: readonly { id: string }[]): void {
  if (rows.some((row) => isGuestQueuedMessage(row.id)))
    throw new ApiError(409, "teleport_queue_guest", "Send or remove queued messages from teammates before moving back to Cloud.");
}

const blocksTeleport = (deps: AppDeps, child: Thread) =>
  child.executionTarget === "cloud" &&
  !child.archivedAt &&
  binding(deps.db, child.id)?.coreUrl !== SANDBOX_PREFIX + child.id;
const openCloudChild = (child: { id: string; title: string | null }) =>
  new ApiError(
    409,
    "teleport_unavailable",
    `Teleport can't move a thread with an open Cloud child on the same cloud machine. Archive ${child.title ?? child.id} first, or keep this thread Local.`,
  );
// Session text: the cloud agent starts only after these files arrive.
const TEXT = ["native", "lineage", "context"];
const HISTORY_LIMIT = 64 * 1024 * 1024;
const HOST_MESSAGE_LIMIT = 96 * 1024 * 1024;
const HERE = process.platform === "win32" ? "PC" : COMPUTER;
const services = new WeakMap<AppDeps["db"], Teleport>();
export function teleports(deps: AppDeps): Teleport {
  let service = services.get(deps.db);
  if (!service) {
    service = new Teleport(deps);
    services.set(deps.db, service);
  }
  return service;
}

// A custom Pi provider can point to a server that stays on the user’s network.
const localNetworks = [
  ["0.0.0.0", 32], ["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["169.254.0.0", 16],
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10],
] as const;
const localAddresses = new BlockList();
for (const [address, prefix] of localNetworks)
  localAddresses.addSubnet(address, prefix, address.includes(":") ? "ipv6" : "ipv4");

async function localPiEndpoint(provider: string) {
  if (provider === "uncensored" || provider === "cloudroom") return false; // The sandbox supplies these providers itself.
  const home = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  const file = await readRegularFile(join(home, "models.json"), 4 * 1024 * 1024);
  if (!file) return false;
  let host;
  try {
    const url = JSON.parse(file.toString())?.providers?.[provider]?.baseUrl;
    if (typeof url !== "string") return false;
    host = new URL(url).hostname.replace(/^\[|\]$|\.$/gu, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const addresses = await Promise.race([
    lookup(host, { all: true }).catch(() => []),
    delay(2000, [], { ref: false }),
  ]);
  return addresses.some(({ address, family }) => localAddresses.check(address, family === 6 ? "ipv6" : "ipv4"));
}

// Path segments Core refuses (EXCLUDED in core/src/sync/files.py).
const CORE_EXCLUDED = new Set([".git", "node_modules", ".cache", "__pycache__", ".venv", "venv", ".next", ".turbo", ".pnpm-store", "target", ".DS_Store", ".cloudroom-imported"]);

/** A project in a subfolder of its repo (#626): its mentioned files go under that subfolder in a Cloud clone, stay as they
 *  are in a whole-folder upload, and are left out while the Cloud folder is empty, since this Teleport's copy then brings
 *  every untracked file, wherever its clone lands. A subfolder Core refuses leaves them here, listed as unavailable. */
async function mentionedFiles<File extends { kind: string; path: string }>(deps: AppDeps, client: CloudroomClient, projectId: string, folder: string, captured: File[], unavailable: string[] = []): Promise<{ files: File[]; omitted: string[] }> {
  const omitted = [...unavailable];
  const place = await clonePlace(folder, await projectRepository(deps, projectId, folder));
  const holds = place && (await cloudFolder(client, workspaceId(projectId)).catch(() => null))?.holds;
  if (!place || holds === "files") return { files: captured, omitted };
  const refused = place.prefix.split("/").some((part) => CORE_EXCLUDED.has(part) || part.startsWith(".cloudroom-sync-"));
  const files = captured.flatMap((file) => {
    if (file.kind !== "project") return [file];
    if (holds !== "git") return [];
    if (!refused) return [{ ...file, path: place.prefix + file.path }];
    omitted.push(file.path);
    return [];
  });
  return { files, omitted };
}

class Teleport {
  private readonly active = new Map<string, Promise<void>>();
  // Checks running in this process. Recovery only drops checks a restart interrupted.
  private readonly checking = new Set<string>();
  private readonly steps = new Map<string, string>();
  constructor(private readonly deps: AppDeps) {}
  private report(
    threadId: string,
    outcome: "ok" | "failed" | "cancelled",
    info: { id?: string; step?: string; error?: unknown; startedAt?: number } = {},
  ) {
    const provider = getThread(this.deps.db, threadId)?.providerId ?? "unknown";
    const started = info.startedAt ?? (info.id ? command(this.deps.db, info.id)?.createdAt : undefined);
    const ms = started ? Math.max(0, Date.now() - started) : undefined;
    const code = outcome === "failed" ? telemetryErrorCode(info.error) : null;
    const message = info.error instanceof Error ? info.error.message : info.error ? String(info.error) : null;
    if (outcome === "ok") {
      this.deps.logger.info({ threadId, transferId: info.id, direction: "to_cloud", provider, ms }, "Teleport to Cloud completed");
    } else {
      this.deps.logger.warn({ threadId, transferId: info.id, direction: "to_cloud", provider, outcome, step: info.step, code, ms, error: message }, "Teleport to Cloud ended");
    }
    this.deps.telemetry.capture({
      name: "teleport",
      properties: {
        direction: "to_cloud",
        provider,
        outcome,
        step: outcome === "ok" ? null : (info.step ?? null),
        code,
        ...(ms !== undefined ? { ms } : {}),
        error_message: outcome === "ok" ? null : scrub(message),
      },
    });
  }
  private save(state: State): void {
    this.deps.db
      .update(cloudroomCommands)
      .set({ input: JSON.stringify(state) })
      .where(eq(cloudroomCommands.id, state.id))
      .run();
  }
  private load(id: string): State {
    const row = this.deps.db
      .select({ input: cloudroomCommands.input })
      .from(cloudroomCommands)
      .where(eq(cloudroomCommands.id, id))
      .get();
    if (!row)
      throw new Error(
        "Saved transfer is unavailable; local execution remains blocked.",
      );
    return JSON.parse(row.input) as State;
  }
  private notify(threadId: string) {
    this.deps.hub.notifyThread(threadId, ["status-changed"]);
    const projectId = getThread(this.deps.db, threadId)?.projectId;
    if (projectId) this.deps.hub.notifyProject(projectId, ["threads-changed"]);
  }
  private progress(state: State, values: Partial<TeleportProgress>) {
    const previous = teleportProgress(this.deps.db, state.threadId);
    if (
      previous?.id !== state.id ||
      ["cancelled", "cancelling"].includes(previous.phase)
    )
      return;
    const progress: TeleportProgress = { ...previous, ...values };
    saveTeleportProgress(this.deps.db, state.threadId, progress);
    this.notify(state.threadId);
  }
  private async preflight(
    threadId: string,
    providerId: string,
    execution: { model: string; reasoning: string; serviceTier: string },
    retry = false,
  ) {
    const harness = harnessOf(providerId)!;
    const check = async () => {
      const { model, reasoning, serviceTier } = execution;
      const settings = { harness, model, reasoning, service_tier: serviceTier };
      const pi = harness === "pi";
      const named = pi || (harness === "opencode" && model.includes("/"));
      const unavailable = { ok: false, code: "model_unavailable", error: `Cloud ${harness} does not offer ${model}.` } as const;
      const [provider] = model.split("/");
      if (named && isLocalProviderId(provider)) return unavailable;
      if (pi && provider && await localPiEndpoint(provider)) return unavailable;

      const client = await cloudroom(this.deps).teleportClient(threadId);
      if (!named) return client.checkTeleport(settings);
      const capabilities = capabilitiesSchema.parse(await client.capabilities(undefined, { harness }));
      const profile = harnessProfile(capabilities, harness);
      // Core names the missing harness itself.
      if (!profile) return client.checkTeleport(settings);
      if (!pi) {
        // OpenCode keeps its full provider/model ID and can run without a catalog.
        if (profile.models && !profile.models.some((row) => row.model === model)) return unavailable;
        return client.checkTeleport(settings);
      }

      let pick;
      try {
        pick = coreModel(harness, model, capabilities);
      } catch (error) {
        if (error instanceof ApiError) return unavailable;
        throw error;
      }
      if (profile.teleport_provider) return client.checkTeleport({ ...settings, ...pick });
      // Older Cores reject a provider field and check only effort. `/v1/vm/run` can't see the keys saved in
      // Cloud environment settings, so without a catalog the local-provider check above is the only gate.
      if (profile.models && !profile.models.some((row) => row.model === model || (row.model === pick.model && (!pick.provider || profile.provider === pick.provider)))) return unavailable;
      return client.checkTeleport({ ...settings, model: pick.model });
    };
    // The check changes nothing, so a sandbox found asleep at its saved address is woken and checked once more (#1840).
    const result = await check().catch((error: unknown) => {
      // A thread back from Cloud keeps its old sandbox, which an archive since (say, from another device) may have
      // closed. That archive may be deliberate, so it stays: say why instead of "This thread is archived" (#4584).
      if (error instanceof CloudroomError && error.code === "sandbox_archived" && !binding(this.deps.db, threadId))
        throw new ApiError(409, "sandbox_archived", `${retry ? "Retry did not start." : "Teleport did not start; this thread stays local."} Its old Cloud sandbox was archived, so Teleport can't reuse it. Start a new Cloud thread for the next part of the work.`);
      if (!cloudroom(this.deps).forgetTeleportSandbox(threadId, error)) throw error;
      return check();
    });
    if (!result.ok)
      throw new ApiError(
        409,
        result.code === "model_unavailable"
          ? "teleport_model_unavailable"
          : result.code === "login_required"
            ? "teleport_login_required"
            : "teleport_check_failed",
        `${retry ? "Retry did not start." : "Teleport did not start; this thread stays local."} ${result.error}`,
      );
  }
  /** The host refuses a saved conversation over its limit only after local work stopped, so ask it first (#2280). */
  private async nativeSizes(
    threadId: string,
    environment: { id: string; hostId: string; path: string },
    sessions: State["sessions"],
  ) {
    const { files = [] } = await runLiveHostCommand(this.deps, {
      hostId: environment.hostId,
      timeoutMs: 120_000,
      command: {
        type: "thread.teleport",
        action: "size",
        transferId: "check",
        threadId,
        environmentId: environment.id,
        workspaceContext: workspaceContextFromPath({ path: environment.path }),
        sessions,
      },
    });
    const big = files.find((file) => file.size > HOST_ARTIFACT_MAX_BYTES);
    if (big)
      throw new ApiError(
        409,
        "teleport_history_size",
        `${big.kind === "lineage" ? "The chat this Codex thread was forked from" : `${getThread(this.deps.db, big.path)?.title ?? big.path}'s saved conversation`} is ${Math.ceil(big.size / 1024 / 1024)} MB; Teleport carries at most ${HOST_ARTIFACT_MAX_BYTES / 1024 / 1024} MB per conversation. Nothing was stopped. Start a new Cloud thread for the next part of the work.`,
      );
  }
  async begin(
    threadId: string,
    choice?: { model: string; reasoning: string },
  ): Promise<TeleportProgress> {
    const startedAt = Date.now();
    try {
      return await this.start(threadId, choice);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.report(threadId, "failed", { step: "preflight", error, startedAt });
      if (error instanceof ApiError) throw error;
      // Cloud and network errors would otherwise reach the user as "Internal server error".
      throw new ApiError(
        409,
        "teleport_check_failed",
        `Teleport did not start; this thread stays local. ${message}`,
      );
    }
  }
  private validate(
    threadId: string,
    choice?: { model: string; reasoning: string },
  ) {
    const thread = getThread(this.deps.db, threadId);
    assertTeleportAllowed(thread);
    const environment = thread?.environmentId
      ? getEnvironment(this.deps.db, thread.environmentId)
      : null;
    if (thread?.executionTarget === "cloud" && !thread.archivedAt && !thread.deletedAt)
      throw new ApiError(409, "teleport_unavailable", "This thread is already in Cloud.");
    if (
      !thread ||
      thread.executionTarget === "cloud" ||
      thread.parentThreadId ||
      thread.archivedAt ||
      thread.deletedAt ||
      !environment?.path
    )
      throw new ApiError(
        409,
        "teleport_unavailable",
        "Teleport requires a local parent thread with a workspace.",
      );
    // Its files would be other projects' files and secrets, so none could go (#1120), and the agent would have nothing.
    if (homeFolder(environment.path))
      throw new ApiError(
        409,
        "teleport_unavailable",
        `This thread's folder, ${environment.path}, is a home folder or holds one, so it would carry other projects' files and secrets to the cloud. Open a project folder instead, then Teleport.`,
      );
    // Cursor goes to Local but not back yet (ADR 0260), so say so instead of only listing the others (#4395).
    if (!harnessOf(thread.providerId) || thread.providerId === "acp-cursor")
      throw new ApiError(
        409,
        "teleport_unavailable",
        thread.providerId === "acp-cursor"
          ? `Cursor threads can't Teleport to Cloud yet, so this thread stays on this ${HERE}. Start a new Cloud thread to keep working in Cloud.`
          : "Teleport supports Codex, Pi, Claude Code, Grok Build, opencode, and Antigravity.",
      );
    const all = [thread];
    for (let i = 0; i < all.length; i++)
      for (const child of listNonDeletedChildThreads(this.deps.db, {
        parentThreadId: all[i]!.id,
      })) {
        if (child.executionTarget !== "cloud") all.push(child);
        else if (blocksTeleport(this.deps, child)) throw openCloudChild(child);
      }
    // Restore migrated Local history journals into SQLite so model lookup, size check, goals, and children see complete history.
    for (const source of all) {
      if (
        this.deps.historyStore?.hasHistory(source.id) &&
        !rehydrateThreadJournalToSqlite(
          this.deps.db,
          source.id,
          this.deps.historyStore,
        )
      ) {
        throw new ApiError(
          409,
          "teleport_unavailable",
          `Local history journal for ${source.title ?? source.id} could not be verified. Nothing was transferred or deleted.`,
        );
      }
    }
    // Archived children the agent ever worked in: any item besides the user's own messages, in one read.
    const archived = all.flatMap((source) =>
      source.archivedAt ? [source.id] : [],
    );
    const worked = new Set(
      archived.length
        ? this.deps.db
            .select({ id: threads.id })
            .from(threads)
            .where(
              and(
                inArray(threads.id, archived),
                // EXISTS stops at each child's first item instead of reading its whole history.
                exists(
                  this.deps.db
                    .select({ one: sql`1` })
                    .from(events)
                    .where(
                      and(
                        eq(events.threadId, threads.id),
                        inArray(events.type, [
                          "item/started",
                          "item/completed",
                        ]),
                        ne(events.itemKind, "userMessage"),
                      ),
                    ),
                ),
              ),
            )
            .all()
            .map((row) => row.id)
        : [],
    );
    const sessions = all.flatMap((source) => {
      const env = source.environmentId
        ? getEnvironment(this.deps.db, source.environmentId)
        : null;
      const nativeId = getLastProviderThreadId(this.deps, source.id);
      if (
        env?.hostId === environment.hostId &&
        (env.path || source.archivedAt) &&
        nativeId &&
        harnessOf(source.providerId)
      )
        return [
          {
            threadId: source.id,
            nativeId,
            harness: harnessOf(source.providerId)!,
            environmentId: env.id,
            // An archived child that never started may have saved no conversation; the host then leaves it out (#1767).
            ...(source.archivedAt && !worked.has(source.id)
              ? { optional: true }
              : {}),
          },
        ];
      if (source.id !== thread.id && source.archivedAt) return [];
      // Name the prerequisite that failed; archived children are left out, so archiving is a child's way past it (#2248).
      const name = source.title ?? source.id;
      throw new ApiError(
        409,
        "teleport_unavailable",
        env && env.hostId !== environment.hostId
          ? `${name} runs on another computer, so Teleport can't take its conversation from this ${HERE}. Archive it to leave it out, then Teleport.`
          : !harnessOf(source.providerId)
            ? `${name} runs an agent Teleport can't take; it supports Codex, Pi, Claude Code, Grok Build, Cursor, opencode, and Antigravity. Archive it to leave it out, then Teleport.`
            : !env?.path
              ? `${name} has no workspace folder on this ${HERE} yet. Open its workspace or archive it to leave it out, then Teleport.`
              : !nativeId && pendingImportFork(this.deps.db, source.id)
                ? `Send ${source.title ?? "this imported chat"} a message first, then Teleport.`
                : !nativeId && threadHasProviderSession(this.deps.db, source.id)
                  ? // A switch or context clear starts a new session; the old chat stays but can't be carried (#4401).
                    `${name}'s agent was switched or its context cleared, so its new session has nothing saved yet. Send it a message first${source.id === thread.id ? "" : ", or archive it to leave it out"}, then Teleport.`
                  : `${name} has no saved conversation on this ${HERE} yet. Send it a message first${source.id === thread.id ? "" : ", or archive it to leave it out"}, then Teleport.`,
      );
    });
    const last = getLastExecutionOptions(this.deps, threadId);
    if (!last?.model)
      throw new ApiError(
        409,
        "teleport_unavailable",
        "The thread has no saved model selection.",
      );
    const execution = {
      model: choice?.model ?? last.model,
      reasoning: choice?.reasoning ?? last.reasoningLevel ?? "none",
      serviceTier: getThreadSpeed(this.deps.db, threadId) ?? last.serviceTier ?? "default",
    };
    const queuedRows = sessions.flatMap((source) =>
      listQueuedThreadMessages(this.deps.db, source.threadId),
    );
    checkGuestQueue(queuedRows);
    if (queuedRows.some((row) => row.model !== last.model))
      throw new ApiError(
        409,
        "teleport_queue_model",
        "A queued message selects a different model. Align the queued models first; Cloud keeps one model per thread.",
      );
    if (binding(this.deps.db, threadId))
      throw new ApiError(
        409,
        "teleport_in_progress",
        "This thread already has cloud ownership metadata.",
      );
    const historyBytes =
      (this.deps.db
        .select({
          bytes: sql<number>`sum(octet_length(${events.data}) + octet_length(${events.type}) + 40)`,
        })
        .from(events)
        .where(
          inArray(
            events.threadId,
            sessions.map((source) => source.threadId),
          ),
        )
        .get()?.bytes ?? 0) +
      sessions.length * 64 * 1024 +
      queuedRows.reduce((sum, row) => sum + Buffer.byteLength(row.content), 0);
    if (historyBytes > HISTORY_LIMIT)
      throw new ApiError(
        409,
        "teleport_history_size",
        `This chat's history${all.length > 1 ? " with its children" : ""} is ${Math.ceil(historyBytes / 1024 / 1024)} MB; Teleport carries at most ${HISTORY_LIMIT / 1024 / 1024} MB. Nothing was stopped. Start a new Cloud thread for the next part of the work.`,
      );
    return {
      thread,
      environment: { ...environment, path: environment.path },
      all,
      sessions,
      last,
      execution,
      queuedRows,
    };
  }
  async check(
    threadId: string,
    choice?: { model: string; reasoning: string },
  ): Promise<{ model: string; reasoning: string; warnings: string[] }> {
    const existing = teleportProgress(this.deps.db, threadId);
    if (existing && !["cancelled", "complete"].includes(existing.phase))
      throw new ApiError(409, "teleport_in_progress", teleportFailure(this.deps.db, threadId, existing) ?? "Teleport is already running for this thread.");
    const { thread, environment, all, sessions, execution } = this.validate(
      threadId,
      choice,
    );
    try {
      // Sizes first: a refusal here should not wake a Cloud sandbox.
      await this.nativeSizes(thread.id, environment, sessions);
      await this.preflight(thread.id, thread.providerId, execution);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(409, "teleport_check_failed", `Teleport would not start. ${error instanceof Error ? error.message : String(error)}`);
    }
    const sharing = this.deps.db
      .select({ id: threads.id })
      .from(threads)
      .where(and(eq(threads.environmentId, environment.id), isNull(threads.archivedAt), isNull(threads.deletedAt)))
      .all()
      .filter((other) => !all.some((source) => source.id === other.id)).length;
    const warnings = [
      // Only the parent moves; children stop and stay, and their history goes with it (docs/scopes/teleport.md, #2248).
      ...(sessions.length > 1
        ? [
            `${sessions.length - 1} child thread(s) stop and stay on this ${HERE}; their history goes to Cloud with this thread.`,
          ]
        : []),
      ...(sharing
        ? [
            `${sharing} other open thread(s) use this folder; they stay on this ${HERE}.`,
          ]
        : []),
    ];
    return { model: execution.model, reasoning: execution.reasoning, warnings };
  }
  private async start(
    threadId: string,
    choice?: { model: string; reasoning: string },
  ): Promise<TeleportProgress> {
    const existing = teleportProgress(this.deps.db, threadId);
    if (existing && existing.phase !== "cancelled") {
      assertTeleportAllowed(getThread(this.deps.db, threadId));
      if (existing.owner !== threadId)
        throw new ApiError(
          409,
          "teleport_in_progress",
          "This child belongs to its parent's Teleport transfer.",
        );
      if (existing.phase === "checking")
        throw new ApiError(
          409,
          "teleport_in_progress",
          "Teleport is already starting.",
        );
      if (existing.phase === "complete") return existing;
      if (existing.phase === "error") {
        const saved = this.load(existing.id);
        await this.preflight(
          threadId,
          getThread(this.deps.db, threadId)!.providerId,
          saved,
          true,
        );
        if (existing.cloudStarted)
          this.save({ ...saved, retryRequestId: randomUUID() });
        saveTeleportProgress(this.deps.db, threadId, {
          ...existing,
          phase: existing.cloudStarted ? "running" : "stopping",
          error: undefined,
        });
      }
      this.launch(threadId, existing.id);
      return teleportProgress(this.deps.db, threadId)!;
    }
    if (this.active.has(threadId))
      throw new ApiError(
        409,
        "teleport_cancelling",
        "Cancellation is finishing. Retry Teleport once it settles.",
      );
    const { thread, environment, all, sessions, last, execution, queuedRows } =
      this.validate(threadId, choice);
    const id = randomUUID();
    saveTeleportProgress(this.deps.db, threadId, {
      id,
      owner: threadId,
      phase: "checking",
      completed: 0,
      total: 0,
    });
    this.notify(threadId);
    this.checking.add(id);
    try {
      // A parked worktree holds the files Teleport carries: bring it back first.
      for (const source of all)
        if (source.archivedAt === null && source.environmentId !== null)
          await restoreParkedWorktree(
            this.deps,
            source.id,
            source.environmentId,
          );
      // Sizes first: a refusal here should not wake a Cloud sandbox.
      await this.nativeSizes(thread.id, environment, sessions);
      await this.preflight(thread.id, thread.providerId, execution);
    } catch (error) {
      this.dropChecking(threadId, id);
      throw error;
    } finally {
      this.checking.delete(id);
    }
    const checked = teleportProgress(this.deps.db, threadId)!;
    // Only the user's own Cancel ends a check quietly; anything else says why.
    if (checked.id === id && checked.error)
      throw new ApiError(
        409,
        "teleport_interrupted",
        `Teleport did not start; this thread stays local. ${checked.error}`,
      );
    if (checked.id !== id || checked.phase !== "checking") return checked;
    const lateChild = all
      .flatMap((source) =>
        listNonDeletedChildThreads(this.deps.db, { parentThreadId: source.id }),
      )
      .find((child) => blocksTeleport(this.deps, child));
    if (lateChild) {
      this.dropChecking(threadId, id);
      throw openCloudChild(lateChild);
    }
    const queued = queuedRows.map((row) => {
      const content = JSON.parse(row.content) as {
        type: string;
        text?: string;
        path?: string;
      }[];
      return {
        text: content
          .map((part) =>
            part.type === "text"
              ? (part.text ?? "")
              : `[Attachment uploading separately: ${part.path ?? "file"}]`,
          )
          .join("\n"),
        reasoning: row.reasoningLevel,
        service_tier: row.serviceTier,
      };
    });
    const attachments = new Set<string>();
    for (const source of all) {
      const rows = this.deps.db
        .select({ data: events.data })
        .from(events)
        .where(
          and(
            eq(events.threadId, source.id),
            eq(events.type, "client/turn/requested"),
          ),
        )
        .orderBy(asc(events.sequence))
        .all();
      for (const input of [
        ...rows.map((row) => JSON.parse(row.data).input),
        ...queuedRows
          .filter((row) => row.threadId === source.id)
          .map((row) => JSON.parse(row.content)),
      ]) {
        if (!Array.isArray(input)) continue;
        for (const part of input)
          if (
            ["localImage", "localFile"].includes(part.type) &&
            typeof part.path === "string" &&
            !isStoredFile(part)
          )
            attachments.add(
              isAbsolute(part.path)
                ? part.path
                : join(
                    this.deps.config.dataDir,
                    "attachments",
                    source.projectId,
                    part.path,
                  ),
            );
      }
    }
    const state: State = {
      id,
      threadId,
      hostId: environment.hostId,
      environmentId: environment.id,
      workspacePath: environment.path,
      sessions,
      attachments: [...attachments],
      queuedIds: queuedRows.map((row) => row.id),
      queued,
      ...execution,
      ...(execution.model !== last.model ? { sourceModel: last.model } : {}),
      // Read with no await before the transaction below blocks local sends.
      idle: sessions.every((source) => getThread(this.deps.db, source.threadId)?.status === "idle"),
    };
    this.deps.db.transaction((tx) => {
      tx.insert(cloudroomThreads)
        .values({
          threadId,
          coreUrl: cloudroom(this.deps).teleportUrl(threadId),
          startRequestId: `teleport_${state.id}`,
          model: state.model,
          reasoning: state.reasoning,
        })
        .run();
      tx.insert(cloudroomCommands)
        .values({
          id: state.id,
          threadId,
          command: "teleport",
          input: JSON.stringify(state),
          state: "transferring",
          createdAt: Date.now(),
        })
        .run();
      for (const source of sessions)
        saveTeleportProgress(tx, source.threadId, {
          id: state.id,
          owner: threadId,
          phase: "stopping",
          completed: 0,
          total: 0,
        });
    });
    this.notify(threadId);
    this.launch(threadId, state.id);
    return teleportProgress(this.deps.db, threadId)!;
  }
  async cancel(threadId: string): Promise<void> {
    const progress = teleportProgress(this.deps.db, threadId);
    if (!progress || progress.owner !== threadId)
      throw new ApiError(
        409,
        "teleport_unavailable",
        "No parent transfer to cancel.",
      );
    if (progress.phase === "checking")
      return this.dropChecking(threadId, progress.id);
    if (progress.cloudStarted || progress.phase === "complete")
      throw new ApiError(
        409,
        "teleport_running",
        "The cloud agent has started. Use Stop.",
      );
    // A failed check saved no transfer. Archive keeps the binding if Cloud may have started.
    if (progress.phase === "cancelled" && !binding(this.deps.db, threadId)) return;
    const state = this.load(progress.id);
    state.cancelRequested = true;
    this.save(state);
    this.progress(state, { phase: "cancelling" });
    if (
      state.stopped &&
      !state.activationRequested &&
      !this.active.has(threadId)
    ) {
      this.finishCancellation(state);
      return;
    }
    this.launch(threadId, state.id);
  }
  /** Stop and Archive always win: end the transfer and release the thread. */
  abandon(threadId: string): void {
    const progress = teleportProgress(this.deps.db, threadId);
    if (
      progress?.owner !== threadId ||
      ["complete", "cancelled"].includes(progress.phase)
    )
      return;
    if (progress.phase === "checking")
      return this.dropChecking(
        threadId,
        progress.id,
        "The thread was stopped or archived during the check.",
      );
    try {
      const state = { ...this.load(progress.id), cancelRequested: true };
      this.save(state);
      // After activation is requested, cloud may own the session. Keep its
      // binding so the run can confirm ownership and stop the cloud agent.
      const cloudMayOwn = Boolean(
        progress.cloudStarted || state.activationRequested,
      );
      this.finishCancellation(state, cloudMayOwn);
      if (cloudMayOwn && !progress.cloudStarted)
        this.launch(threadId, state.id);
    } catch (error) {
      this.deps.logger.warn(
        { threadId, error },
        "Teleport state was unavailable during archive",
      );
      saveTeleportProgress(this.deps.db, threadId, {
        ...progress,
        phase: "cancelled",
      });
      this.notify(threadId);
    }
  }
  private finishCancellation(
    state: State,
    keepBinding = false,
    error?: string,
  ) {
    const previous = teleportProgress(this.deps.db, state.threadId);
    const step = this.steps.get(state.id) ?? previous?.phase;
    this.steps.delete(state.id);
    this.deps.db.transaction((tx) => {
      for (const source of state.sessions) {
        if (teleportProgress(tx, source.threadId)?.id !== state.id) continue;
        saveTeleportProgress(tx, source.threadId, {
          id: state.id,
          owner: state.threadId,
          phase: "cancelled",
          completed: 0,
          total: 0,
          ...(error && source.threadId === state.threadId ? { error } : {}),
        });
      }
      if (!keepBinding)
        tx.delete(cloudroomThreads)
          .where(
            and(
              eq(cloudroomThreads.threadId, state.threadId),
              eq(cloudroomThreads.startRequestId, `teleport_${state.id}`),
            ),
          )
          .run();
    });
    if (previous?.phase !== "cancelled") {
      this.report(state.threadId, "cancelled", { id: state.id, step, error });
    }
    this.notify(state.threadId);
  }
  recover(): void {
    for (const { threadId, progress } of pendingTeleports(this.deps.db))
      if (progress.phase === "error") {
        saveTeleportProgress(this.deps.db, threadId, { ...progress, phase: progress.cloudStarted ? "running" : "uploading", error: undefined });
        this.notify(threadId);
        this.launch(threadId, progress.id);
      } else if (progress.phase !== "checking") this.launch(threadId, progress.id);
      else if (!this.checking.has(progress.id))
        this.dropChecking(
          threadId,
          progress.id,
          "The app restarted during the check.",
        );
  }
  private dropChecking(threadId: string, id: string, reason?: string): void {
    const progress = teleportProgress(this.deps.db, threadId);
    if (progress?.id !== id || progress.phase !== "checking") return;
    saveTeleportProgress(this.deps.db, threadId, {
      ...progress,
      phase: "cancelled",
      ...(reason ? { error: reason } : {}),
    });
    this.notify(threadId);
  }
  private launch(threadId: string, id: string) {
    if (this.active.has(threadId)) return;
    const work = this.run(id)
      .catch((error) => {
        const progress = teleportProgress(this.deps.db, threadId);
        if (!progress || progress.phase === "cancelled") return;
        // Missing saved state pauses this transfer for good, still blocked, instead of crashing the server (#2046).
        let state: State | undefined;
        try {
          state = this.load(id);
        } catch (missing) {
          error = missing;
        }
        if (
          state?.stopped &&
          state.cancelRequested &&
          !state.activationRequested
        ) {
          this.finishCancellation(state);
          return;
        }
        // Too big to capture fails the same way on every retry. With no manifest Cloud never heard of this transfer,
        // so it ends like a Cancel: the thread works locally again and says why (#2280).
        if (
          state &&
          !state.manifest &&
          !state.activationRequested &&
          !progress.cloudStarted &&
          error instanceof Error &&
          error.message.includes("exceeds the bounded capture size")
        ) {
          this.finishCancellation(
            state,
            false,
            `${error.message.replace(/\.?$/, ".")} This thread stays local; start a new Cloud thread for the next part of the work.`,
          );
          this.deps.logger.warn(
            { threadId, transferId: id, error: error.message },
            "Teleport ended",
          );
          return;
        }
        // A request that timed out is a slow link or a busy Core, never a verdict: every step reuses the transfer's
        // identity, so the recovery loop retries it instead of pausing the transfer behind a Retry button (#751).
        const timedOut = error instanceof DOMException && error.message === TIMED_OUT;
        const transient =
          timedOut ||
          (error instanceof CloudroomError && error.retryable) ||
          (error instanceof ApiError &&
            [
              "host_unavailable",
              "command_timeout",
              "teleport_queue_settling",
              "teleport_source_busy",
            ].includes(error.body.code));
        const message = timedOut
          ? "Cloud is slow to answer. Retrying automatically."
          : error instanceof Error
            ? error.message
            : "Transfer failed; source history is preserved.";
        saveTeleportProgress(this.deps.db, threadId, {
          ...progress,
          phase: transient ? progress.phase : "error",
          error: message.slice(0, 2000),
        });
        if (transient) {
          this.deps.logger.warn(
            { threadId, transferId: id, step: this.steps.get(id) ?? progress.phase, error: message },
            "Teleport retrying",
          );
        } else {
          this.report(threadId, "failed", { id, step: this.steps.get(id) ?? progress.phase, error });
        }
        this.notify(threadId);
      })
      .catch((error: unknown) =>
        this.deps.logger.error(
          { threadId, transferId: id, error },
          "Teleport failure handling failed",
        ),
      )
      .finally(() => {
        this.steps.delete(id);
        this.active.delete(threadId);
      });
    this.active.set(threadId, work);
  }
  private async run(id: string) {
    let state = this.load(id);
    if (!state.stopped) {
      this.steps.set(id, "stop");
      await Promise.all(
        state.sessions.map((source) => {
          const thread = getThread(this.deps.db, source.threadId);
          // An archived child runs nothing; its trace still goes (#1554).
          if (thread?.parentThreadId && thread.archivedAt) return;
          const environment = getEnvironment(
            this.deps.db,
            source.environmentId,
          );
          if (!thread || !environment)
            throw new Error(
              "The local thread or environment disappeared before stopping.",
            );
          return stopThreadForCurrentState(this.deps, thread, environment, {
            requireStopped: true,
            immediate: true,
          });
        }),
      );
      state = { ...this.load(id), stopped: true };
      this.save(state);
    }
    if (state.cancelRequested && !state.activationRequested) {
      this.finishCancellation(state);
      return;
    }
    this.steps.set(id, "capabilities");
    const client = await cloudroom(this.deps).teleportClient(state.threadId);
    const capability = await client.capabilities();
    if (capability.teleport !== true)
      throw new ApiError(
        409,
        "teleport_update",
        "Update the cloud core before using Teleport. The local task is stopped and preserved.",
      );
    if (!state.manifest) {
      this.steps.set(id, "capture");
      const rows = state.sessions.flatMap((source) =>
        this.deps.db
          .select()
          .from(queuedThreadMessages)
          .where(eq(queuedThreadMessages.threadId, source.threadId))
          .orderBy(
            asc(queuedThreadMessages.sortKey),
            asc(queuedThreadMessages.id),
          )
          .all(),
      );
      if (rows.some((row) => row.claimedAt !== null || row.claimToken !== null))
        throw new ApiError(
          503,
          "teleport_queue_settling",
          "Waiting for the stopped local queue to settle. Teleport will retry automatically.",
        );
      checkGuestQueue(rows);
      if (rows.some((row) => row.model !== (state.sourceModel ?? state.model)))
        throw new ApiError(
          409,
          "teleport_queue_model",
          "A queued message selects a different model. Cancel Teleport and align the queued models first; Cloud keeps one model per thread.",
        );
      state.queuedIds = rows.map((row) => row.id);
      state.queuedDisplay = await Promise.all(
        rows.map((row) =>
          withPluginContext(JSON.parse(row.content) as PromptInput[], undefined, row.senderThreadId),
        ),
      );
      state.queued = rows.map((row, index) => {
        const prompt = promptPayload(
          state.queuedDisplay![index]!,
          getThread(this.deps.db, state.threadId)!.providerId,
          true,
          cloudPromptLimit({ long_prompts: capability.long_prompts === true }),
        );
        return {
          text: [
            prompt.text,
            ...prompt.attachments.map(
              (file) => `[Attachment uploading separately: ${file.localPath}]`,
            ),
          ]
            .filter(Boolean)
            .join("\n"),
          reasoning: row.reasoningLevel,
          service_tier: row.serviceTier,
        };
      });
      state.sessions = state.sessions.map((source) => ({
        ...source,
        nativeId:
          getLastProviderThreadId(this.deps, source.threadId) ??
          source.nativeId,
      }));
      const goals = state.sessions.flatMap((source) => {
        const row = this.deps.db
          .select({ type: events.type, data: events.data })
          .from(events)
          .where(
            and(
              eq(events.threadId, source.threadId),
              inArray(events.type, [
                "thread/goal/updated",
                "thread/goal/cleared",
              ]),
            ),
          )
          .orderBy(desc(events.sequence))
          .limit(1)
          .get();
        const goal =
          row?.type === "thread/goal/updated" ? JSON.parse(row.data) : null;
        return goal?.status === "active"
          ? [`${source.threadId}: ${goal.objective}`]
          : [];
      });
      const nativeChildren = new Map<string, State["sessions"][number]>();
      const known = new Set(state.sessions.map((source) => source.nativeId));
      for (const source of state.sessions.filter(
        (source) => source.harness === "codex",
      )) {
        const records = this.deps.db
          .select({ data: events.data })
          .from(events)
          .where(
            and(
              eq(events.threadId, source.threadId),
              inArray(events.type, [
                "item/started",
                "item/completed",
                "item/delegation/progress",
                "item/delegation/completed",
              ]),
            ),
          )
          .all();
        for (const record of records) {
          const child = JSON.parse(record.data).item?.childRef;
          if (
            typeof child === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(child) &&
            !known.has(child)
          )
            nativeChildren.set(child, {
              ...source,
              threadId: child,
              nativeId: child,
            });
        }
      }
      this.save(state);
      const instructionSnapshots = await Promise.all(
        state.sessions.map(async (source) => {
          const thread = getThread(this.deps.db, source.threadId);
          const environment = getEnvironment(
            this.deps.db,
            source.environmentId,
          );
          if (!thread || !environment)
            throw new Error(
              "Source instructions are unavailable; nothing was transferred.",
            );
          // A removed worktree has no instructions to read. Keep the archived child's history.
          if (thread.parentThreadId && thread.archivedAt && !environment.path) return null;
          const config = await resolveThreadRuntimeCommandConfig(this.deps, {
            thread,
            environment,
            model:
              getLastExecutionOptions(this.deps, source.threadId)?.model ??
              state.model,
            instructionsOnly: true,
          });
          return {
            threadId: source.threadId,
            mode: config.instructionMode,
            instructions: config.instructions,
          };
        }),
      );
      const extraText = JSON.stringify({
        instructionSnapshots: instructionSnapshots.filter(Boolean),
        instructions:
          "This is reference history. Do not replay past tool actions. Queued follow-ups are delivered separately.",
        threads: state.sessions.map((source) => ({
          threadId: source.threadId,
          title: getThread(this.deps.db, source.threadId)?.title,
          harness: source.harness,
          events: (this.deps.historyStore?.hasHistory(source.threadId)
            ? loadMergedJournalEventRows(
                this.deps.db,
                source.threadId,
                this.deps.historyStore,
              ).rows.map((row) => ({
                sequence: row.sequence,
                type: row.type,
                data: row.data,
              }))
            : this.deps.db
                .select({
                  sequence: events.sequence,
                  type: events.type,
                  data: events.data,
                })
                .from(events)
                .where(eq(events.threadId, source.threadId))
                .orderBy(asc(events.sequence))
                .all()
          ).map((row) => ({
            ...row,
            data: maskStoredShellEnvValues(row.type, JSON.parse(row.data)),
          })),
        })),
        queued: state.queuedDisplay,
        goals,
      });
      if (
        Buffer.byteLength(extraText) > HISTORY_LIMIT ||
        Buffer.byteLength(JSON.stringify(extraText)) > HOST_MESSAGE_LIMIT
      )
        throw new ApiError(
          409,
          "teleport_history_size",
          "GUI history exceeds the bounded capture size. Nothing was truncated; the local source is preserved.",
        );
      const capture = await runLiveHostCommand(this.deps, {
        hostId: state.hostId,
        timeoutMs: 120_000,
        command: {
          type: "thread.teleport",
          action: "capture",
          transferId: id,
          threadId: state.threadId,
          environmentId: state.environmentId,
          workspaceContext: workspaceContextFromPath({
            path: state.workspacePath,
          }),
          sessions: [...state.sessions, ...nativeChildren.values()],
          extraText,
          attachments: state.attachments,
        },
      });
      if (
        !capture.nativeId ||
        !capture.files ||
        !capture.files.some(
          (file) => file.kind === "context" && file.path === "gui-history.json",
        )
      )
        throw new Error(
          "Local capture returned no complete conversation. Update the local host before retrying.",
        );
      if (
        capability.teleport_lineage !== true &&
        capture.files.some((file) => file.kind === "lineage")
      )
        throw new ApiError(
          409,
          "teleport_update",
          "This Codex chat is a fork, which needs a newer cloud core to teleport. The local task is stopped and preserved.",
        );
      const childWorktrees = state.sessions.slice(1).flatMap((source) => {
        const environment = getEnvironment(this.deps.db, source.environmentId);
        return environment?.path && environment.path !== state.workspacePath
          ? [`${source.threadId} at ${environment.path}${environment.branchName ? ` on branch ${environment.branchName}` : ""}`]
          : [];
      });
      const thread = getThread(this.deps.db, state.threadId)!;
      const project = getProject(this.deps.db, thread.projectId)!;
      const { files, omitted } = await mentionedFiles(this.deps, client, thread.projectId, state.workspacePath, capture.files, capture.omitted);
      const separator = state.model.indexOf("/");
      const provider =
        thread.providerId === "pi" && separator > 0
          ? state.model.slice(0, separator)
          : null;
      if (thread.providerId === "pi" && !provider)
        throw new Error("Pi provider is missing from the saved model.");
      state = {
        ...this.load(id),
        manifest: {
          request_id: id,
          harness: harnessOf(thread.providerId)!,
          native_id: capture.nativeId,
          model: provider
            ? state.model.slice(provider.length + 1)
            : state.model,
          provider,
          reasoning: state.reasoning,
          service_tier: state.serviceTier,
          command_guard_enabled: getAppSettings(this.deps.db)
            .commandGuardEnabled,
          ...(capability.strip_ai_co_authors === true
            ? {
                strip_ai_co_authors: getAppSettings(this.deps.db)
                  .stripAiCoAuthorsEnabled,
              }
            : {}),
          ...(capability.codex_context_window === true &&
          getAppSettings(this.deps.db).codexContextWindow !== null
            ? {
                codex_context_window: getAppSettings(this.deps.db)
                  .codexContextWindow!,
              }
            : {}),
          ...(capability.system_prompt === true
            ? { system_prompt: cloudroomSystemPrompt(this.deps.db, "cloud", { ownCore: !cloudroom(this.deps).teleportUrl(state.threadId).startsWith(SANDBOX_PREFIX), free: cloudroom(this.deps).sandboxes.currentPlan() === "free" }) }
            : {}),
          // Core gives the agent's shells ROOM_THREAD_ID and ROOM_PROJECT_ID, like Local (#199).
          ...(capability.room_ids === true
            ? { thread_id: thread.id, project_id: thread.projectId }
            : {}),
          workspace: `bb_${thread.projectId}`,
          workspace_name:
            project.name
              .replace(/[^a-zA-Z0-9_.-]/g, "-")
              .replace(/^\.+/, "")
              .slice(0, 80) || "project",
          files,
          queued: state.queued,
          handoff: `${state.idle && !state.queued.length ? "This thread was idle when it moved to Cloud, so its last request may already be finished. Read the conversation first and don't repeat work that already succeeded, including laptop-side effects you can't see from here (threads, pushes, messages). If something is still unfinished (a child result, a queued message, a background job), continue only that. If nothing is left, say so in one line." : "Continue unfinished work in this same conversation; if the task is already complete, confirm that instead of redoing it."} Before working, read the preserved user and project instructions in gui-history.json and the instruction files in the index. If this project is new on the VM, Cloudroom is copying it into this folder now (a GitHub clone or an upload from the laptop, plus uncommitted edits and .env files): run \`room-cli files wait\` before touching project files. It returns once they land, or says the copy failed and where the files are; don't recreate missing files. Otherwise, use Git to match the local branch and commit in git-state.txt, which also lists uncommitted tracked edits that stayed on the laptop. Untracked files mentioned in the conversation were also copied. Other GUI history and child traces are reference context; read them as needed. Queued follow-ups will run separately after this continuation; do not execute them from the history file. Existing goals remain instructions, not automatic loops.\nActive goals: ${goals.join("\n") || "none"}.\nOld local workspace: ${state.workspacePath}.\nChildren: ${[...state.sessions.slice(1).map((s) => s.threadId), ...nativeChildren.keys()].join(", ") || "none"}.\nChildren's own worktrees, which stayed on the laptop with their commits and uncommitted edits (only this thread's code came to the cloud): ${childWorktrees.join("; ") || "none"}. To use that work, read or push it from the laptop with room-cli mac run if Mac access is on, or ask the user to push those branches; don't redo it.\nKnown unavailable local paths: ${omitted.join(", ") || "none"}.`,
        },
      };
      this.save(state);
    }
    this.steps.set(id, "prepare");
    const copy = await planProjectCopy(this.deps, client, state.threadId, state.manifest!.workspace, { localPath: state.workspacePath, teleport: true });
    let remote = await client.prepareTeleport(state.manifest!);
    if (copy) cloudroom(this.deps).copyInto(client, copy);
    // Bytes, not files, so one big chat file never sits at 0 until it lands. Before Cloud starts only the chat text
    // counts. `rate` is the upload speed of the last pieces alone, so a slow Core never reads as a slow connection.
    const sizes = state.manifest!.files.map((file) => file.size);
    let rate: number | undefined;
    const bytes = () => {
      const stage = (index: number) => Boolean(remote.session_id) || TEXT.includes(state.manifest!.files[index]!.kind);
      return {
        sent: remote.files.reduce((sum, file, index) => sum + (!stage(index) ? 0 : file.complete ? sizes[index]! : file.offset), 0),
        bytes: sizes.reduce((sum, size, index) => sum + (stage(index) ? size : 0), 0),
        ...(rate ? { rate: Math.round(rate) } : {}),
      };
    };
    this.progress(state, bytes());
    const cancelled = async () => {
      if (
        teleportProgress(this.deps.db, state.threadId)?.phase === "cancelled" &&
        binding(this.deps.db, state.threadId)?.sessionId
      )
        return true;
      const latest = this.load(id);
      if (!latest.cancelRequested) return false;
      remote = await client.teleportStatus(id);
      if (remote.session_id) {
        await this.bind(state, remote);
        return false;
      }
      remote = await client.cancelTeleport(id);
      if (remote.phase !== "cancelled")
        throw new Error("Cloud cancellation is not confirmed.");
      this.finishCancellation(state);
      return true;
    };
    if (await cancelled()) return;
    if (remote.session_id) {
      await this.bind(state, remote);
      this.progress(state, bytes());
    }
    const upload = async (index: number) => {
      let status = remote.files[index]!;
      while (!status.complete) {
        if (await cancelled()) return false;
        const chunk = await runLiveHostCommand(this.deps, {
          hostId: state.hostId,
          timeoutMs: 120_000,
          command: {
            type: "thread.teleport",
            action: "read",
            transferId: id,
            threadId: state.threadId,
            environmentId: state.environmentId,
            workspaceContext: workspaceContextFromPath({
              path: state.workspacePath,
            }),
            index,
            offset: status.offset,
          },
        });
        if (chunk.pending)
          throw new ApiError(
            503,
            "teleport_source_busy",
            `Waiting for ${state.manifest!.files[index]!.path} to stop changing. The upload will retry automatically.`,
          );
        if (
          chunk.data === undefined ||
          !chunk.sha256 ||
          chunk.size === undefined
        )
          throw new Error("Local transfer chunk is missing.");
        // A file can change after the manifest; its read size is the one Core checks.
        sizes[index] = chunk.size;
        const part = Buffer.from(chunk.data, "base64");
        const sending = Date.now();
        remote = await client.uploadTeleport(
          id,
          index,
          status.offset,
          chunk.sha256,
          part,
          chunk.size,
        );
        const speed = part.length / Math.max(0.05, (Date.now() - sending) / 1000);
        if (part.length >= 64 * 1024) rate = rate ? rate * 0.7 + speed * 0.3 : speed;
        status = remote.files[index]!;
        this.progress(state, {
          phase: remote.session_id ? "running" : "uploading",
          completed: remote.files.filter((f) => f.complete).length,
          total: remote.files.length,
          error: undefined,
          cloudStarted: Boolean(remote.session_id),
          ...bytes(),
        });
      }
      return true;
    };
    const files = state.manifest!.files;
    this.steps.set(id, "upload");
    for (let i = 0; i < files.length; i++)
      if (TEXT.includes(files[i]!.kind) && !(await upload(i)))
        return;
    if (await cancelled()) return;
    state = { ...this.load(id), activationRequested: true };
    if (state.cancelRequested && !remote.session_id) {
      if (await cancelled()) return;
    }
    this.save(state);
    this.steps.set(id, "activate");
    remote = await client.activateTeleport(id, state.retryRequestId);
    await this.bind(state, remote);
    // Binding resets progress; show the next stage's bytes at once, not after its first piece.
    this.progress(state, bytes());
    this.steps.set(id, "upload");
    for (let i = 0; i < files.length; i++)
      if (!TEXT.includes(files[i]!.kind) && !(await upload(i)))
        return;
    this.steps.set(id, "verify");
    remote = await client.teleportStatus(id);
    const attempt = state.retryRequestId
      ? `teleport_retry_${state.retryRequestId}`
      : `teleport_${id}_0`;
    const handoff =
      remote.session_id && remote.phase !== "complete"
        ? (await client.session(remote.session_id)).receipts[attempt]
        : undefined;
    if (handoff?.state === "failed")
      throw new Error(
        `The cloud agent could not continue: ${handoff.error ?? remote.error_detail ?? "the handoff turn failed"}. Fix the cause, then retry this transfer. Source history is preserved.`,
      );
    // Safe to close once every file arrived and the cloud agent is working,
    // even if it has not written text yet.
    const complete =
      remote.phase === "complete" ||
      (remote.files.every((f) => f.complete) &&
        Boolean(
          this.deps.db
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.threadId, state.threadId),
                eq(events.type, "item/started"),
                like(events.data, `%"id":"teleport_${id}_%`),
              ),
            )
            .get(),
        ));
    if (remote.error && !complete)
      throw new Error(
        remote.error === "paused_before_output"
          ? "Cloud work stopped before its first reply. Retry transfer will resume it. Source history is preserved."
          : remote.error === "no_cloud_output"
            ? "Cloud produced no reply. Fix any provider error, then retry this transfer. Source history is preserved."
            : `Cloud conversation could not resume: ${remote.error_detail ?? remote.error}. Source history is preserved.`,
      );
    const wasComplete = teleportProgress(this.deps.db, state.threadId)?.phase === "complete";
    this.progress(state, {
      phase: complete ? "complete" : "running",
      completed: remote.files.filter((f) => f.complete).length,
      total: remote.files.length,
      cloudStarted: true,
      error: undefined,
    });
    if (complete) {
      if (!wasComplete) this.report(state.threadId, "ok", { id });
      // A project copy an app restart cut off waited for the move to finish (#1970).
      cloudroom(this.deps).resumeCopy(state.threadId, client);
      startTeleportedWorktreeWait(this.deps, state.environmentId);
      for (const source of state.sessions.slice(1))
        saveTeleportProgress(this.deps.db, source.threadId, {
          id,
          owner: state.threadId,
          phase: "complete",
          completed: 0,
          total: 0,
        });
    }
  }
  private async bind(state: State, remote: TeleportStatus) {
    if (
      remote.request_id !== state.id ||
      remote.session_id !== `cr_teleport_${state.id}`
    )
      throw new Error("Cloud activation did not match the saved transfer.");
    const latest = this.load(state.id);
    if (latest.cancelRequested)
      this.save({ ...latest, cancelRequested: false });
    const hub = new NotificationBuffer();
    this.deps.db.transaction((tx) => {
      // Background tasks still open died with the Mac's agent; Cloud would never close them (#1554).
      settleDanglingBackgroundTasksForStoppedThreadInTransaction(
        { db: tx, hub, logger: this.deps.logger },
        { threadId: state.threadId },
      );
      if (!binding(tx, state.threadId))
        tx.insert(cloudroomThreads)
          .values({
            threadId: state.threadId,
            coreUrl: cloudroom(this.deps).teleportUrl(state.threadId),
            startRequestId: `teleport_${state.id}`,
            sessionId: remote.session_id,
            model: state.model,
            reasoning: state.reasoning,
            nativeId: state.manifest!.native_id,
          })
          .run();
      else saveBinding(tx, state.threadId, { sessionId: remote.session_id });
      cloudroom(this.deps).saveSpeed(getThread(tx, state.threadId)!, serviceTierSchema.parse(state.serviceTier), tx);
      tx.update(threads)
        .set({
          executionTarget: "cloud",
          environmentId: null,
          updatedAt: Date.now(),
        })
        .where(eq(threads.id, state.threadId))
        .run();
      // Cleanup can't take the worktree while files still upload, or as soon as the thread is stopped (#4923).
      startTeleportedWorktreeWait({ db: tx, hub }, state.environmentId);
      for (const [index, queued] of state.queued.entries()) {
        const input = typeof queued === "string" ? { text: queued } : queued;
        tx.insert(cloudroomCommands)
          .values({
            id: `teleport_${state.id}_${index + 1}`,
            threadId: state.threadId,
            command: "prompt",
            input: JSON.stringify({
              ...input,
              content: state.queuedDisplay?.[index],
            }),
            state: "accepted",
            createdAt: Date.now() + index,
          })
          .onConflictDoNothing()
          .run();
      }
      if (state.queuedIds.length)
        tx.delete(queuedThreadMessages)
          .where(inArray(queuedThreadMessages.id, state.queuedIds))
          .run();
      saveTeleportProgress(tx, state.threadId, {
        id: state.id,
        owner: state.threadId,
        phase: remote.phase === "complete" ? "complete" : "running",
        cloudStarted: true,
        completed: remote.files.filter((f) => f.complete).length,
        total: remote.files.length,
      });
    });
    hub.flushInto(this.deps.hub);
    this.notify(state.threadId);
    if (getThread(this.deps.db, state.threadId)?.archivedAt) {
      cloudroom(this.deps).archive(state.threadId);
      this.finishCancellation(state, true);
      throw new Error("The thread was archived; its cloud agent was stopped.");
    }
    cloudroom(this.deps).followTeleport(state.threadId);
  }
}
