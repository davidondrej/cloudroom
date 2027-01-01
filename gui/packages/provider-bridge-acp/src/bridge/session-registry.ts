import { randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AcpThreadSession } from "./bridge-types.js";
import { revokeCursorSessionMcpServer } from "./cursor-mcp-approval.js";

const THREAD_STOP_CANCEL_TIMEOUT_MS = 4_000;

function tokensMatch(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(actual, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export type ThreadSlotPhase =
  | {
      kind: "starting";
      abort: AbortController;
      session?: AcpThreadSession;
      beforeTurnResume?: boolean;
      killOnStopRequested?: boolean;
      backgroundRestore?: Promise<void>;
    }
  | {
      kind: "idle";
      session: AcpThreadSession;
    }
  | {
      kind: "turn";
      session: AcpThreadSession;
    }
  | {
      kind: "compaction";
      session: AcpThreadSession;
    }
  | {
      kind: "stopping";
      session: AcpThreadSession;
      settled: Promise<void>;
    };

export interface ThreadSlot {
  readonly threadId: string;
  generation: number;
  phase: ThreadSlotPhase;
  /** Per-thread dynamic-tool token owned by this slot generation; vanishes when the slot ends or is replaced. */
  toolToken?: string;
}

export interface StopSessionOptions {
  mode: "interrupt" | "release";
  tree?: boolean;
}

export interface StartClaim {
  readonly generation: number;
  readonly abort: AbortController;
  readonly waitForPrevious: () => Promise<void>;
}

export interface SessionRegistryDeps {
  cancelPendingPermissions(session: AcpThreadSession): void;
  dropQueuedTurnInputs(session: AcpThreadSession, reason: string): void;
  settleInterruptedPrompt(session: AcpThreadSession): void;
  sendEndedBackgroundCommands(session: AcpThreadSession): void;
}

export interface SessionRegistry {
  beginStart(
    threadId: string,
    options?: {
      beforeTurnResume?: boolean;
      killOnStopRequested?: boolean;
      stopPreviousTree?: boolean;
      backgroundRestore?: Promise<void>;
    },
  ): StartClaim;
  setBackgroundRestore(
    threadId: string,
    generation: number,
    promise: Promise<void>,
  ): void;
  attachSession(
    threadId: string,
    generation: number,
    session: AcpThreadSession,
  ): boolean;
  markReady(
    threadId: string,
    generation: number,
    session: AcpThreadSession,
  ): boolean;
  beginInPlaceSwitch(
    threadId: string,
    generation: number,
  ): AbortController | undefined;
  finishInPlaceSwitch(threadId: string, generation: number): void;
  setPromptPhase(
    threadId: string,
    generation: number,
    phase: "idle" | "turn" | "compaction",
  ): void;
  getPhaseKind(
    threadId: string,
    generation: number,
  ): ThreadSlotPhase["kind"] | undefined;
  getPromptKind(session: AcpThreadSession): "turn" | "compaction" | null;
  issueToolToken(threadId: string, generation: number): string | undefined;
  validateToolToken(
    threadId: string,
    token: string,
  ): { generation: number } | undefined;
  isCurrent(threadId: string, generation: number): boolean;
  /** True while this generation owns the slot and is not stopping (including during `starting`). */
  isCurrentActive(threadId: string, generation: number): boolean;
  isCurrentLive(threadId: string, generation: number): boolean;
  isCurrentSession(session: AcpThreadSession): boolean;
  getLiveSession(threadId: string): AcpThreadSession | undefined;
  getLiveSessionForGeneration(
    threadId: string,
    generation: number,
  ): AcpThreadSession | undefined;
  hasActiveProviderThreadId(providerThreadId: string): boolean;
  getBackgroundRestore(threadId: string): Promise<void> | undefined;
  requestStop(threadId: string): void;
  stopSession(
    session: AcpThreadSession,
    options: StopSessionOptions,
  ): Promise<void>;
  stopThread(threadId: string, options: StopSessionOptions): Promise<void>;
  stopAll(): Promise<void>;
  restoreFailedRecovery(previous: AcpThreadSession): boolean;
  cleanupFailedStart(
    threadId: string,
    generation: number,
    session: AcpThreadSession | undefined,
  ): Promise<void>;
  removeOnExit(session: AcpThreadSession): void;
}

export async function releaseCursorMcpApproval(
  session: AcpThreadSession,
): Promise<void> {
  const approval = session.cursorMcpApproval;
  session.cursorMcpApproval = undefined;
  if (!approval) return;
  try {
    await revokeCursorSessionMcpServer(approval);
  } catch (error) {
    process.stderr.write(
      `acp bridge: failed to remove Cursor session MCP approval for thread "${session.threadId}": ${
        error instanceof Error ? error.message : String(error)
      }\n`,
    );
  }
}

async function waitForTurnWithTimeout(
  turnSettled: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      turnSettled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sessionOfPhase(phase: ThreadSlotPhase): AcpThreadSession | undefined {
  return phase.session;
}

export function createSessionRegistry(
  deps: SessionRegistryDeps,
): SessionRegistry {
  const slots = new Map<string, ThreadSlot>();
  let nextGeneration = 0;

  function allocateGeneration(): number {
    nextGeneration += 1;
    return nextGeneration;
  }

  function clearSessionResources(session: AcpThreadSession): void {
    session.wake.end();
    for (const controller of session.pendingToolCalls) controller.abort();
    const current = slots.get(session.threadId);
    if (current && current.generation === session.generation) {
      slots.delete(session.threadId);
    }
  }

  function stopSession(
    session: AcpThreadSession,
    options: StopSessionOptions,
  ): Promise<void> {
    if (session.stopPromise) {
      return session.stopPromise;
    }
    session.stopping = true;
    const wasWake = session.wake.active;
    session.wake.disarm();

    const dropReason =
      options.mode === "release"
        ? "ACP session released before the steer was sent"
        : "ACP session stopped before the steer was sent";

    const work = (async () => {
      deps.dropQueuedTurnInputs(session, dropReason);
      deps.cancelPendingPermissions(session);

      if (
        options.mode === "interrupt" &&
        session.activePromptKind !== null &&
        !session.connection.exited
      ) {
        session.connection.notify("session/cancel", {
          sessionId: session.providerThreadId,
        });
        // A wake has no prompt reply to wait for. Give SSH time to forward cancel
        // before killing it, unless a new start has already replaced this session.
        if (
          wasWake &&
          slots.get(session.threadId)?.generation === session.generation
        ) {
          await delay(100);
        } else if (session.turnSettled) {
          await waitForTurnWithTimeout(
            session.turnSettled,
            THREAD_STOP_CANCEL_TIMEOUT_MS,
          );
        }
      }

      deps.settleInterruptedPrompt(session);
      deps.sendEndedBackgroundCommands(session);

      const killOpts =
        options.mode === "release"
          ? { tree: true, descendants: true }
          : session.dialect.stopEndsCommands
            ? { ...(options.tree ? { tree: true } : {}), descendants: true }
            : options.tree
              ? { tree: true }
              : undefined;

      const exited = session.connection.kill(killOpts);
      try {
        await Promise.all([exited, releaseCursorMcpApproval(session)]);
      } finally {
        clearSessionResources(session);
      }
    })();

    session.stopPromise = work;
    const current = slots.get(session.threadId);
    if (current && current.generation === session.generation) {
      current.phase = { kind: "stopping", session, settled: work };
    }
    return work;
  }

  return {
    beginStart(threadId, options) {
      const previous = slots.get(threadId);
      const generation = allocateGeneration();
      const abort = new AbortController();

      // Immediately replace the slot before any await so overlapping starts cannot race.
      const nextSlot: ThreadSlot = {
        threadId,
        generation,
        phase: {
          kind: "starting",
          abort,
          ...(options?.beforeTurnResume ? { beforeTurnResume: true } : {}),
          ...(options?.killOnStopRequested
            ? { killOnStopRequested: true }
            : {}),
          ...(options?.backgroundRestore
            ? { backgroundRestore: options.backgroundRestore }
            : {}),
        },
      };
      slots.set(threadId, nextSlot);

      let previousCleanup: Promise<void> | undefined;
      if (previous !== undefined) {
        if (previous.phase.kind === "starting") {
          previous.phase.abort.abort();
          if (previous.phase.session) {
            previousCleanup = stopSession(previous.phase.session, {
              mode: "interrupt",
              ...(options?.stopPreviousTree ? { tree: true } : {}),
            });
          } else if (previous.phase.backgroundRestore) {
            previousCleanup = previous.phase.backgroundRestore.catch(() => {});
          }
        } else if (previous.phase.kind === "stopping") {
          previousCleanup = previous.phase.settled.catch(() => {});
        } else {
          previousCleanup = stopSession(previous.phase.session, {
            mode: "interrupt",
            ...(options?.stopPreviousTree ? { tree: true } : {}),
          });
        }
      }

      return {
        generation,
        abort,
        waitForPrevious: async () => {
          if (previousCleanup) await previousCleanup;
        },
      };
    },

    setBackgroundRestore(threadId, generation, promise) {
      const slot = slots.get(threadId);
      if (
        slot &&
        slot.generation === generation &&
        slot.phase.kind === "starting"
      ) {
        slot.phase.backgroundRestore = promise;
      }
    },

    attachSession(threadId, generation, session) {
      const slot = slots.get(threadId);
      if (
        !slot ||
        slot.generation !== generation ||
        slot.phase.kind !== "starting" ||
        slot.phase.abort.signal.aborted
      ) {
        return false;
      }
      slot.phase.session = session;
      return true;
    },

    markReady(threadId, generation, session) {
      const slot = slots.get(threadId);
      if (
        !slot ||
        slot.generation !== generation ||
        slot.phase.kind !== "starting" ||
        slot.phase.abort.signal.aborted ||
        session.stopping
      ) {
        return false;
      }
      slot.phase = { kind: "idle", session };
      return true;
    },

    beginInPlaceSwitch(threadId, generation) {
      const slot = slots.get(threadId);
      if (
        !slot ||
        slot.generation !== generation ||
        slot.phase.kind !== "idle"
      ) {
        return undefined;
      }
      const abort = new AbortController();
      slot.phase = {
        kind: "starting",
        abort,
        session: slot.phase.session,
      };
      return abort;
    },

    finishInPlaceSwitch(threadId, generation) {
      const slot = slots.get(threadId);
      if (
        slot &&
        slot.generation === generation &&
        slot.phase.kind === "starting" &&
        slot.phase.session &&
        !slot.phase.session.stopping
      ) {
        slot.phase = { kind: "idle", session: slot.phase.session };
      }
    },

    setPromptPhase(threadId, generation, phase) {
      const slot = slots.get(threadId);
      if (!slot || slot.generation !== generation) return;
      // Never overwrite an active `starting` (including in-place model switch) or `stopping` slot.
      if (slot.phase.kind === "starting" || slot.phase.kind === "stopping") {
        return;
      }
      slot.phase = { kind: phase, session: slot.phase.session };
    },

    getPhaseKind(threadId, generation) {
      const slot = slots.get(threadId);
      return slot && slot.generation === generation
        ? slot.phase.kind
        : undefined;
    },

    getPromptKind(session) {
      const slot = slots.get(session.threadId);
      if (slot && slot.generation === session.generation) {
        if (slot.phase.kind === "turn") return "turn";
        if (slot.phase.kind === "compaction") return "compaction";
        if (slot.phase.kind === "stopping") return session.activePromptKind;
        return null;
      }
      return session.activePromptKind;
    },

    issueToolToken(threadId, generation) {
      const slot = slots.get(threadId);
      if (
        !slot ||
        slot.generation !== generation ||
        slot.phase.kind === "stopping"
      ) {
        return undefined;
      }
      const token = randomBytes(32).toString("hex");
      slot.toolToken = token;
      return token;
    },

    validateToolToken(threadId, token) {
      const slot = slots.get(threadId);
      if (
        !slot ||
        slot.phase.kind === "stopping" ||
        slot.toolToken === undefined ||
        !tokensMatch(slot.toolToken, token)
      ) {
        return undefined;
      }
      return { generation: slot.generation };
    },

    isCurrent(threadId, generation) {
      const slot = slots.get(threadId);
      return slot !== undefined && slot.generation === generation;
    },

    isCurrentActive(threadId, generation) {
      const slot = slots.get(threadId);
      if (!slot || slot.generation !== generation) return false;
      if (slot.phase.kind === "stopping") return false;
      const session = sessionOfPhase(slot.phase);
      return session !== undefined && !session.stopping;
    },

    isCurrentLive(threadId, generation) {
      const slot = slots.get(threadId);
      if (!slot || slot.generation !== generation) return false;
      if (slot.phase.kind === "stopping") return false;
      const session = sessionOfPhase(slot.phase);
      return (
        session !== undefined &&
        !session.stopping &&
        session.providerThreadId !== ""
      );
    },

    isCurrentSession(session) {
      const slot = slots.get(session.threadId);
      return (
        slot !== undefined &&
        slot.generation === session.generation &&
        sessionOfPhase(slot.phase) === session
      );
    },

    getLiveSession(threadId) {
      const slot = slots.get(threadId);
      if (!slot || slot.phase.kind === "stopping") return undefined;
      const session = sessionOfPhase(slot.phase);
      if (!session || session.stopping || session.providerThreadId === "") {
        return undefined;
      }
      return session;
    },

    getLiveSessionForGeneration(threadId, generation) {
      const slot = slots.get(threadId);
      if (!slot || slot.generation !== generation) return undefined;
      if (slot.phase.kind === "stopping") return undefined;
      const session = sessionOfPhase(slot.phase);
      if (!session || session.stopping || session.providerThreadId === "") {
        return undefined;
      }
      return session;
    },

    hasActiveProviderThreadId(providerThreadId) {
      if (providerThreadId === "") return false;
      for (const slot of slots.values()) {
        const session = sessionOfPhase(slot.phase);
        if (session && session.providerThreadId === providerThreadId) {
          return true;
        }
      }
      return false;
    },

    getBackgroundRestore(threadId) {
      const slot = slots.get(threadId);
      return slot?.phase.kind === "starting"
        ? slot.phase.backgroundRestore
        : undefined;
    },

    requestStop(threadId) {
      const slot = slots.get(threadId);
      if (!slot || slot.phase.kind !== "starting") return;
      slot.phase.abort.abort();
      const session = slot.phase.session;
      if (!session) return;
      if (slot.phase.killOnStopRequested) {
        session.stopping = true;
        void session.connection.kill();
        return;
      }
      if (slot.phase.beforeTurnResume && session.loading) {
        void session.connection.kill();
      }
    },

    stopSession,

    async stopThread(threadId, options) {
      const slot = slots.get(threadId);
      if (!slot) return;
      if (slot.phase.kind === "starting") {
        slot.phase.abort.abort();
        const attached = slot.phase.session;
        if (!attached) {
          if (slots.get(threadId) === slot) {
            slots.delete(threadId);
          }
          if (slot.phase.backgroundRestore) {
            await slot.phase.backgroundRestore.catch(() => {});
          }
          return;
        }
        await stopSession(attached, options);
        return;
      }
      if (slot.phase.kind === "stopping") {
        await slot.phase.settled;
        return;
      }
      await stopSession(slot.phase.session, options);
    },

    async stopAll() {
      const currentSlots = Array.from(slots.values());
      await Promise.all(
        currentSlots.map((slot) => {
          if (slot.phase.kind === "starting") {
            slot.phase.abort.abort();
            const attached = slot.phase.session;
            if (!attached) {
              if (slots.get(slot.threadId) === slot) {
                slots.delete(slot.threadId);
              }
              return Promise.resolve();
            }
            return stopSession(attached, { mode: "interrupt" });
          }
          if (slot.phase.kind === "stopping") {
            return slot.phase.settled;
          }
          return stopSession(slot.phase.session, { mode: "interrupt" });
        }),
      );
    },

    restoreFailedRecovery(previous) {
      if (slots.has(previous.threadId)) return false;
      previous.stopping = false;
      previous.stopPromise = undefined;
      slots.set(previous.threadId, {
        threadId: previous.threadId,
        generation: previous.generation,
        phase: { kind: "idle", session: previous },
      });
      return true;
    },

    async cleanupFailedStart(threadId, generation, session) {
      if (session) {
        session.stopping = true;
        session.deferStartEmit = undefined;
        void session.connection.kill();
        clearSessionResources(session);
        await releaseCursorMcpApproval(session);
        return;
      }
      const slot = slots.get(threadId);
      if (slot && slot.generation === generation) {
        slots.delete(threadId);
      }
    },

    removeOnExit(session) {
      clearSessionResources(session);
    },
  };
}
