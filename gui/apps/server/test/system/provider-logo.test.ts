import { describe, expect, it } from "vitest";
import { createProviderRegistryService } from "../../src/services/providers/provider-registry.js";
import { readJson } from "../helpers/json.js";
import {
  configuredAcpProvider,
  registerFirstPartyProviders,
} from "../helpers/provider-registry.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("provider logos", () => {
  it("waits for startup provider registration before serving or 404ing a logo", async () => {
    await withTestHarness({ seedFirstPartyProviders: false }, async (harness) => {
      const registry = createProviderRegistryService({
        deferRegistrationsSettled: true,
      });
      harness.deps.providerRegistry = registry;

      const pendingLogo = harness.app.request(
        "/api/v1/system/providers/acp-antigravity/logo",
      );
      const pendingMissing = harness.app.request(
        "/api/v1/system/providers/acp-not-a-provider/logo",
      );
      await registerFirstPartyProviders(registry, {
        excludePluginIds: ["provider-claude-code", "provider-codex", "provider-pi"],
      });

      const response = await pendingLogo;
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expect((await response.text()).length).toBeGreaterThan(0);

      registry.markRegistrationsSettled();
      expect((await pendingMissing).status).toBe(404);
    });
  });

  it("serves the icon a plugin registered", async () => {
    await withTestHarness({}, async (harness) => {
      const response = await harness.app.request(
        "/api/v1/system/providers/acp-cursor/logo",
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/svg+xml");
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect((await response.text()).length).toBeGreaterThan(0);
    });
  });

  it("returns 404 for a provider that registered no icon bytes", async () => {
    await withTestHarness(
      {
        extraProviders: [
          await configuredAcpProvider({
            id: "example-agent",
            displayName: "Example Agent",
            command: "example-agent",
            args: ["acp"],
          }),
        ],
      },
      async (harness) => {
        const response = await harness.app.request(
          "/api/v1/system/providers/acp-example-agent/logo",
        );
        expect(response.status).toBe(404);
        expect(await readJson(response)).toMatchObject({
          code: "provider_logo_not_found",
        });
      },
    );
  });

  it("returns 404 for an unknown provider id", async () => {
    await withTestHarness({}, async (harness) => {
      const response = await harness.app.request(
        "/api/v1/system/providers/acp-not-a-provider/logo",
      );
      expect(response.status).toBe(404);
    });
  });
});
