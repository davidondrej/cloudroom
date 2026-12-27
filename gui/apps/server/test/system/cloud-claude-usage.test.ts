import {
  appendStoredThreadEventsInTransaction,
  createThread,
} from "@cloudroom/db";
import { threadScope } from "@cloudroom/domain";
import type { ProviderUsage } from "@cloudroom/host-daemon-contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CLAUDE_UPDATES_AFTER_TURN,
  cloudClaudeUsage,
} from "../../src/services/system/usage-limits.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const cloud = vi.hoisted(() => ({
  env: [] as { name: string; value: string }[],
}));
vi.mock("../../src/services/cloudroom/sandboxes.js", async (original) => ({
  ...(await original<object>()),
  cloudClaudeEnvironment: () =>
    cloud.env.map((entry) => ({
      ...entry,
      source: { core: "machine-environment" },
      reason: "Cloud Claude login",
    })),
}));

const tokenLogin = [
  { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "sk-ant-oat01-test" },
  { name: "CLAUDE_CODE_SUBSCRIPTION_TYPE", value: "max" },
];

const toEnv = (entries: readonly { name: string; value: string }[]) =>
  entries.map((entry) => ({
    ...entry,
    source: { core: "machine-environment" as const },
    reason: "Cloud Claude login",
  }));

afterEach(() => {
  cloud.env = [];
  vi.unstubAllGlobals();
});

describe("cloudClaudeUsage", () => {
  it("never calls Anthropic /v1/messages and returns a quiet hint before the first turn", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(cloudClaudeUsage(toEnv(tokenLogin))).toEqual({
      status: "error",
      accountEmail: null,
      planLabel: "Max",
      message: CLAUDE_UPDATES_AFTER_TURN,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads cached turn limits from DB without any HTTP call and rolls expired windows", async () => {
    await withTestHarness(async (harness) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: primary.host.id,
        name: "Demo",
      });
      const env = seedEnvironment(harness.deps, {
        projectId: project.id,
        hostId: primary.host.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: env.id,
        providerId: "claude-code",
        title: "Test",
      });
      const futureReset = Date.now() + 3_600_000;
      const pastReset = Date.now() - 60_000;
      harness.deps.db.transaction((tx) => {
        appendStoredThreadEventsInTransaction(tx, [
          {
            threadId: thread.id,
            environmentId: env.id,
            providerThreadId: "native-1",
            type: "provider/rateLimits/updated",
            scope: threadScope(),
            data: {
              providerThreadId: "native-1",
              rateLimits: {
                providerId: "claude-code",
                status: "allowed",
                kind: "subscription-window",
                reachedReason: null,
                overageStatus: null,
                overageReason: null,
                windows: [
                  {
                    providerKey: "five_hour",
                    label: "Five-hour limit",
                    status: "allowed",
                    resetsAtMs: pastReset,
                    usedPercent: 30,
                  },
                  {
                    providerKey: "seven_day",
                    label: "Weekly limit",
                    status: "allowed",
                    resetsAtMs: futureReset,
                    usedPercent: 60,
                  },
                  {
                    providerKey: "seven_day_fable",
                    label: "Weekly · Fable",
                    status: "allowed",
                    resetsAtMs: futureReset,
                    usedPercent: 80,
                    model: "fable",
                  },
                ],
              },
            },
          },
        ]);
      });

      const usage = cloudClaudeUsage(
        toEnv(tokenLogin),
        harness.deps.db,
        primary.host.id,
      );

      expect(usage).toEqual({
        status: "ok",
        accountEmail: null,
        planLabel: "Max",
        credits: null,
        windows: [
          {
            label: "Current session",
            kind: "five-hour",
            usedPercent: 0,
            resetsAt: null,
          },
          {
            label: "Weekly limit",
            kind: "weekly",
            usedPercent: 60,
            resetsAt: new Date(futureReset).toISOString(),
          },
          {
            label: "Weekly · Fable",
            model: "fable",
            usedPercent: 80,
            resetsAt: new Date(futureReset).toISOString(),
          },
        ],
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe("GET /api/v1/system/usage-limits with a cloud Claude login", () => {
  it("shows cached Cloud turn limits instead of calling /v1/messages", async () => {
    await withTestHarness(async (harness) => {
      cloud.env = tokenLogin;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: primary.host.id,
        name: "CloudDemo",
      });
      const thread = createThread(harness.deps.db, harness.deps.hub, {
        projectId: project.id,
        environmentId: null,
        executionTarget: "cloud",
        providerId: "claude-code",
        status: "idle",
        title: "Cloud turn",
        titleFallback: "Cloud turn",
      });
      const futureReset = Date.now() + 7_200_000;
      harness.deps.db.transaction((tx) => {
        appendStoredThreadEventsInTransaction(tx, [
          {
            threadId: thread.id,
            environmentId: null,
            providerThreadId: "cloud-native-1",
            type: "provider/rateLimits/updated",
            scope: threadScope(),
            data: {
              providerThreadId: "cloud-native-1",
              rateLimits: {
                providerId: "claude-code",
                status: "allowed",
                kind: "subscription-window",
                reachedReason: null,
                overageStatus: null,
                overageReason: null,
                windows: [
                  {
                    providerKey: "five_hour",
                    label: "Five-hour limit",
                    status: "allowed",
                    resetsAtMs: futureReset,
                    usedPercent: 15,
                  },
                ],
              },
            },
          },
        ]);
      });
      const signedOut: ProviderUsage = { status: "unauthenticated" };
      registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: (request) => {
          if (request.command.type !== "provider.usage")
            throw new Error(`Unexpected command ${request.command.type}`);
          return {
            ok: true as const,
            result: { supported: true as const, usage: signedOut },
          };
        },
      });

      const response = await harness.app.request(
        "/api/v1/system/usage-limits?providerId=claude-code",
      );

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({
        "claude-code": {
          status: "ok",
          accountEmail: null,
          planLabel: "Max",
          credits: null,
          windows: [
            {
              label: "Current session",
              kind: "five-hour",
              usedPercent: 15,
              resetsAt: new Date(futureReset).toISOString(),
            },
          ],
        },
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
