import {
  setPluginKvValue,
} from "@cloudroom/db";
import {
  DIRECTOR_PLUGIN_ID,
  NEVER_STOP_DEFAULT_MODEL,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  type NeverStopBridge,
} from "@cloudroom/domain";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { describe, expect, it } from "vitest";
import {
  decideNeverStopFailover,
  getActiveNeverStopBridge,
  isBackupLoginEnabledForProvider,
  maybeReturnNeverStopBridge,
  NEVER_STOP_AUTO_RETURN_BUFFER_MS,
  NEVER_STOP_PROVIDER_ID,
  NEVER_STOP_UNKNOWN_RESET_PROBE_MS,
  parseUtcResumeMs,
  shouldAutoReturnBridge,
} from "../../../src/services/threads/never-stop.js";
import { appendThreadEvent } from "../../../src/services/threads/thread-events.js";
import { toThreadResponseFromThread } from "../../../src/services/threads/thread-runtime-display.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { createTestAppHarness } from "../../helpers/test-app.js";

const NOW = Date.UTC(2026, 11, 21, 14, 0, 0);

function baseFailure(
  overrides: Partial<PluginTurnFailedEvent> = {},
): PluginTurnFailedEvent {
  return {
    threadId: "thr_1",
    requestId: "req_1",
    turnId: "turn_1",
    errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
    inputAccepted: true,
    rateLimits: {
      providerId: "claude-code",
      kind: "subscription-window",
      status: "blocked",
      reachedReason: null,
      overageStatus: null,
      overageReason: null,
      windows: [
        {
          providerKey: "five-hour",
          label: "5-hour",
          status: "blocked",
          resetsAtMs: NOW + 2 * 60 * 60_000,
        },
      ],
    },
    attemptNumber: 1,
    interruptionReason: null,
    turnStartedBeforeBoot: false,
    ...overrides,
  };
}

describe("decideNeverStopFailover", () => {
  it("bridges a Local subscription plan limit to DeepSeek 1214 by default", () => {
    const decision = decideNeverStopFailover({
      enabled: true,
      fallbackModel: NEVER_STOP_DEFAULT_MODEL,
      providerId: "claude-code",
      failure: baseFailure(),
      alreadyBridgedInWindow: false,
      now: NOW,
    });
    expect(decision).toEqual({
      kind: "bridge",
      targetProvider: NEVER_STOP_PROVIDER_ID,
      targetModel: NEVER_STOP_DEFAULT_MODEL,
      resetsAtMs: NOW + 2 * 60 * 60_000,
      limitLabel: "5-hour limit",
    });
  });

  it("bridges Cloud plan limits and parses Core's UTC resume time", () => {
    const decision = decideNeverStopFailover({
      enabled: true,
      fallbackModel: NEVER_STOP_DEFAULT_MODEL,
      providerId: "codex",
      failure: baseFailure({
        errorInfo: {
          category: "rate-limit",
          providerCode: "cloud_plan_limit",
          httpStatusCode: null,
        },
        rateLimits: null,
      }),
      alreadyBridgedInWindow: false,
      now: NOW,
      errorText:
        "Codex's plan limit (not Cloudroom's) Resumes at 16:30 UTC, or as soon as you switch accounts.",
    });
    expect(decision).toEqual({
      kind: "bridge",
      targetProvider: NEVER_STOP_PROVIDER_ID,
      targetModel: NEVER_STOP_DEFAULT_MODEL,
      resetsAtMs: Date.UTC(2026, 11, 21, 16, 30, 0),
      limitLabel: "plan limit",
    });
  });

  it("declines disabled, excluded providers, refusals, interrupts, boot-old turns, and repeat bounce loops", () => {
    expect(
      decideNeverStopFailover({
        enabled: false,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        failure: baseFailure(),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "disabled" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "cloudroom-agent",
        failure: baseFailure(),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "excluded-provider" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "codex",
        failure: baseFailure({
          errorInfo: { category: "policy", providerCode: "cyberPolicy", httpStatusCode: null },
        }),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "not-rate-limit" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        failure: baseFailure({ interruptionReason: "manual-stop" }),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "interrupted" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        failure: baseFailure({ turnStartedBeforeBoot: true }),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "machine-restarted" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        failure: baseFailure(),
        alreadyBridgedInWindow: true,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "already-bridged" });

    // Director, loop threads, and providers handled by backup-login are excluded.
    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        originPluginId: DIRECTOR_PLUGIN_ID,
        failure: baseFailure(),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "excluded-origin" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        originPluginId: "automations",
        failure: baseFailure(),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "excluded-origin" });

    expect(
      decideNeverStopFailover({
        enabled: true,
        fallbackModel: NEVER_STOP_DEFAULT_MODEL,
        providerId: "claude-code",
        backupLoginEnabled: true,
        failure: baseFailure(),
        alreadyBridgedInWindow: false,
        now: NOW,
      }),
    ).toEqual({ kind: "decline", reason: "backup-login-enabled" });
  });

  it("wraps Core's UTC resume time to the next day when past midnight", () => {
    const late = Date.UTC(2026, 11, 21, 23, 30, 0);
    expect(parseUtcResumeMs("Resumes at 01:15 UTC", late)).toBe(
      Date.UTC(2026, 11, 22, 1, 15, 0),
    );
  });
});

