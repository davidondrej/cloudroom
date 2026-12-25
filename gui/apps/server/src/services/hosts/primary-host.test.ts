import { afterEach, describe, expect, it } from "vitest";
import { updateHost } from "@cloudroom/db";
import {
  seedHost,
  seedHostSession,
  seedPrimaryHost,
} from "../../../test/helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../../../test/helpers/test-app.js";
import { ApiError } from "../../errors.js";
import {
  assertUsableHostId,
  isPrimaryHost,
  resolvePrimaryHostId,
} from "./primary-host.js";

let harness: TestAppHarness | undefined;

afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

function expectApiError(
  operation: () => void,
  expected: { code: string; message?: string; status: number },
): void {
  try {
    operation();
  } catch (error) {
    if (!(error instanceof ApiError)) {
      throw error;
    }
    expect(error.status).toBe(expected.status);
    expect(error.body.code).toBe(expected.code);
    if (expected.message !== undefined) {
      expect(error.body.message).toBe(expected.message);
    }
    return;
  }
  throw new Error("Expected operation to throw ApiError");
}

describe("assertUsableHostId", () => {
  it("accepts a non-primary public host", async () => {
    harness = await createTestAppHarness();
    const { host: primary } = seedHostSession(harness.deps, {
      name: "primary",
    });
    const { host: secondary } = seedHostSession(harness.deps, {
      name: "secondary",
    });
    seedPrimaryHost(harness.deps, primary.id);
    const deps = harness.deps;

    expect(() =>
      assertUsableHostId(deps, { hostId: secondary.id }),
    ).not.toThrow();
  });

  it("returns 404 for an unknown host", async () => {
    harness = await createTestAppHarness();
    const { host: primary } = seedHostSession(harness.deps, {
      name: "primary",
    });
    seedPrimaryHost(harness.deps, primary.id);
    const deps = harness.deps;

    expectApiError(
      () => assertUsableHostId(deps, { hostId: "host_does_not_exist" }),
      { code: "host_not_found", status: 404 },
    );
  });

  it("keeps default host resolution pinned to the primary", async () => {
    harness = await createTestAppHarness();
    const { host: primary } = seedHostSession(harness.deps, {
      name: "primary",
    });
    seedHostSession(harness.deps, { name: "secondary" });
    seedPrimaryHost(harness.deps, primary.id);

    expect(resolvePrimaryHostId(harness.deps)).toBe(primary.id);
  });

  it("resolves a provider-made machine when it is configured as primary", async () => {
    harness = await createTestAppHarness();
    const { host: providerMachine } = seedHostSession(harness.deps, {
      name: "sandbox",
    });
    seedHostSession(harness.deps, { name: "laptop" });
    seedPrimaryHost(harness.deps, providerMachine.id);

    expect(resolvePrimaryHostId(harness.deps)).toBe(providerMachine.id);
  });
});

describe("isPrimaryHost", () => {
  it("matches only the configured primary host and rejects non-primary or Connect hosts", async () => {
    harness = await createTestAppHarness();
    const { host: primary } = seedHostSession(harness.deps, {
      id: "host_primary",
      name: "primary",
    });
    const { host: lanRemote } = seedHostSession(harness.deps, {
      id: "host_lan_remote",
      name: "lan-remote",
    });
    const connectRemote = seedHost(harness.deps, {
      id: "host_connect_remote",
      name: "connect-remote",
      connectMachineId: "machine_1",
    });
    seedPrimaryHost(harness.deps, primary.id);

    expect(isPrimaryHost(harness.deps, primary.id)).toBe(true);
    expect(isPrimaryHost(harness.deps, lanRemote.id)).toBe(false);
    expect(isPrimaryHost(harness.deps, connectRemote.id)).toBe(false);

    updateHost(harness.db, harness.deps.hub, primary.id, {
      phase: "removing",
    });
    expect(isPrimaryHost(harness.deps, primary.id)).toBe(false);
  });

  it("fails closed when host-id is absent and a Connect host or multiple hosts exist", async () => {
    harness = await createTestAppHarness();
    const connectOnly = seedHost(harness.deps, {
      id: "host_connect_only",
      connectMachineId: "machine_only",
    });
    expect(isPrimaryHost(harness.deps, connectOnly.id)).toBe(false);

    const { host: first } = seedHostSession(harness.deps, { id: "host_a" });
    const { host: second } = seedHostSession(harness.deps, { id: "host_b" });
    expect(isPrimaryHost(harness.deps, first.id)).toBe(false);
    expect(isPrimaryHost(harness.deps, second.id)).toBe(false);
  });
});
