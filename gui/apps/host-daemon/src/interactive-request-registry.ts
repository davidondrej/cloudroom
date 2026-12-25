import type {
  PendingInteractionCreate,
  PendingInteractionResolution,
} from "@cloudroom/domain";
import type { HostDaemonInteractiveRequestResponse } from "@cloudroom/host-daemon-contract";
import { normalizeCaughtError } from "./error-utils.js";

const TOMBSTONE_TTL_MS = 5 * 60_000;

export interface InteractiveResolveCommandInput {
  readonly interactionId: string;
  readonly providerId: string;
  readonly providerRequestId: string;
  readonly providerThreadId: string;
  readonly resolution: PendingInteractionResolution;
  readonly threadId: string;
}

export interface InteractiveRequestRegistryOptions {
  readonly onCancel?: (request: PendingInteractionCreate) => Promise<void>;
  readonly onRegistrationFailure?: (failure: {
    error: Error;
    request: PendingInteractionCreate;
  }) => void;
  readonly registerRequest: (
    request: PendingInteractionCreate,
  ) => Promise<HostDaemonInteractiveRequestResponse>;
}

export class InteractiveRequestRegistryError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "InteractiveRequestRegistryError";
  }
}

class ExpiringKeySet {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly ttlMs: number) {}

  has(key: string): boolean {
    return this.timers.has(key);
  }

  add(key: string): void {
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(key);
    }, this.ttlMs);
    timer.unref();
    this.timers.set(key, timer);
  }
}

class PendingInteractionSlot {
  readonly promise: Promise<PendingInteractionResolution>;
  interactionId: string | null = null;
  private settleResolve!: (resolution: PendingInteractionResolution) => void;
  private settleReject!: (error: Error) => void;

  constructor(readonly request: PendingInteractionCreate) {
    this.promise = new Promise<PendingInteractionResolution>(
      (resolve, reject) => {
        this.settleResolve = resolve;
        this.settleReject = reject;
      },
    );
  }

  resolve(resolution: PendingInteractionResolution): void {
    this.settleResolve(resolution);
  }

  fail(error: Error): void {
    this.settleReject(error);
  }
}

function interactionLookupKey(parts: {
  providerId: string;
  providerRequestId: string;
  providerThreadId: string;
  threadId: string;
}): string {
  return [
    parts.threadId,
    parts.providerId,
    parts.providerThreadId,
    parts.providerRequestId,
  ].join("\0");
}

export class InteractiveRequestRegistry {
  private readonly liveSlots = new Map<string, PendingInteractionSlot>();
  private readonly resolvedKeys = new ExpiringKeySet(TOMBSTONE_TTL_MS);
  private readonly cancelBarriers = new Map<string, Promise<unknown>>();

  constructor(private readonly options: InteractiveRequestRegistryOptions) {}

  async registerAndWait(
    request: PendingInteractionCreate,
    signal?: AbortSignal,
  ): Promise<PendingInteractionResolution> {
    const key = interactionLookupKey(request);
    const existing = this.liveSlots.get(key);
    if (existing) return existing.promise;

    const slot = new PendingInteractionSlot(request);
    this.liveSlots.set(key, slot);

    const registration = this.syncRegistrationWithServer(key, slot);
    this.bindAbortSignal(key, slot, registration, signal);
    return slot.promise;
  }

  resolve(command: InteractiveResolveCommandInput): void {
    const key = interactionLookupKey(command);
    const resolvedKey = `${command.interactionId}\0${key}`;
    if (this.resolvedKeys.has(resolvedKey)) return;

    const slot = this.liveSlots.get(key);
    if (!slot) {
      throw new InteractiveRequestRegistryError(
        "stale_interactive_request",
        `Interactive request ${command.interactionId} is no longer awaiting a provider response`,
      );
    }

    if (
      slot.interactionId !== null &&
      slot.interactionId !== command.interactionId
    ) {
      throw new InteractiveRequestRegistryError(
        "interactive_request_mismatch",
        `Interactive request ${command.interactionId} does not match registered interaction ${slot.interactionId}`,
      );
    }

    this.liveSlots.delete(key);
    this.resolvedKeys.add(resolvedKey);
    slot.resolve(command.resolution);
  }

  interruptThreads(args: {
    providerId: string;
    reason: string;
    threadIds: readonly string[];
  }): void {
    const affected = new Set(args.threadIds);
    for (const [key, slot] of this.liveSlots) {
      if (
        slot.request.providerId === args.providerId &&
        affected.has(slot.request.threadId)
      ) {
        this.liveSlots.delete(key);
        slot.fail(new Error(args.reason));
      }
    }
  }

  private bindAbortSignal(
    key: string,
    slot: PendingInteractionSlot,
    registration: Promise<void>,
    signal?: AbortSignal,
  ): void {
    if (!signal) return;
    const cancel = (): void => {
      if (this.liveSlots.get(key) !== slot) return;
      this.liveSlots.delete(key);
      slot.fail(new Error("Interactive request cancelled"));
      this.queueCancelNotification(slot.request, registration);
    };
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  }

  private queueCancelNotification(
    request: PendingInteractionCreate,
    registration: Promise<void>,
  ): void {
    const prior = this.cancelBarriers.get(request.threadId);
    const next = Promise.allSettled([
      prior,
      registration.then(() => this.options.onCancel?.(request)),
    ]).finally(() => {
      if (this.cancelBarriers.get(request.threadId) === next) {
        this.cancelBarriers.delete(request.threadId);
      }
    });
    this.cancelBarriers.set(request.threadId, next);
  }

  private async syncRegistrationWithServer(
    key: string,
    slot: PendingInteractionSlot,
  ): Promise<void> {
    try {
      const barrier = this.cancelBarriers.get(slot.request.threadId);
      if (barrier) {
        await barrier;
        if (this.liveSlots.get(key) !== slot) return;
      }

      const reply = await this.options.registerRequest(slot.request);
      if (reply.outcome === "rejected") {
        this.evictAndFail(
          key,
          slot,
          new InteractiveRequestRegistryError(
            "interactive_request_rejected",
            reply.reason,
          ),
        );
        return;
      }

      slot.interactionId = reply.interactionId;
      if (reply.status !== "pending" && reply.status !== "resolving") {
        this.evictAndFail(
          key,
          slot,
          new Error(
            `Pending interaction ${reply.interactionId} is already ${reply.status}`,
          ),
        );
      }
    } catch (caught) {
      const error = normalizeCaughtError(caught);
      this.options.onRegistrationFailure?.({ error, request: slot.request });
      this.evictAndFail(key, slot, error);
    }
  }

  private evictAndFail(
    key: string,
    slot: PendingInteractionSlot,
    error: Error,
  ): void {
    if (this.liveSlots.get(key) === slot) {
      this.liveSlots.delete(key);
    }
    slot.fail(error);
  }
}
