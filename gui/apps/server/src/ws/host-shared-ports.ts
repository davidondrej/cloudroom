import { getNonDestroyedHost } from "@cloudroom/db";
import {
  hostDaemonConnectTunnelIdentitySchema,
  type HostDaemonConnectShares,
  type HostDaemonConnectTunnelIdentity,
} from "@cloudroom/host-daemon-contract";
import {
  createOfflineHostApiError,
  createUnenrolledHostApiError,
  evaluateHostShareAccess,
  parseSortedUniquePorts,
  unionSortedPorts,
  type HostConnectCapability,
  type SharedPortEligibilityDeps,
} from "./shared-ports/host-eligibility.js";

interface HostShareState {
  capability: HostConnectCapability | null;
  generation: number;
  inFlightTunnelLookup: Promise<HostDaemonConnectTunnelIdentity> | null;
  lastBroadcastKey: string;
  ownerPorts: Map<string, readonly number[]>;
  tunnelIdentity: HostDaemonConnectTunnelIdentity | null;
}

const EMPTY_SHARES_KEY = "[]";

function newHostShareState(): HostShareState {
  return {
    capability: null,
    generation: 0,
    inFlightTunnelLookup: null,
    lastBroadcastKey: EMPTY_SHARES_KEY,
    ownerPorts: new Map(),
    tunnelIdentity: null,
  };
}

function assertNonEmptyField(value: string, label: "hostId" | "ownerId"): void {
  if (value.trim().length === 0) {
    throw new Error(`shared-port declaration ${label} must be non-empty`);
  }
}

export class HostSharedPortCoordinator {
  private readonly hostStates = new Map<string, HostShareState>();

  constructor(private readonly deps: SharedPortEligibilityDeps) {}

  recordHostConnectCapability(args: {
    hostId: string;
    sessionId: string;
    hasMachineCredential: boolean;
  }): void {
    assertNonEmptyField(args.hostId, "hostId");
    if (!getNonDestroyedHost(this.deps.db, args.hostId)) {
      throw new Error(
        `cannot declare shared ports for unknown host ${args.hostId}`,
      );
    }
    this.ensureState(args.hostId).capability = {
      hasMachineCredential: args.hasMachineCredential,
      sessionId: args.sessionId,
    };
  }

  clearHostConnectCapability(sessionId: string): void {
    for (const state of this.hostStates.values()) {
      if (state.capability?.sessionId === sessionId) {
        state.capability = null;
      }
    }
  }

  validateSharedPortDeclaration(
    hostId: string,
    ports: readonly number[],
  ): number[] {
    assertNonEmptyField(hostId, "hostId");
    const normalized = parseSortedUniquePorts(ports);
    if (normalized.length === 0) {
      return normalized;
    }

    const access = evaluateHostShareAccess(
      this.deps,
      hostId,
      this.hostStates.get(hostId)?.capability ?? null,
    );
    switch (access.status) {
      case "empty_host_id":
        throw new Error("shared-port declaration hostId must be non-empty");
      case "unknown_host":
        throw new Error(
          `cannot declare shared ports for unknown host ${hostId}`,
        );
      case "unenrolled":
      case "missing_session_credential":
        throw createUnenrolledHostApiError(access.host);
      case "offline":
      case "ready":
        return normalized;
    }
  }

  declareSharedPorts(args: {
    ownerId: string;
    hostId: string;
    ports: readonly number[];
  }): void {
    assertNonEmptyField(args.ownerId, "ownerId");
    const normalized = this.validateSharedPortDeclaration(
      args.hostId,
      args.ports,
    );
    const state = this.ensureState(args.hostId);
    state.ownerPorts.set(args.ownerId, normalized);
    const pending = this.commitStateChange(args.hostId, state);
    if (pending) {
      this.dispatchPendingBroadcasts([pending]);
    }
  }

  replaceDeclarationsForOwner(
    ownerId: string,
    declarations: readonly { hostId: string; ports: readonly number[] }[],
  ): void {
    assertNonEmptyField(ownerId, "ownerId");

    // Phase 1: validate the complete batch before mutating any host state.
    const validatedBatch = new Map<string, number[]>();
    for (const entry of declarations) {
      validatedBatch.set(
        entry.hostId,
        this.validateSharedPortDeclaration(entry.hostId, entry.ports),
      );
    }

    const affectedHostIds = new Set<string>(validatedBatch.keys());
    for (const [hostId, state] of this.hostStates) {
      if (state.ownerPorts.has(ownerId)) {
        affectedHostIds.add(hostId);
      }
    }

    // Phase 2: apply every host mutation atomically in memory before broadcasting.
    const pendingBroadcasts: Array<{
      generation: number;
      hostId: string;
      ports: number[];
    }> = [];
    for (const hostId of affectedHostIds) {
      const state = this.ensureState(hostId);
      const nextPorts = validatedBatch.get(hostId);
      if (nextPorts === undefined) {
        state.ownerPorts.delete(ownerId);
      } else {
        state.ownerPorts.set(ownerId, nextPorts);
      }
      const update = this.commitStateChange(hostId, state);
      if (update) {
        pendingBroadcasts.push(update);
      }
    }

    // Phase 3: broadcast updates after all state mutations are committed.
    this.dispatchPendingBroadcasts(pendingBroadcasts);
  }

