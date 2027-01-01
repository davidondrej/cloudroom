import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createConnection,
  eventIdTime,
  events,
  migrate,
  getAppSettings,
  projects,
  setAppSettings,
  threads,
} from "@cloudroom/db";
import { defaultAppSettings } from "@cloudroom/domain";
import { HOST_DAEMON_EXIT_FILE } from "@cloudroom/config/child-process-exit";
import { HOST_DAEMON_PROTOCOL_VERSION } from "@cloudroom/host-daemon-contract";
import { internalAuthHeaders } from "../helpers/commands.js";
import {
  seedEvent,
  seedThreadFixture,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { createTestDb, withTestHarness } from "../helpers/test-app.js";
import { DEFAULTS } from "@cloudroom/config/defaults";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installAuthFailureTelemetry,
  noteTurnFailed,
} from "../../src/services/system/auth-failure-telemetry.js";
import {
  createTelemetryPrivacyFilter,
  createTelemetryService,
  runWithTelemetryAppSurface,
} from "../../src/services/system/telemetry.js";
import { createProviderRegistryService } from "../../src/services/providers/provider-registry.js";
import { localTokenUse } from "../../src/services/system/token-telemetry.js";
import { agentHoursByDay, daysToRevisit } from "../../src/services/system/agent-hours-telemetry.js";
import { eq } from "drizzle-orm";

