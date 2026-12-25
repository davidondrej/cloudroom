import { mkdtemp } from "node:fs/promises";
import { createAiServiceRegistry } from "../../../src/services/ai/ai-service-registry.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createConnection, migrate } from "@cloudroom/db";
import type { Logger } from "@cloudroom/logger";
import { createPluginRuntime } from "../../../src/services/plugins/plugin-runtime.js";
import { testLogger } from "../../helpers/test-app.js";
import { createNoopTelemetryService } from "../../../src/services/system/telemetry.js";

async function createRuntime() {
  const db = createConnection(":memory:");
  migrate(db);
  return createPluginRuntime({
    includedBuiltinNames: new Set(),
    machineEnrollments: null,
    deps: {
      db,
      hub: {
        getDaemonSessionIdForHost: () => null,
        notifyPluginSignal: () => 0,
        notifySystem: () => {},
      },
      logger: testLogger as unknown as Logger,
      aiServices: createAiServiceRegistry(),
      telemetry: createNoopTelemetryService(),
      dataDir: await mkdtemp(join(tmpdir(), "bb-dev-build-problems-")),
      appVersion: "0.9.0",
    },
  });
}

describe("plugin dev build problems", () => {
  it("labels problems by build target and clears each target independently", async () => {
    const runtime = await createRuntime();
    runtime.setStatus("demo", "running", null);

    runtime.setDevBuildProblem("demo", "host", "boom in host entry");
    expect(runtime.statuses.get("demo")?.detail).toBe(
      "host bundle build failed: boom in host entry",
    );

    runtime.setDevBuildProblem("demo", "frontend", "boom in app entry");
    expect(runtime.statuses.get("demo")?.detail).toBe(
      "frontend bundle build failed: boom in app entry; host bundle build failed: boom in host entry",
    );

    runtime.setDevBuildProblem("demo", "frontend", null);
    expect(runtime.statuses.get("demo")?.detail).toBe(
      "host bundle build failed: boom in host entry",
    );

    runtime.setDevBuildProblem("demo", "host", null);
    expect(runtime.statuses.get("demo")?.detail).toBeNull();
    expect(runtime.statuses.get("demo")?.status).toBe("running");
  });

  it("keeps build problems appended to later status updates until cleared", async () => {
    const runtime = await createRuntime();
    runtime.setStatus("demo", "running", null);
    runtime.setDevBuildProblem("demo", "host", "boom");

    runtime.setStatus("demo", "degraded", "service crashed");
    expect(runtime.statuses.get("demo")?.detail).toBe(
      "service crashed; host bundle build failed: boom",
    );

    runtime.setDevBuildProblem("demo", "host", null);
    expect(runtime.statuses.get("demo")?.detail).toBe("service crashed");
  });

  it("clears all per-plugin state on forget and ignores late callbacks", async () => {
    const runtime = await createRuntime();
    const { store } = runtime;
    store.setStatus("demo", "running", null);
    store.setDevBuildProblem("demo", "host", "boom");
    store.setNeedsConfiguration("demo", "missing token");
    store.addHungService("demo", "worker");
    const unsubscribe = store.subscribeStatus("demo", () => {});

    expect(store.hasAnyState("demo")).toBe(true);
    store.forget("demo");
    expect(store.hasAnyState("demo")).toBe(false);

    // Late callbacks from a removed plugin must not resurrect a state slot.
    unsubscribe();
    const untrack = store.trackInvocation("demo", Promise.resolve());
    store.recordHandlerCall("demo", 12, false);
    expect(store.shouldLogHandlerFailure("demo", "err", 100, 60_000)).toBe(
      false,
    );
    expect(store.markStaleCallbackLogged("demo")).toBe(false);
    untrack();
    expect(store.hasAnyState("demo")).toBe(false);
  });
});
