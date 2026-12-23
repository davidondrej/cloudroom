import {
  experimental_normalizeClaudeRateLimitInfo as normalizeClaudeRateLimitInfo,
  type ProviderRateLimitState,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  claudeRateLimitEventSchema,
  type ClaudeRateLimitEvent,
} from "../schemas.js";
import {
  applyTurnMirror,
  isTurnStartSuppressed,
  unexpectedSdkEventDeltas,
  type ClaudeDeltaTranslationContext,
  type ClaudeThreadDialectState,
} from "./state.js";

const EMPTY_RATE_LIMIT_STATE: ProviderRateLimitState = {
  providerId: "claude-code",
  status: "unknown",
  kind: "unknown",
  windows: [],
  reachedReason: null,
  overageStatus: null,
  overageReason: null,
};

function formatRejectionDetail(msg: ClaudeRateLimitEvent): string {
  const info = msg.rate_limit_info;
  const parts = ["Claude Code rate limit rejected"];
  if (info.rateLimitType) parts.push(`type ${info.rateLimitType}`);
  if (info.resetsAt !== undefined && info.resetsAt !== null) {
    parts.push(`resetsAt ${info.resetsAt}`);
  }
  if (info.overageStatus) parts.push(`overage ${info.overageStatus}`);
  if (info.overageDisabledReason) {
    parts.push(`overage disabled: ${info.overageDisabledReason}`);
  }
  return parts.join("; ");
}

function toRateLimitState(msg: ClaudeRateLimitEvent): ProviderRateLimitState {
  return (
    normalizeClaudeRateLimitInfo(msg.rate_limit_info) ?? {
      ...EMPTY_RATE_LIMIT_STATE,
      windows: [],
    }
  );
}

function buildRateLimitSignature(state: ProviderRateLimitState): string {
  const windows = state.windows
    .map((win) => {
      const pct =
        win.usedPercent === undefined ? "" : Math.round(win.usedPercent);
      return `${win.providerKey ?? ""}:${win.status}:${win.resetsAtMs ?? ""}:${pct}`;
    })
    .join("|");
  return `${state.status}:${state.overageStatus ?? ""}:${state.isUsingOverage ?? ""}:${windows}`;
}

function isHardRejection(msg: ClaudeRateLimitEvent): boolean {
  const info = msg.rate_limit_info;
  return (
    info.status === "rejected" &&
    info.overageStatus !== "allowed" &&
    info.overageStatus !== "allowed_warning"
  );
}

export function translateRateLimitEvent(
  state: ClaudeThreadDialectState,
  event: unknown,
  context: ClaudeDeltaTranslationContext | undefined,
): ThreadDelta[] {
  const parsed = claudeRateLimitEventSchema.safeParse(event);
  if (!parsed.success) return unexpectedSdkEventDeltas(event, context);

  const msg = parsed.data;
  const rateLimits = toRateLimitState(msg);
  const signature = buildRateLimitSignature(rateLimits);
  if (!isHardRejection(msg)) {
    if (
      rateLimits.status === "allowed" &&
      state.mirror.turnOpen &&
      state.armedHardRateLimitRejection?.segment === state.mirror.segment
    ) {
      state.armedHardRateLimitRejection = undefined;
    }
    if (state.lastRateLimitsSignature === signature) return [];
    state.lastRateLimitsSignature = signature;
    return [{ kind: "provider.rateLimits", rateLimits }];
  }

  state.lastRateLimitsSignature = signature;
  if (isTurnStartSuppressed(state)) {
    return [{ kind: "provider.rateLimits", rateLimits }];
  }
  const deltas = applyTurnMirror(state, [{ kind: "turn.open" }]);
  deltas.push({ kind: "provider.rateLimits", rateLimits });
  state.armedHardRateLimitRejection = {
    detail: formatRejectionDetail(msg),
    segment: state.mirror.segment,
  };
  return deltas;
}