function createTestLogger() {
  return {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
}

type Telemetry = Awaited<ReturnType<typeof createTelemetryService>>;
type Batch = { install_id: string; events: { id: string; name: string; properties: Record<string, unknown> }[] };

describe("telemetry service", () => {
  let dataDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  /** Sends what is queued, and returns every batch sent so far. */
  const batches = async (telemetry: Telemetry): Promise<Batch[]> => {
    telemetry.setTargetSource(async () => ({ website: "https://example.test" }));
    await telemetry.flush();
    return fetchMock.mock.calls.map(([url, init]) => {
      expect(url).toBe("https://example.test/api/desktop/events");
      return JSON.parse((init as { body: string }).body) as Batch;
    });
  };

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "bb-telemetry-test-"));
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dataDir, { recursive: true, force: true });
  });

  it("sends events with a stable anonymous install id", async () => {
    const telemetry = await createTelemetryService({
      appSurface: "web",
      appVersion: "1.2.3",
      dataDir,
      desktopVersion: "v66",
      telemetryEnabled: true,
      enabled: true,
      logger: createTestLogger(),
    });

    telemetry.capture({ name: "app_started" });
    runWithTelemetryAppSurface("desktop", () => {
      telemetry.capture({
        name: "thread_created",
        properties: {
          execution: "local",
          is_child_thread: true,
          provider: "claude-code",
        },
      });
    });
    telemetry.capture({
      name: "user_message_sent",
      properties: {
        execution: "cloud_sandbox",
        is_child_thread: false,
        message_source: "thread_send",
        provider: "codex",
      },
    });

    const sent = await batches(telemetry);
    expect(sent).toHaveLength(1);
    const persistedId = (
      await readFile(join(dataDir, "telemetry-id"), "utf8")
    ).trim();
    expect(persistedId).toMatch(/^[0-9a-f]{32}$/);
    expect(sent[0]?.install_id).toBe(persistedId);
    const events = sent[0]!.events;
    expect(events[0]).toMatchObject({
      name: "app_started",
      properties: {
        app_version: "1.2.3",
        app_surface: "web",
        arch: process.arch,
        cloudroom_version: "v66",
        platform: process.platform,
      },
    });
    expect(events[1]).toMatchObject({
      name: "thread_created",
      properties: {
        app_version: "1.2.3",
        app_surface: "desktop",
        is_child_thread: true,
        provider: "claude-code",
      },
    });
    expect(events[2]).toMatchObject({
      name: "user_message_sent",
      properties: {
        app_version: "1.2.3",
        app_surface: "web",
        execution: "cloud_sandbox",
        is_child_thread: false,
        message_source: "thread_send",
        provider: "codex",
      },
    });
  });

  it("reuses the persisted install id across restarts", async () => {
    const args = {
      appSurface: "web" as const,
      appVersion: "1.2.3",
      dataDir,
      telemetryEnabled: true,
      enabled: true,
      logger: createTestLogger(),
    };
    const first = await createTelemetryService(args);
    first.capture({ name: "app_started" });
    await batches(first);
    const second = await createTelemetryService(args);
    second.capture({ name: "app_started" });

    const ids = (await batches(second)).map((batch) => batch.install_id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });

  it("removes HTTP URL credentials from failed-turn telemetry", async () => {
    await withTestHarness({ seedFirstPartyProviders: false }, async (harness) => {
      const { thread } = seedThreadFixture(harness, { thread: { status: "error" } });
      seedEvent(harness.deps, {
        threadId: thread.id,
        sequence: 1,
        type: "system/error",
        scope: { kind: "thread" },
        data: { message: "Could not reach https://fixture-user:fixture-pass@proxy:8443/api" },
      });
      const telemetry = await createTelemetryService({
        appSurface: "desktop",
        appVersion: "1.2.3",
        dataDir,
        enabled: true,
        telemetryEnabled: true,
        logger: harness.deps.logger,
      });
      const stop = installAuthFailureTelemetry({ db: harness.db, logger: harness.deps.logger, telemetry });
      try {
        noteTurnFailed(thread.id);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const [batch] = await batches(telemetry);
        expect(batch?.events).toMatchObject([{
          name: "turn_failed",
          properties: { error_message: "Could not reach https://proxy:8443/api" },
        }]);
      } finally {
        stop();
      }
    });
  });

  // The same daemon reconnecting ends nothing. A new one ends the turn, and says how the old one died only from a
  // note bb-app wrote after the old one's last session opened (#2742).
  it.each([
    { label: "its own", stale: false },
    { label: "an older daemon's", stale: true },
  ])(
    "adds how the host daemon died to a host-disconnect failure only from $label exit note",
    async ({ stale }) => {
      await withTestHarness(
        { seedFirstPartyProviders: false },
        async (harness) => {
          const { environment, host, session, thread } = seedThreadFixture(
            harness,
            { thread: { status: "active" } },
          );
          seedThreadRuntimeState(harness.deps, {
            environmentId: environment.id,
            providerThreadId: "provider-1",
            threadId: thread.id,
          });
          const telemetry = await createTelemetryService({
            appSurface: "desktop",
            appVersion: "1.2.3",
            dataDir,
            enabled: true,
            telemetryEnabled: true,
            logger: harness.deps.logger,
          });
          const stop = installAuthFailureTelemetry({
            db: harness.db,
            logger: harness.deps.logger,
            telemetry,
          });
          const openSession = (
            instanceId: string,
            activeThreads: { threadId: string }[],
          ) =>
            harness.app.request("/internal/session/open", {
              method: "POST",
              headers: internalAuthHeaders(harness, { hostId: host.id }),
              body: JSON.stringify({
                hostId: host.id,
                instanceId,
                hostName: host.name,
                hasMachineCredential: false,
                platform: "darwin",
                dataDir: "/tmp/host-daemon-exit",
                localApiPort: null,
                protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
                activeThreads,
              }),
            });
          try {
            expect(
              (await openSession(session.instanceId, [{ threadId: thread.id }]))
                .status,
            ).toBe(201);
            mkdirSync(join(harness.deps.config.dataDir, "logs"), {
              recursive: true,
            });
            const exit = {
              hostId: host.id,
              exitedAt: stale ? session.createdAt - 1 : Date.now(),
              code: null,
              signal: "SIGKILL",
              reason: null,
              uptimeS: 600,
              freeMb: 120,
              totalMb: 16_384,
            };
            writeFileSync(
              join(harness.deps.config.dataDir, "logs", HOST_DAEMON_EXIT_FILE),
              JSON.stringify(exit),
            );
            expect((await openSession("instance-restarted", [])).status).toBe(
              201,
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            const [batch] = await batches(telemetry);
            expect(batch?.events).toHaveLength(1);
            const properties = batch?.events[0]?.properties;
            expect(properties).toMatchObject({
              error_category: "host-disconnected",
              // No note: a new daemon took over while this server and computer stayed up.
              disconnect_kind: stale ? "daemon_replaced" : "daemon_died",
              daemon_gone_s: expect.any(Number),
            });
            expect(properties?.daemon_exit_signal).toBe(
              stale ? undefined : "SIGKILL",
            );
            if (!stale)
              expect(properties).toMatchObject({
                daemon_exit_code: null,
                daemon_exit_reason: null,
                daemon_uptime_s: 600,
                free_mem_mb: 120,
                total_mem_mb: 16_384,
              });
          } finally {
            stop();
          }
        },
      );
    },
  );

  it.each([
    {
      appVersion: "1.2.3",
      enabled: false,
      label: "the user opted out",
    },
    {
      appVersion: DEFAULTS.appVersion,
      enabled: true,
      label: "the release version is unresolved",
    },
  ])("is fully inert when $label", async ({ appVersion, enabled }) => {
    const telemetry = await createTelemetryService({
      appSurface: "web",
      appVersion,
      dataDir,
      telemetryEnabled: true,
      enabled,
      logger: createTestLogger(),
    });
    telemetry.setEnabled(true);
    telemetry.capture({ name: "app_started" });

    expect(await batches(telemetry)).toEqual([]);
    await expect(readdir(dataDir)).resolves.toEqual([]);
  });

  it("honors persisted opt-out at startup and changes without restarting", async () => {
    const db = createConnection(":memory:");
    migrate(db);
    try {
      setAppSettings(db, { ...getAppSettings(db), telemetryEnabled: false });
      const args = {
          appSurface: "web" as const,
        appVersion: "1.2.3",
        dataDir,
        enabled: true,
        telemetryEnabled: getAppSettings(db).telemetryEnabled,
        logger: createTestLogger(),
      };
      const telemetry = await createTelemetryService(args);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toEqual([]);
      setAppSettings(db, { ...getAppSettings(db), telemetryEnabled: true });
      telemetry.setEnabled(true);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(1);
      setAppSettings(db, { ...getAppSettings(db), telemetryEnabled: false });
      telemetry.setEnabled(false);
      telemetry.capture({ name: "app_started" });
      const restarted = await createTelemetryService({
        ...args,
        telemetryEnabled: getAppSettings(db).telemetryEnabled,
      });
      restarted.capture({ name: "app_started" });
      await batches(telemetry);
      expect(await batches(restarted)).toHaveLength(1);
    } finally {
      db.$client.close();
    }
  });

  it("updates the cached preference only after valid settings writes", async () => {
    await withTestHarness(async (harness) => {
      const telemetry = await createTelemetryService({
          appSurface: "web",
        appVersion: "1.2.3",
        dataDir,
        enabled: true,
        telemetryEnabled: getAppSettings(harness.db).telemetryEnabled,
        logger: createTestLogger(),
      });
      harness.deps.telemetry = telemetry;
      const put = (settings: object) =>
        harness.app.request("/api/v1/settings/general", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(settings),
        });
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(1);
      expect(
        (await put({ ...defaultAppSettings, telemetryEnabled: false })).status,
      ).toBe(200);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(1);
      expect((await put({ telemetryEnabled: true })).status).toBe(400);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(1);
      const { telemetryEnabled, ...legacy } = defaultAppSettings;
      expect(telemetryEnabled).toBe(true);
      expect((await put(legacy)).status).toBe(200);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(1);
      expect((await put(defaultAppSettings)).status).toBe(200);
      telemetry.capture({ name: "app_started" });
      expect(await batches(telemetry)).toHaveLength(2);
    });
  });

  it("batches events to the website, and sends nothing once turned off", async () => {
    const telemetry = await createTelemetryService({
      appSurface: "desktop",
      appVersion: "1.2.3",
      dataDir,
      telemetryEnabled: true,
      enabled: true,
      logger: createTestLogger(),
    });
    const calls = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/desktop/events"));
    let release = () => {};
    telemetry.setTargetSource(() => new Promise((resolve) => { release = () => resolve({ website: "https://example.test" }); }));
    telemetry.capture({ name: "bug_report_clicked" });
    const pending = telemetry.flush(); // Now waiting for the account lookup.
    telemetry.setEnabled(false);
    release();
    await pending;
    expect(calls()).toHaveLength(0);

    telemetry.setEnabled(true);
    telemetry.setTargetSource(async () => ({ website: "https://example.test", authorization: "Basic abc" }));
    telemetry.capture({ name: "bug_report_clicked" });
    await telemetry.flush();
    expect(calls()).toHaveLength(1);
    const [, init] = calls()[0] as [string, { body: string; headers: Record<string, string> }];
    const sent = JSON.parse(init.body) as { install_id: string; events: { id: string; name: string }[] };
    expect(sent.install_id).toMatch(/^[0-9a-f]{32}$/);
    expect(sent.events.map((event) => event.name)).toEqual(["bug_report_clicked"]);
    expect(init.headers.authorization).toBe("Basic abc");
  });

  it("sends one time-weighted desktop_cpu summary per hour and drops it on opt-out", async () => {
    const telemetry = await createTelemetryService({
      appSurface: "desktop",
      appVersion: "1.2.3",
      dataDir,
      telemetryEnabled: true,
      enabled: true,
      logger: createTestLogger(),
    });
    telemetry.recordDesktopCpu(2, 30_000);
    telemetry.recordDesktopCpu(20, 10_000);
    telemetry.flushHourly();
    telemetry.flushHourly(); // Nothing new: no second event.
    const cpuEvents = async () => (await batches(telemetry)).flatMap((batch) => batch.events).filter((event) => event.name === "desktop_cpu");
    const events = await cpuEvents();
    telemetry.recordDesktopCpu(50, 30_000);
    telemetry.setEnabled(false); // Pending samples are dropped.
    telemetry.setEnabled(true);
    telemetry.flushHourly();
    expect(await cpuEvents()).toHaveLength(1);
    expect(events.map((event) => event.properties)).toEqual([
      expect.objectContaining({ avg_pct: 6.5, peak_pct: 20, high_s: 10, sampled_s: 40 }),
    ]);
  });

  it("rolls up freeze attribution and attaches desktop graphics tags only to desktop ui_health", async () => {
    const telemetry = await createTelemetryService({
      appSurface: "desktop",
      appVersion: "1.2.3",
      dataDir,
      telemetryEnabled: true,
      enabled: true,
      logger: createTestLogger(),
    });
    telemetry.recordDesktopCpu(5, 30_000, {
      gpu_mode: "software",
      display_server: "wayland",
    });
    runWithTelemetryAppSurface("desktop", () => {
      telemetry.recordUiHealth({
        freezes_1s: 1,
        freezes_1s_hidden: 1,
        freeze_script_ms: 400,
        freeze_layout_ms: 800,
        freeze_forced_style_ms: 150,
        max_freeze_ws_msgs: 42,
        freeze_cause_timeline: 1,
      });
      telemetry.recordUiHealth({
        freezes_1s: 1,
        freeze_script_ms: 900,
        max_freeze_ws_msgs: 12,
        freeze_cause_thread_open: 1,
      });
    });
    runWithTelemetryAppSurface("mobile", () => {
      telemetry.recordUiHealth({ freezes_1s: 1, freeze_cause_other: 1 });
    });
    telemetry.flushHourly();
    const health = (await batches(telemetry))
      .flatMap((batch) => batch.events)
      .filter((event) => event.name === "ui_health");
    expect(health).toHaveLength(2);
    expect(health.find((e) => e.properties.app_surface === "desktop")?.properties).toMatchObject({
      freezes_1s: 2,
      freezes_1s_hidden: 1,
      freeze_script_ms: 1300,
      freeze_layout_ms: 800,
      freeze_forced_style_ms: 150,
      max_freeze_ws_msgs: 42,
      freeze_cause_timeline: 1,
      freeze_cause_thread_open: 1,
      gpu_mode: "software",
      display_server: "wayland",
    });
    const mobileProps = health.find((e) => e.properties.app_surface === "mobile")?.properties;
    expect(mobileProps?.gpu_mode).toBeUndefined();
    expect(mobileProps?.display_server).toBeUndefined();

    // Opt-out clears desktopEnv and pending ui_health samples.
    telemetry.setEnabled(false);
    telemetry.setEnabled(true);
    runWithTelemetryAppSurface("desktop", () => {
      telemetry.recordUiHealth({ minutes: 1 });
    });
    telemetry.flushHourly();
    const afterOptOut = (await batches(telemetry))
      .flatMap((batch) => batch.events)
      .filter((event) => event.name === "ui_health");
    expect(afterOptOut.at(-1)?.properties.gpu_mode).toBeUndefined();
  });

  it("accepts freeze attribution and graphics tags on /api/v1/perf", async () => {
    await withTestHarness({ seedFirstPartyProviders: false }, async (harness) => {
      const cpuSpy = vi.spyOn(harness.deps.telemetry, "recordDesktopCpu");
      const healthSpy = vi.spyOn(harness.deps.telemetry, "recordUiHealth");
      const cpuRes = await harness.app.request("/api/v1/perf", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-room-app-surface": "desktop",
        },
        body: JSON.stringify({
          desktopCpuPct: 8,
          elapsedMs: 30_000,
          gpuMode: "hardware",
          displayServer: "x11",
        }),
      });
      expect(cpuRes.status).toBe(204);
      expect(cpuSpy).toHaveBeenCalledWith(8, 30_000, {
        gpu_mode: "hardware",
        display_server: "x11",
        lite_mode: false,
      });

      const freezeRes = await harness.app.request("/api/v1/perf", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-room-app-surface": "desktop",
        },
        body: JSON.stringify({
          entries: [
            {
              metric: "ui_freeze",
              ms: 1500,
              hidden: false,
              scriptMs: 300,
              layoutMs: 700,
              forcedStyleMs: 120,
              wsMsgs: 55,
              cause: "timeline",
            },
            {
              metric: "ui_freeze",
              ms: 1500,
              hidden: true,
              scriptMs: 10,
              layoutMs: 0,
              cause: "other",
            },
            {
              metric: "ui_freeze",
              ms: 3000,
              hidden: false,
              scriptMs: 5,
              layoutMs: 0,
              cause: "other",
            },
          ],
        }),
      });
      expect(freezeRes.status).toBe(204);
      expect(healthSpy).toHaveBeenCalledTimes(2);
      expect(healthSpy).toHaveBeenNthCalledWith(1, {
        freezes_1s: 1,
        freeze_script_ms: 300,
        freeze_layout_ms: 700,
        freeze_forced_style_ms: 120,
        max_freeze_ws_msgs: 55,
        freeze_cause_timeline: 1,
      });
      expect(healthSpy).toHaveBeenNthCalledWith(2, {
        freezes_1s_hidden: 1,
      });
    });
  });

  it("logs and swallows send failures", async () => {
    const logger = createTestLogger();
    fetchMock.mockRejectedValue(new Error("offline"));
    const telemetry = await createTelemetryService({
      appSurface: "desktop",
      appVersion: "1.2.3",
      dataDir,
      telemetryEnabled: true,
      enabled: true,
      logger,
    });

    telemetry.capture({ name: "app_started" });
    telemetry.setTargetSource(async () => ({ website: "https://example.test" }));
    await telemetry.flush();
    expect(logger.debug).toHaveBeenCalledWith({ err: expect.any(Error) }, "Telemetry batch send failed");
  });

  it("masks custom models and custom ACP providers before queuing events", async () => {
    const db = createConnection(":memory:");
    migrate(db);
    try {
      const registry = createProviderRegistryService();
      const registerProvider = (id: string, customAgent: boolean) => {
        registry.register({
          info: {
            id,
            pluginId: "provider-acp",
            displayName: id,
            family: "acp",
            logoUrl: null,
            completedTurnDisplay: "collapse",
            available: true,
            capabilities: {
              supportsServiceTier: false,
              supportsNativeUserQuestion: false,
              supportsThreadArchive: false,
              supportsThreadRename: false,
              supportsFork: false,
              supportsSessionRewind: false,
              permissionModes: ["full"],
              modelCatalogScope: "host",
            },
            composerActions: [],
            maintenance: { health: false, usage: false, installation: false },
          },
          serverCapabilities: { reasoningLevels: ["medium"], fork: "none", supportsManualCompaction: false },
          bridgeOptions: customAgent ? { customAgent: true } : {},
          extensionKinds: {},
          visibility: "always",
          pluginId: "provider-acp",
          fallbackModels: [],
          envPassthrough: [],
          nativeSkillRoots: { user: [], project: [] },
          nativeCommandRoots: { user: [], project: [] },
          resolvesNativeRoots: false,
          deriveProviderOptions: () => ({}),
          iconNames: new Set(),
        });
      };
      registerProvider("acp-opencode", false);
      registerProvider("acp-acme-internal", true);

      const telemetry = await createTelemetryService({
        appSurface: "desktop",
        appVersion: "1.2.3",
        dataDir,
        telemetryEnabled: true,
        enabled: true,
        logger: createTestLogger(),
      });
      telemetry.setPrivacyFilter(createTelemetryPrivacyFilter({
        db,
        getCustomModels: () => [{ providerId: "claude-code", model: "internal-codename-7b", displayName: "Internal 7B" }],
        providerRegistry: registry,
      }));

      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "claude-code", sandbox_woke: null, model: "internal-codename-7b" },
      });
      telemetry.capture({
        name: "token_usage",
        properties: { day: "2026-11-24", provider: "claude-code", model: "Internal Codename 7b", is_child_thread: false, input: 10, cached: 0, cache_write: 0, output: 5, turns: 1 },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "acp-acme-internal", sandbox_woke: null, model: "discovered-private-model" },
      });
      telemetry.capture({
        name: "harness_switched",
        properties: { execution: "local", from: "acp-acme-internal", to: "acp-opencode", resend: false, outcome: "ok" },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "acp-opencode", sandbox_woke: null, model: "gpt-5.4" },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "acp-opencode", sandbox_woke: null, model: "my-proxy/claude-opus-5-5" },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "claude-code", sandbox_woke: null, model: "arn:aws:bedrock:us-east-1:123456:inference-profile/secret" },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "pi", sandbox_woke: null, model: "ollama/qwen3-coder" },
      });
      telemetry.capture({
        name: "token_usage",
        properties: { day: "2026-11-24", provider: "claude-code", model: "Opus 5.5", is_child_thread: false, input: 10, cached: 0, cache_write: 0, output: 5, turns: 1 },
      });
      telemetry.capture({
        name: "first_response",
        properties: { execution: "local", is_child_thread: false, message_source: "thread_send", ms: 100, provider: "pi", sandbox_woke: null, model: "openrouter/anthropic/claude-opus-5-5[1m]" },
      });
      // Cloudroom Agent's built-in model stays named (#2841); other names under its prefix don't.
      for (const model of [
        "cloudroom/cloudroom-agent",
        "Cloudroom Agent",
        "cloudroom/secret-model",
      ]) {
        telemetry.capture({
          name: "first_response",
          properties: {
            execution: "local",
            is_child_thread: false,
            message_source: "thread_send",
            ms: 100,
            provider: "cloudroom-agent",
            sandbox_woke: null,
            model,
          },
        });
      }

      const [batch] = await batches(telemetry);
      expect(batch!.events.map((event) => ({
        name: event.name,
        provider: event.properties.provider,
        model: event.properties.model,
        from: event.properties.from,
        to: event.properties.to,
      }))).toEqual([
        { name: "first_response", provider: "claude-code", model: "custom", from: undefined, to: undefined },
        { name: "token_usage", provider: "claude-code", model: "custom", from: undefined, to: undefined },
        { name: "first_response", provider: "custom", model: "custom", from: undefined, to: undefined },
        { name: "harness_switched", provider: undefined, model: undefined, from: "custom", to: "acp-opencode" },
        { name: "first_response", provider: "acp-opencode", model: "gpt-5.4", from: undefined, to: undefined },
        { name: "first_response", provider: "acp-opencode", model: "custom", from: undefined, to: undefined },
        { name: "first_response", provider: "claude-code", model: "custom", from: undefined, to: undefined },
        { name: "first_response", provider: "pi", model: "custom", from: undefined, to: undefined },
        { name: "token_usage", provider: "claude-code", model: "Opus 5.5", from: undefined, to: undefined },
        { name: "first_response", provider: "pi", model: "openrouter/anthropic/claude-opus-5-5[1m]", from: undefined, to: undefined },
        {
          name: "first_response",
          provider: "cloudroom-agent",
          model: "cloudroom/cloudroom-agent",
          from: undefined,
          to: undefined,
        },
        {
          name: "first_response",
          provider: "cloudroom-agent",
          model: "Cloudroom Agent",
          from: undefined,
          to: undefined,
        },
        {
          name: "first_response",
          provider: "cloudroom-agent",
          model: "custom",
          from: undefined,
          to: undefined,
        },
        { name: "agents_snapshot", provider: undefined, model: undefined, from: undefined, to: undefined },
      ]);
      expect(batch!.events.at(-1)!.properties).toMatchObject({ local: "acp-opencode,claude-code,cloudroom-agent,custom,pi", cloud: "", signed_out: "" });
    } finally {
      db.$client.close();
    }
  });
});

