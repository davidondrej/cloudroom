import type {
  ProviderRateLimitState,
  ProviderRateLimitStatus,
  ProviderRateLimitWindow,
  ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type {
  CodexRateLimitSnapshot,
  CodexRateLimitSnapshotUpdate,
} from "./schemas.js";

const STATUS_SEVERITY: Readonly<Record<ProviderRateLimitStatus, number>> = {
  unknown: 0,
  allowed: 1,
  warning: 2,
  blocked: 3,
};

const MINUTES_IN_WEEK = 10_080;
const MINUTES_IN_SESSION = 300;

export interface CodexRateLimitStore {
  rateLimitsByLimitId: Map<string, CodexRateLimitSnapshot>;
  codexSentRateLimits: boolean;
}

function clampPercent(raw: number): number {
  if (raw <= 0) return 0;
  if (raw >= 100) return 100;
  return raw;
}

function statusForUsage(usedPercent: number): ProviderRateLimitStatus {
  if (usedPercent >= 100) return "blocked";
  if (usedPercent >= 90) return "warning";
  return "allowed";
}

function windowLabelFor(
  slot: "primary" | "secondary",
  durationMins: number | null,
): string {
  if (durationMins === MINUTES_IN_WEEK) return "Weekly limit";
  if (durationMins === MINUTES_IN_SESSION) return "Current session";
  return slot === "primary" ? "Current session" : "Weekly limit";
}

function toRateLimitWindow(
  slot: "primary" | "secondary",
  raw: CodexRateLimitSnapshot["primary"],
): ProviderRateLimitWindow | null {
  if (raw === null) return null;
  const pct = clampPercent(raw.usedPercent);
  return {
    providerKey: slot,
    label: windowLabelFor(slot, raw.windowDurationMins),
    status: statusForUsage(pct),
    resetsAtMs: raw.resetsAt === null ? null : raw.resetsAt * 1_000,
  };
}

function isReachedReasonStillTriggered(
  snapshot: CodexRateLimitSnapshot,
  reason: string,
): boolean {
  if (reason === "rate_limit_reached") {
    return (
      (snapshot.primary !== null && snapshot.primary.usedPercent >= 100) ||
      (snapshot.secondary !== null && snapshot.secondary.usedPercent >= 100)
    );
  }
  if (reason.includes("credits_depleted")) {
    return (
      snapshot.credits !== null &&
      !snapshot.credits.unlimited &&
      !snapshot.credits.hasCredits
    );
  }
  if (reason.includes("usage_limit_reached")) {
    return (
      snapshot.individualLimit !== null &&
      snapshot.individualLimit.remainingPercent <= 0
    );
  }
  return false;
}

function mergeSnapshot(
  prior: CodexRateLimitSnapshot | null,
  patch: CodexRateLimitSnapshotUpdate,
  limitId: string,
): CodexRateLimitSnapshot {
  const next: CodexRateLimitSnapshot = {
    limitId,
    limitName: patch.limitName ?? prior?.limitName ?? null,
    primary: patch.primary ?? prior?.primary ?? null,
    secondary: patch.secondary ?? prior?.secondary ?? null,
    credits: patch.credits ?? prior?.credits ?? null,
    individualLimit: patch.individualLimit ?? prior?.individualLimit ?? null,
    spendControlReached: patch.spendControlReached ?? null,
    planType: patch.planType ?? prior?.planType ?? null,
    rateLimitReachedType: patch.rateLimitReachedType ?? null,
  };

  if (
    next.rateLimitReachedType === null &&
    prior?.rateLimitReachedType != null &&
    isReachedReasonStillTriggered(next, prior.rateLimitReachedType)
  ) {
    next.rateLimitReachedType = prior.rateLimitReachedType;
  }

  return next;
}

function classifyLimitKind(
  snapshot: CodexRateLimitSnapshot,
  individualExhausted: boolean,
): ProviderRateLimitState["kind"] {
  const reason = snapshot.rateLimitReachedType;
  if (reason === "rate_limit_reached") return "subscription-window";
  if (reason?.includes("credits_depleted")) return "credits";
  if (reason?.includes("usage_limit_reached")) return "spend-control";
  if (reason !== null) return "unknown";
  if (individualExhausted) return "spend-control";
  if (snapshot.primary !== null || snapshot.secondary !== null) {
    return "subscription-window";
  }
  return snapshot.individualLimit !== null ? "spend-control" : "unknown";
}

function classifyOverallStatus(
  snapshot: CodexRateLimitSnapshot,
  windows: readonly ProviderRateLimitWindow[],
): ProviderRateLimitStatus {
  if (snapshot.rateLimitReachedType !== null) return "blocked";
  if (windows.some((w) => w.status === "blocked")) return "blocked";
  if (windows.some((w) => w.status === "warning")) return "warning";
  if (windows.length > 0 || snapshot.credits?.hasCredits === true)
    return "allowed";
  return "unknown";
}

function normalizeSnapshot(
  snapshot: CodexRateLimitSnapshot,
): ProviderRateLimitState {
  const windows: ProviderRateLimitWindow[] = [];
  const primary = toRateLimitWindow("primary", snapshot.primary);
  const secondary = toRateLimitWindow("secondary", snapshot.secondary);
  if (primary) windows.push(primary);
  if (secondary) windows.push(secondary);

  if (snapshot.individualLimit !== null) {
    const used = clampPercent(100 - snapshot.individualLimit.remainingPercent);
    windows.push({
      providerKey: "individual-limit",
      label: "Spend control",
      status: statusForUsage(used),
      resetsAtMs: snapshot.individualLimit.resetsAt * 1_000,
    });
  }

  const individualExhausted =
    snapshot.individualLimit !== null &&
    snapshot.individualLimit.remainingPercent <= 0;
  const spendBlocked = snapshot.spendControlReached === true;

  return {
    providerId: "codex",
    status: spendBlocked ? "blocked" : classifyOverallStatus(snapshot, windows),
    kind: spendBlocked
      ? "spend-control"
      : classifyLimitKind(snapshot, individualExhausted),
    windows,
    reachedReason: snapshot.rateLimitReachedType,
    overageStatus: null,
    overageReason: null,
  };
}

interface RankedBucket {
  readonly limitId: string;
  readonly state: ProviderRateLimitState;
  readonly severity: number;
  readonly nonResettable: boolean;
  readonly explicitBlock: boolean;
}

function compareBuckets(
  a: RankedBucket,
  b: RankedBucket,
  preferredLimitId: string,
): number {
  if (a.severity !== b.severity) return a.severity - b.severity;
  if (a.nonResettable !== b.nonResettable) return a.nonResettable ? 1 : -1;
  if (a.explicitBlock !== b.explicitBlock) return a.explicitBlock ? 1 : -1;
  if (a.limitId === preferredLimitId && b.limitId !== preferredLimitId)
    return 1;
  if (b.limitId === preferredLimitId && a.limitId !== preferredLimitId)
    return -1;
  return 0;
}

export function applyCodexRateLimitUpdate(
  store: CodexRateLimitStore,
  update: CodexRateLimitSnapshotUpdate,
): CodexRateLimitSnapshot {
  const id = update.limitId ?? "codex";
  const merged = mergeSnapshot(
    store.rateLimitsByLimitId.get(id) ?? null,
    update,
    id,
  );
  store.rateLimitsByLimitId.set(id, merged);
  return merged;
}

export function resolveCodexRateLimits(
  store: CodexRateLimitStore,
  preferredLimitId: string,
): ProviderRateLimitState {
  const buckets: RankedBucket[] = [];
  for (const id of new Set(["codex", preferredLimitId])) {
    const snap = store.rateLimitsByLimitId.get(id);
    if (!snap) continue;
    const state = normalizeSnapshot(snap);
    buckets.push({
      limitId: id,
      state,
      severity: STATUS_SEVERITY[state.status],
      nonResettable:
        state.status === "blocked" && state.kind !== "subscription-window",
      explicitBlock:
        snap.rateLimitReachedType !== null || snap.spendControlReached === true,
    });
  }

  let winner: RankedBucket | undefined;
  for (const bucket of buckets) {
    if (!winner || compareBuckets(bucket, winner, preferredLimitId) > 0) {
      winner = bucket;
    }
  }
  if (!winner) {
    throw new Error("Expected at least one Codex rate-limit snapshot");
  }

  const mergedWindows: ProviderRateLimitWindow[] = [];
  for (const bucket of buckets) {
    if (bucket === winner) {
      mergedWindows.push(...bucket.state.windows);
    } else if (bucket.state.status === "blocked") {
      mergedWindows.push(
        ...bucket.state.windows.filter((w) => w.status === "blocked"),
      );
    }
  }

  return mergedWindows.length === winner.state.windows.length
    ? winner.state
    : { ...winner.state, windows: mergedWindows };
}

/** Build the rate-limit delta reflecting the most severe stored bucket. */
export function codexRateLimitsDelta(
  store: CodexRateLimitStore,
): ThreadDelta[] {
  let worst: ProviderRateLimitState | undefined;
  for (const limitId of store.rateLimitsByLimitId.keys()) {
    const candidate = resolveCodexRateLimits(store, limitId);
    if (
      worst === undefined ||
      STATUS_SEVERITY[candidate.status] > STATUS_SEVERITY[worst.status]
    ) {
      worst = candidate;
    }
  }
  return worst ? [{ kind: "provider.rateLimits", rateLimits: worst }] : [];
}
