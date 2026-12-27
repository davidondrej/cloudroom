import type { ThreadEvent } from "@cloudroom/domain";
import type { AgentRuntimeProviderSession } from "./types.js";

export interface RuntimeProviderIdentityState {
  providerId: string;
  threadIds: Set<string>;
}

interface ThreadBinding {
  providerId?: string;
  providerThreadId?: string;
}

export class RuntimeThreadIdentityRegistry {
  private readonly bindings = new Map<string, ThreadBinding>();

  createProviderState({
    providerId,
  }: {
    providerId: string;
  }): RuntimeProviderIdentityState {
    return { providerId, threadIds: new Set() };
  }

  registerThreadProvider({
    providerId,
    providerState,
    threadId,
  }: {
    providerId: string;
    providerState: RuntimeProviderIdentityState;
    threadId: string;
  }): void {
    const entry = this.touchBinding(threadId);
    entry.providerId = providerId;
    providerState.threadIds.add(threadId);
  }

  resolveProviderForThread(threadId: string): string {
    const providerId = this.bindings.get(threadId)?.providerId;
    if (!providerId) {
      throw new Error(`No provider associated with thread "${threadId}"`);
    }
    return providerId;
  }

  getProviderThreadId(threadId: string): string | undefined {
    return this.bindings.get(threadId)?.providerThreadId;
  }

  getProviderSession(threadId: string): AgentRuntimeProviderSession | null {
    const entry = this.bindings.get(threadId);
    return entry?.providerId && entry.providerThreadId
      ? {
          providerId: entry.providerId,
          providerThreadId: entry.providerThreadId,
        }
      : null;
  }

  recordProviderThreadIdentity({
    providerState,
    providerThreadId,
    threadId,
  }: {
    providerState: RuntimeProviderIdentityState;
    providerThreadId: string;
    threadId: string;
  }): void {
    if (!providerState.threadIds.has(threadId)) {
      throw new Error(`No provider associated with thread "${threadId}"`);
    }
    // Never fabricate providerId on a thread whose provider binding was already cleared.
    this.touchBinding(threadId).providerThreadId = providerThreadId;
  }

  resolveBbThreadIdForProviderThread({
    providerState,
    providerThreadId,
  }: {
    providerState: RuntimeProviderIdentityState;
    providerThreadId: string | undefined;
  }): string | undefined {
    return providerThreadId
      ? this.matchHostedByExternalId(providerState, providerThreadId)
      : undefined;
  }

  resolveProviderIdentityThreadId({
    eventThreadId,
    providerState,
    sourceThreadId,
  }: {
    eventThreadId: string | undefined;
    providerState: RuntimeProviderIdentityState;
    sourceThreadId: string | undefined;
  }): string | undefined {
    const directCandidates = [sourceThreadId, eventThreadId];
    const hostedDirect = directCandidates.find(
      (id): id is string => Boolean(id) && providerState.threadIds.has(id!),
    );
    if (hostedDirect) return hostedDirect;
    const externalCandidate = sourceThreadId || eventThreadId;
    return externalCandidate
      ? this.matchHostedByExternalId(providerState, externalCandidate)
      : undefined;
  }

  resolveProviderEventThreadId(params: {
    eventThreadId: string | undefined;
    providerState: RuntimeProviderIdentityState;
    sourceThreadId: string | undefined;
  }): string | undefined {
    const matched = this.resolveProviderIdentityThreadId(params);
    if (matched !== undefined) return matched;
    const { eventThreadId, providerState, sourceThreadId } = params;
    const canInferSoleThread =
      providerState.threadIds.size === 1 &&
      ![eventThreadId, sourceThreadId].some((id) =>
        this.isOwnedByDifferentProvider(providerState, id),
      );
    return canInferSoleThread
      ? providerState.threadIds.values().next().value
      : undefined;
  }

  clearThread(threadId: string): void {
    this.bindings.delete(threadId);
  }

  forgetThread({
    providerState,
    threadId,
  }: {
    providerState: RuntimeProviderIdentityState;
    threadId: string;
  }): void {
    providerState.threadIds.delete(threadId);
    this.bindings.delete(threadId);
  }

  private touchBinding(threadId: string): ThreadBinding {
    let entry = this.bindings.get(threadId);
    if (!entry) {
      entry = {};
      this.bindings.set(threadId, entry);
    }
    return entry;
  }

  private matchHostedByExternalId(
    providerState: RuntimeProviderIdentityState,
    externalId: string,
  ): string | undefined {
    for (const threadId of providerState.threadIds) {
      if (this.bindings.get(threadId)?.providerThreadId === externalId) {
        return threadId;
      }
    }
    return undefined;
  }

  private isOwnedByDifferentProvider(
    providerState: RuntimeProviderIdentityState,
    threadId: string | undefined,
  ): boolean {
    if (!threadId || providerState.threadIds.has(threadId)) return false;
    return this.bindings.get(threadId)?.providerId !== undefined;
  }
}

export function stampThreadEventScope({
  event,
  providerThreadId,
  threadId,
}: {
  event: ThreadEvent;
  providerThreadId: string | undefined;
  threadId: string;
}): ThreadEvent {
  return providerThreadId &&
    "providerThreadId" in event &&
    !event.providerThreadId
    ? { ...event, providerThreadId, threadId }
    : { ...event, threadId };
}