// Hourly token counts (#3252): only threads with token events written since the last send are read; the rest keep
// their saved state, and their use counts once they write again.
it("reads only Local threads with token events written since the last send", () => {
  const db = createTestDb(), hour = 3_600_000, now = Date.UTC(2026, 11, 1, 12);
  db.insert(projects).values({ id: "proj_1", name: "p", createdAt: 1, updatedAt: 1 } as never).run();
  for (const id of ["thr_idle", "thr_busy", "thr_gone"])
    db.insert(threads).values({ id, projectId: "proj_1", providerId: "claude-code", status: "idle", latestAttentionAt: 1, createdAt: 1, updatedAt: 1 } as never).run();
  // The event ID carries when the row was written; `at` is the event's own time.
  const reading = (threadId: string, sequence: number, at: number, outputTokens: number, written = at) => db.insert(events).values({ id: `${eventIdTime(written)}${threadId}${sequence}`,
    threadId, scopeKind: "thread", sequence, type: "thread/tokenUsage/updated", data: JSON.stringify({ tokenUsage: { total: { inputTokens: 0, outputTokens } } }), createdAt: at } as never).run();
  const output = (use: { output: number }[]) => use.reduce((sum, row) => sum + row.output, 0);
  for (const id of ["thr_idle", "thr_busy", "thr_gone"]) reading(id, 1, now - 3 * hour, 100);
  const first = localTokenUse(db, null, now);
  expect(output(first.use)).toBe(300);
  reading("thr_busy", 2, now + 10_000, 150, now - 30 * 60_000); // written after the send by a clock 30 minutes behind
  reading("thr_idle", 2, now + 10_000, 130, now - 2 * hour); // too early for the hourly read to find
  db.update(threads).set({ deletedAt: now }).where(eq(threads.id, "thr_gone")).run();
  const second = localTokenUse(db, first.state, now + hour);
  expect(output(second.use)).toBe(50);
  expect(second.state.threads).toEqual({ thr_idle: first.state.threads.thr_idle, thr_busy: expect.objectContaining({ seq: 2 }) });
  reading("thr_idle", 3, now + hour + 10_000, 160);
  expect(output(localTokenUse(db, second.state, now + 2 * hour).use)).toBe(60);
});

