import { describe, expect, it } from "vitest";
import type {
  ProviderCliStatus,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { makeHost } from "@cloudroom/test-helpers/domain-fixtures";
import {
  buildUpdateInventoryProviderIssues,
  updateInventoryHosts,
} from "./useUpdateInventory";

function providerStatus(
  displayName: string,
  overrides: Partial<ProviderCliStatus> = {},
): ProviderCliStatus {
  return {
    displayName,
    executableName: displayName.toLowerCase(),
    executablePath: `/usr/local/bin/${displayName.toLowerCase()}`,
    installed: true,
    installSource: "npmGlobal",
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
    minimumSupportedVersion: null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction: null,
    needsUpdate: false,
    versionUnsupported: false,
    ...overrides,
  };
}

describe("buildUpdateInventoryProviderIssues", () => {
  it("omits a removed provider even when its cached status still offers an update", () => {
    const update: Partial<ProviderCliStatus> = {
      latestVersion: "1.1.0",
      needsUpdate: true,
      installAction: { kind: "update", label: "Update", command: "update" },
    };
    const status = {
      "acp-hermes-agent": providerStatus("Hermes Agent", update),
      codex: providerStatus("Codex", update),
    };

    expect(
      buildUpdateInventoryProviderIssues(status, ["acp-hermes-agent"]),
    ).toMatchObject([{ provider: "codex" }]);
  });

  it("includes Cursor updates in the machine inventory", () => {
    const status: ProviderCliStatusResponse = {
      codex: providerStatus("Codex"),
      "claude-code": providerStatus("Claude Code"),
      "acp-cursor": providerStatus("Cursor", {
        latestVersion: "1.1.0",
        needsUpdate: true,
      }),
    };

    expect(buildUpdateInventoryProviderIssues(status)).toMatchObject([
      {
        provider: "acp-cursor",
        title: "Cursor update available",
      },
    ]);
  });
});

describe("updateInventoryHosts", () => {
  it("omits machines from ephemeral providers", () => {
    const modal = makeHost({
      id: "host_modal",
      type: "ephemeral",
      machineProviderId: "modal-sandbox",
    });
    const persistent = makeHost({
      id: "host_persistent",
      machineProviderId: "persistent-cloud",
    });
    const manual = makeHost({ id: "host_manual" });
    expect(updateInventoryHosts([modal, persistent, manual])).toEqual(
      [persistent, manual],
    );
  });
});