describe("Never Stop bridge state & auto-return boundary", () => {
  it("tracks active bridge, preserves it on popover model swaps, and clears it on manual picks", async () => {
    const harness = await createTestAppHarness();
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const env = seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id });
    const thread = seedThread(harness.deps, {
      projectId: project.id,
      environmentId: env.id,
      providerId: NEVER_STOP_PROVIDER_ID,
    });

    const bridge: NeverStopBridge = {
      kind: "bridge",
      auto: true,
      fromProvider: "claude-code",
      fromModel: "claude-opus-5-5",
      fromReasoning: "high",
      toProvider: NEVER_STOP_PROVIDER_ID,
      toModel: NEVER_STOP_DEFAULT_MODEL,
      resetsAtMs: NOW + 60 * 60_000,
      limitLabel: "5-hour limit",
      bridgedAt: NOW,
    };

    appendThreadEvent(harness.deps, {
      threadId: thread.id,
      environmentId: env.id,
      type: "system/operation",
      scope: threadScope(),
      data: {
        operation: THREAD_HARNESS_SWITCH_OPERATION,
        operationId: "op_1",
        status: "completed",
        message: "Switched",
        metadata: { from: "claude-code", to: NEVER_STOP_PROVIDER_ID, neverStop: bridge },
      },
    });
    expect(getActiveNeverStopBridge(harness.deps.db, thread)).toEqual(bridge);
    // Thread response builders (including mark-read) preserve neverStopBridge.
    expect(toThreadResponseFromThread(harness.deps, { thread }).neverStopBridge).toEqual(
      bridge,
    );

    // Unknown reset times (e.g. Cloud weekly limits) probe auto-return after 6h.
    const unknownResetBridge: NeverStopBridge = { ...bridge, resetsAtMs: null };
    expect(
      shouldAutoReturnBridge(
        harness.deps.db,
        thread.id,
        unknownResetBridge,
        NOW + NEVER_STOP_UNKNOWN_RESET_PROBE_MS - 1,
      ),
    ).toBe(false);
    expect(
      shouldAutoReturnBridge(
        harness.deps.db,
        thread.id,
        unknownResetBridge,
        NOW + NEVER_STOP_UNKNOWN_RESET_PROBE_MS,
      ),
    ).toBe(true);

    // backup-login config detection from plugin_kv.
    expect(isBackupLoginEnabledForProvider(harness.deps.db, "claude-code")).toBe(false);
    setPluginKvValue(
      harness.deps.db,
      "backup-login",
      "config:v1",
      JSON.stringify({ riskAccepted: true, providers: ["claude-code"] }),
    );
    expect(isBackupLoginEnabledForProvider(harness.deps.db, "claude-code")).toBe(true);
    expect(isBackupLoginEnabledForProvider(harness.deps.db, "codex")).toBe(false);

    // Explicit model choice skips auto-return; manual bridge with Never Stop off also stays put.
    const explicit = await maybeReturnNeverStopBridge(harness.deps, thread, {
      input: [{ type: "text", text: "hi", mentions: [] }],
      model: NEVER_STOP_DEFAULT_MODEL,
      executionInputSources: { model: "explicit" },
    });
    expect(explicit.returned).toBe(false);

    // Popover swap keeps the bridge alive with the new fallback model.
    appendThreadEvent(harness.deps, {
      threadId: thread.id,
      environmentId: env.id,
      type: "system/operation",
      scope: threadScope(),
      data: {
        operation: THREAD_MODEL_SELECTION_OPERATION,
        operationId: "op_2",
        status: "completed",
        message: "Selected cloudroom/kimi-k3.1-pro",
        metadata: { model: "cloudroom/kimi-k3.1-pro", neverStopKeepBridge: true },
      },
    });
    expect(getActiveNeverStopBridge(harness.deps.db, thread)?.toModel).toBe(
      "cloudroom/kimi-k3.1-pro",
    );

    // Auto-return boundary respects the 60s post-reset buffer.
    expect(
      shouldAutoReturnBridge(harness.deps.db, thread.id, bridge, bridge.resetsAtMs!),
    ).toBe(false);
    expect(
      shouldAutoReturnBridge(
        harness.deps.db,
        thread.id,
        bridge,
        bridge.resetsAtMs! + NEVER_STOP_AUTO_RETURN_BUFFER_MS,
      ),
    ).toBe(true);

    // Manual composer model pick clears the active bridge so auto-return never overrides it.
    appendThreadEvent(harness.deps, {
      threadId: thread.id,
      environmentId: env.id,
      type: "system/operation",
      scope: threadScope(),
      data: {
        operation: THREAD_MODEL_SELECTION_OPERATION,
        operationId: "op_3",
        status: "completed",
        message: "Selected cloudroom/glm-5.4",
      },
    });
    expect(getActiveNeverStopBridge(harness.deps.db, thread)).toBeNull();
  });
});