  clearDeclarationsForOwner(ownerId: string): void {
    const pendingBroadcasts: Array<{
      generation: number;
      hostId: string;
      ports: number[];
    }> = [];
    for (const [hostId, state] of this.hostStates) {
      if (!state.ownerPorts.delete(ownerId)) {
        continue;
      }
      const update = this.commitStateChange(hostId, state);
      if (update) {
        pendingBroadcasts.push(update);
      }
    }
    this.dispatchPendingBroadcasts(pendingBroadcasts);
  }

  recordTunnelIdentity(
    hostId: string,
    identity: HostDaemonConnectTunnelIdentity,
  ): HostDaemonConnectTunnelIdentity {
    this.assertHostOnlineWithCredential(hostId);
    const parsed = hostDaemonConnectTunnelIdentitySchema.parse(identity);
    this.ensureState(hostId).tunnelIdentity = parsed;
    return parsed;
  }

  getTunnelIdentity(hostId: string): HostDaemonConnectTunnelIdentity | null {
    this.assertHostOnlineWithCredential(hostId);
    return this.hostStates.get(hostId)?.tunnelIdentity ?? null;
  }

  ensureTunnelIdentity(
    hostId: string,
    ensure: () => Promise<HostDaemonConnectTunnelIdentity>,
  ): Promise<HostDaemonConnectTunnelIdentity> {
    const cached = this.getTunnelIdentity(hostId);
    if (cached !== null) {
      return Promise.resolve(cached);
    }
    const state = this.ensureState(hostId);
    if (state.inFlightTunnelLookup !== null) {
      return state.inFlightTunnelLookup;
    }

    let request: Promise<HostDaemonConnectTunnelIdentity>;
    request = ensure()
      .then((identity) => this.recordTunnelIdentity(hostId, identity))
      .finally(() => {
        if (state.inFlightTunnelLookup === request) {
          state.inFlightTunnelLookup = null;
        }
      });
    state.inFlightTunnelLookup = request;
    return request;
  }

  reconcileSharedPortsForHost(hostId: string): HostDaemonConnectShares {
    const state = this.hostStates.get(hostId);
    const generation = state?.generation ?? 0;
    if (!state || !this.canSendShares(hostId, state.capability)) {
      return { generation, ports: [] };
    }
    return {
      generation,
      ports: unionSortedPorts(state.ownerPorts.values()),
    };
  }

  pushCurrentSharedPortsForHost(hostId: string): HostDaemonConnectShares {
    const snapshot = this.reconcileSharedPortsForHost(hostId);
    this.deps.hub.sendDaemonMessage(hostId, {
      type: "connect-shares.replace",
      ...snapshot,
    });
    return snapshot;
  }

  private ensureState(hostId: string): HostShareState {
    let state = this.hostStates.get(hostId);
    if (!state) {
      state = newHostShareState();
      this.hostStates.set(hostId, state);
    }
    return state;
  }

  private assertHostOnlineWithCredential(hostId: string): void {
    const access = evaluateHostShareAccess(
      this.deps,
      hostId,
      this.hostStates.get(hostId)?.capability ?? null,
    );
    switch (access.status) {
      case "empty_host_id":
        throw new Error("shared-port declaration hostId must be non-empty");
      case "unknown_host":
        throw new Error(
          `cannot declare shared ports for unknown host ${hostId}`,
        );
      case "unenrolled":
      case "missing_session_credential":
        throw createUnenrolledHostApiError(access.host);
      case "offline":
        throw createOfflineHostApiError(access.host);
      case "ready":
        if (!access.leaseActive) {
          throw createOfflineHostApiError(access.host);
        }
        return;
    }
  }

  private canSendShares(
    hostId: string,
    capability: HostConnectCapability | null,
  ): boolean {
    return (
      evaluateHostShareAccess(this.deps, hostId, capability).status === "ready"
    );
  }

  private commitStateChange(
    hostId: string,
    state: HostShareState,
  ): { generation: number; hostId: string; ports: number[] } | null {
    const ports = unionSortedPorts(state.ownerPorts.values());
    const key = JSON.stringify(ports);
    if (key === state.lastBroadcastKey) {
      return null;
    }
    state.generation += 1;
    state.lastBroadcastKey = key;
    return this.canSendShares(hostId, state.capability)
      ? { generation: state.generation, hostId, ports }
      : null;
  }

  private dispatchPendingBroadcasts(
    updates: readonly { generation: number; hostId: string; ports: number[] }[],
  ): void {
    for (const update of updates) {
      this.deps.hub.sendDaemonMessage(update.hostId, {
        generation: update.generation,
        ports: update.ports,
        type: "connect-shares.replace",
      });
    }
  }
}
