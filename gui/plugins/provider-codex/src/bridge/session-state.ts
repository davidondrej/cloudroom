import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BRIDGE_NOTIFICATION_METHODS,
  THREAD_DELTA_NOTIFICATION_METHOD,
  type DynamicTool,
  type ProviderRecoveryHint,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { CodexProjectDocSettings } from "../project-docs.js";
import type { CodexEventTranslator } from "../translator.js";
import type { CodexAppServerConnection } from "./app-server-connection.js";
import type { BridgeIoChannel } from "./bridge-protocol.js";
import { ARCHIVED_SESSION_RE } from "./error-classification.js";

const MAX_BOUNDED_CACHE_ENTRIES = 512;

export interface CodexSessionConstruction {
  readonly cwd: string;
  readonly instructionMode: "append" | "replace";
  readonly dynamicTools: DynamicTool[] | undefined;
}

/** Tracks Codex collaboration mode and Plan support (#3077). */
export interface CodexCollaborationState {
  planSupported: boolean;
  mode: string | null;
  model: string | null;
  effort: string | null;
}

export interface TrackedBackgroundExec {
  turnId: string | undefined;
  spawned: boolean;
  shown: boolean;
}

export interface CodexBridgeSession {
  readonly bbThreadId: string;
  codexThreadId: string | null;
  readonly serial: number;
  connection: CodexAppServerConnection | null;
  readonly translator: CodexEventTranslator;
  readonly construction: CodexSessionConstruction;
  readonly constructionSignature: string;
  /** Plain session field owning workspace-write git roots (Goal 1). */
  gitWritableRoots: string[];
  /** True until the first turn runs, or again after context compaction in workspace mode. */
  needsProjectDocs: boolean;
  /** Settings for reading AGENTS.md at user-message priority on turn/start; null in Full access. */
  projectDocsSource: {
    settings: CodexProjectDocSettings | null | undefined;
    dataDir: string | undefined;
  } | null;
  readonly openCodexTurnIds: Set<string>;
  readonly turnSettledWaiters: Map<string, Array<() => void>>;
  awaitingReplayedUsage: boolean;
  identityAnnounced: boolean;
  pendingPreIdentityDeltas: ThreadDelta[];
  rebuildBeforeNextTurnReason: string | null;
  codeModeHostRestarted: boolean;
  /** Why this Codex can't run any command, when a restart won't help. */
  missingHelperError: string | null;
  collaboration: CodexCollaborationState;
  readonly mcpFailures: Map<string, string>;
  mcpRetryPending: boolean;
  nextMcpReloadAt: number;
  mcpPluginLookup: boolean;
  readonly mcpLatestStatus: Map<string, unknown>;
  pluginMcpPending: Set<string> | null;
  readonly pluginMcpShown: Set<string>;
  closing: boolean;
  previousChildExit: Promise<void> | null;
  releasePromise: Promise<void> | null;
  stopRequested: AbortController;
  readonly runningExecs: Map<string, TrackedBackgroundExec>;
}

export interface CreateSessionArgs {
  bbThreadId: string;
  codexThreadId: string | null;
  serial: number;
  translator: CodexEventTranslator;
  construction: CodexSessionConstruction;
  constructionSignature: string;
  awaitingReplayedUsage: boolean;
  identityAnnounced?: boolean;
  needsProjectDocs?: boolean;
  projectDocsSource?: CodexBridgeSession["projectDocsSource"];
}

/** Single session factory used by both initial construction and resumable re-registration. */
export function createSession(args: CreateSessionArgs): CodexBridgeSession {
  return {
    bbThreadId: args.bbThreadId,
    codexThreadId: args.codexThreadId,
    serial: args.serial,
    connection: null,
    translator: args.translator,
    construction: args.construction,
    constructionSignature: args.constructionSignature,
    gitWritableRoots: [],
    needsProjectDocs: args.needsProjectDocs ?? false,
    projectDocsSource: args.projectDocsSource ?? null,
    openCodexTurnIds: new Set(),
    turnSettledWaiters: new Map(),
    awaitingReplayedUsage: args.awaitingReplayedUsage,
    identityAnnounced: args.identityAnnounced ?? false,
    pendingPreIdentityDeltas: [],
    rebuildBeforeNextTurnReason: null,
    codeModeHostRestarted: false,
    missingHelperError: null,
    collaboration: {
      planSupported: false,
      mode: null,
      model: null,
      effort: null,
    },
    mcpFailures: new Map(),
    mcpRetryPending: false,
    nextMcpReloadAt: 0,
    mcpPluginLookup: false,
    mcpLatestStatus: new Map(),
    pluginMcpPending: null,
    pluginMcpShown: new Set(),
    closing: false,
    previousChildExit: null,
    releasePromise: null,
    stopRequested: new AbortController(),
    runningExecs: new Map(),
  };
}

/** Reset a session's stop AbortController whenever Stop or Archive finishes without releasing it. */
export function resetStopSignal(session: CodexBridgeSession | undefined): void {
  if (!session || session.closing) return;
  if (session.stopRequested.signal.aborted) {
    session.stopRequested = new AbortController();
  }
}

export interface CodexBridgeState {
  readonly io: BridgeIoChannel;
  readonly sessions: Map<string, CodexBridgeSession>;
  readonly missingToolNotices: Map<string, string>;
  readonly archivedRefusals: Set<string>;
  configuredSkillExtraRoots: string[] | null;
  tempDir: string | null;
  stoppingAll: Promise<void> | null;
  nextSerial(): number;
  nextZeroWorkTurnId(): string;
  commandGuardDir(): string;
  recordArchivedRefusal(message: string): ProviderRecoveryHint | null;
  recordMissingToolNotice(codexThreadId: string, summary: string): boolean;
}