// Hourly agent hours (#3874): after a send, only the days that turns written since reach are read again. Late Cloud
// history leaves its thread's `updated_at` as it was, so the thread is found by its newest event.
it("reads agent hours again only for the days new turns reach", () => {
  const db = createTestDb(), hour = 3_600_000, day = 24 * hour, now = Date.UTC(2026, 11, 8, 12), today = now - 12 * hour;
  db.insert(projects).values({ id: "proj_1", name: "p", createdAt: 1, updatedAt: 1 } as never).run();
  db.insert(threads).values({ id: "thr_1", projectId: "proj_1", providerId: "claude-code", status: "idle", latestAttentionAt: 1, createdAt: 1, updatedAt: 1, executionTarget: "cloud" } as never).run();
  let sequence = 0, newest = 0;
  // `written` is when the row was written (its ID); `at` is the event's own time. Writes move `last_activity_at`.
  const event = (turnId: string, type: string, at: number, written: number) => {
    db.insert(events).values({ id: `${eventIdTime(written)}${++sequence}`, threadId: "thr_1", scopeKind: "turn", turnId, sequence, type, data: "{}", createdAt: at } as never).run();
    db.update(threads).set({ lastActivityAt: (newest = Math.max(newest, at)) }).where(eq(threads.id, "thr_1")).run();
  };
  event("t1", "turn/started", now - 5 * day, now - 5 * day);
  event("t1", "turn/completed", now - 5 * day + hour, now - 5 * day + hour);
  expect([undefined, now - 8 * day, now + hour].map((through) => daysToRevisit(db, through, now))).toEqual([7, 7, 7]);
  expect(daysToRevisit(db, now - hour, now)).toBe(0);
  event("t2", "turn/started", today - hour, today - hour); // running at the last send, since yesterday
  event("t2", "turn/completed", today + hour, now);
  expect(daysToRevisit(db, now - hour, now)).toBe(2);
  event("t3", "turn/started", now - 3 * day, now); // Cloud history from 3 days ago, written now
  event("t3", "turn/completed", now - 3 * day + hour, now);
  expect(daysToRevisit(db, now - hour, now)).toBe(4);
  expect(agentHoursByDay(db, today, 4)).toEqual([
    { day: "2026-12-05", local_s: 0, cloud_s: 3600 },
    { day: "2026-12-07", local_s: 0, cloud_s: 3600 },
    { day: "2026-12-08", local_s: 0, cloud_s: 3600 },
  ]);
  expect(agentHoursByDay(db, today, 7).slice(1)).toEqual(agentHoursByDay(db, today, 4));
});