export function createBridgeState(io: BridgeIoChannel): CodexBridgeState {
  let serialSeq = 0;
  let zeroWorkSeq = 0;

  const state: CodexBridgeState = {
    io,
    sessions: new Map(),
    missingToolNotices: new Map(),
    archivedRefusals: new Set(),
    configuredSkillExtraRoots: null,
    tempDir: null,
    stoppingAll: null,

    nextSerial(): number {
      serialSeq += 1;
      return serialSeq;
    },

    nextZeroWorkTurnId(): string {
      zeroWorkSeq += 1;
      return `zero-work-${zeroWorkSeq}`;
    },

    commandGuardDir(): string {
      if (state.tempDir === null) {
        state.tempDir = mkdtempSync(join(tmpdir(), "bb-codex-bridge-"));
      }
      return join(state.tempDir, "command-guard");
    },

    recordArchivedRefusal(message: string): ProviderRecoveryHint | null {
      const match = ARCHIVED_SESSION_RE.exec(message);
      const threadId = match?.[1];
      if (!threadId) return null;
      if (state.archivedRefusals.size >= MAX_BOUNDED_CACHE_ENTRIES) {
        const oldest = state.archivedRefusals.values().next().value;
        if (oldest !== undefined) state.archivedRefusals.delete(oldest);
      }
      state.archivedRefusals.add(threadId);
      return { kind: "sessionArchived", message, retryable: true };
    },

    recordMissingToolNotice(codexThreadId: string, summary: string): boolean {
      if (state.missingToolNotices.get(codexThreadId) === summary) return false;
      if (
        !state.missingToolNotices.has(codexThreadId) &&
        state.missingToolNotices.size >= MAX_BOUNDED_CACHE_ENTRIES
      ) {
        const oldest = state.missingToolNotices.keys().next().value;
        if (oldest !== undefined) state.missingToolNotices.delete(oldest);
      }
      state.missingToolNotices.set(codexThreadId, summary);
      return true;
    },
  };

  return state;
}

export function getLiveSession(
  state: CodexBridgeState,
  roomThreadId: string,
  serial: number,
): CodexBridgeSession | undefined {
  const session = state.sessions.get(roomThreadId);
  if (!session || session.serial !== serial || session.closing)
    return undefined;
  return session;
}

export function sendThreadDeltas(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  deltas: readonly ThreadDelta[],
): void {
  if (deltas.length === 0) return;

  const filtered: ThreadDelta[] = [];
  for (const delta of deltas) {
    if (delta.kind === "turn.open") {
      session.awaitingReplayedUsage = false;
      if (delta.providerTurnId !== undefined) {
        session.openCodexTurnIds.add(delta.providerTurnId);
      }
    }

    if (delta.kind === "turn.boundary" && delta.providerTurnId !== undefined) {
      session.openCodexTurnIds.delete(delta.providerTurnId);
      const waiters = session.turnSettledWaiters.get(delta.providerTurnId);
      if (waiters) {
        session.turnSettledWaiters.delete(delta.providerTurnId);
        for (const notify of waiters) notify();
      }
    }

    if (session.awaitingReplayedUsage) {
      if (delta.kind === "usage") continue;
      if (delta.kind === "contextWindow") {
        const { providerTurnId: _replayed, ...threadScoped } = delta;
        filtered.push(threadScoped);
        continue;
      }
    }

    filtered.push(delta);
  }

  if (!session.identityAnnounced) {
    session.pendingPreIdentityDeltas.push(...filtered);
    return;
  }

  state.io.sendNotification(THREAD_DELTA_NOTIFICATION_METHOD, {
    threadId: session.bbThreadId,
    deltas: filtered,
  });
}

export function announceSessionIdentity(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  codexThreadId: string,
): void {
  if (session.codexThreadId === null) {
    session.codexThreadId = codexThreadId;
  }
  if (session.identityAnnounced) return;

  session.identityAnnounced = true;
  state.io.sendNotification(BRIDGE_NOTIFICATION_METHODS.threadIdentity, {
    threadId: session.bbThreadId,
    providerThreadId: codexThreadId,
    sessionRestorable: true,
  });

  const queued = session.pendingPreIdentityDeltas;
  session.pendingPreIdentityDeltas = [];
  sendThreadDeltas(state, session, queued);
}

/** Wait until `codexTurnId` emits a turn boundary, or resolve false on timeout/abort. */
export function waitForTurnSettlement(
  session: CodexBridgeSession,
  codexTurnId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!session.openCodexTurnIds.has(codexTurnId)) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    const onSettled = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      resolve(true);
    };

    const onCancel = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onCancel);
      const list = session.turnSettledWaiters.get(codexTurnId);
      if (list) {
        const next = list.filter((fn) => fn !== onSettled);
        if (next.length === 0) {
          session.turnSettledWaiters.delete(codexTurnId);
        } else {
          session.turnSettledWaiters.set(codexTurnId, next);
        }
      }
      resolve(false);
    };

    const timer = setTimeout(onCancel, timeoutMs);
    timer.unref?.();
    signal?.addEventListener("abort", onCancel, { once: true });

    const waiters = session.turnSettledWaiters.get(codexTurnId) ?? [];
    waiters.push(onSettled);
    session.turnSettledWaiters.set(codexTurnId, waiters);
  });
}
