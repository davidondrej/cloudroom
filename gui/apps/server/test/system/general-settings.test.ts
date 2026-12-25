import { describe, expect, it } from "vitest";
import { getAppSettings } from "@cloudroom/db";
import {
  appSettingsSchema,
  completedTurnDisplaySchema,
  defaultAppSettings,
} from "@cloudroom/domain";
import { systemConfigResponseSchema } from "@cloudroom/server-contract";
import { z } from "zod";
import { readJson } from "../helpers/json.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("general settings", () => {
  it("defaults general settings in /system/config", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request("/api/v1/system/config");
      expect(response.status).toBe(200);
      const body = systemConfigResponseSchema.parse(await readJson(response));
      expect(body.generalSettings).toEqual({
        ...defaultAppSettings,
        showUnhandledProviderEvents: false,
        providerCompletedTurnDisplay: {},
        providerOrder: [],
      });
      expect(body.generalSettings.steerActiveThreadOnEnter).toBe(false);
      expect(body.primaryHostId).toBeNull();
    });
  });

  it("persists a PUT and reflects it in /system/config", async () => {
    await withTestHarness(async (harness) => {
      const put = await harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...defaultAppSettings,
          showKeyboardHints: false,
          steerActiveThreadOnEnter: true,
          // Older apps still send retired settings; they are ignored.
          providerCompletedTurnDisplay: { codex: "flat" },
          providerOrder: ["pi", "codex"],
          defaultProviderId: "pi",
        }),
      });
      expect(put.status).toBe(200);
      expect(
        appSettingsSchema
          .extend({
            showUnhandledProviderEvents:
              appSettingsSchema.shape.showDiagnosticEvents,
            providerCompletedTurnDisplay: z.record(
              z.string().min(1),
              completedTurnDisplaySchema,
            ),
            providerOrder: z.array(z.string()),
          })
          .parse(await readJson(put)),
      ).toEqual({
        ...defaultAppSettings,
        showKeyboardHints: false,
        steerActiveThreadOnEnter: true,
        defaultProviderId: "pi",
        showUnhandledProviderEvents: false,
        providerCompletedTurnDisplay: {},
        providerOrder: [],
      });
      expect(getAppSettings(harness.db)).toEqual({
        ...defaultAppSettings,
        showKeyboardHints: false,
        steerActiveThreadOnEnter: true,
        defaultProviderId: "pi",
      });

      const config = await harness.app.request("/api/v1/system/config");
      const parsedConfig = systemConfigResponseSchema.parse(
        await readJson(config),
      );
      expect(parsedConfig.generalSettings).toEqual({
        ...defaultAppSettings,
        showUnhandledProviderEvents: false,
        showKeyboardHints: false,
        steerActiveThreadOnEnter: true,
        defaultProviderId: "pi",
        providerCompletedTurnDisplay: {},
        providerOrder: [],
      });
    });
  });

  it("rejects payloads that are not the full general settings object", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });
  });

  it("rejects unknown general settings fields", async () => {
    await withTestHarness(async (harness) => {
      const response = await harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...defaultAppSettings,
          unused: true,
        }),
      });
      expect(response.status).toBe(400);
    });
  });
});

it("accepts old SDK payloads and round-trips edits through either setting name", async () => {
  await withTestHarness(async (harness) => {
    const { showDiagnosticEvents, ...legacy } = defaultAppSettings;
    expect(showDiagnosticEvents).toBe(false);
    const update = async (settings: object) => {
      const response = await harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
      });
      expect(response.status).toBe(200);
      return appSettingsSchema
        .extend({
          showUnhandledProviderEvents:
            appSettingsSchema.shape.showDiagnosticEvents,
          providerCompletedTurnDisplay: z.record(
            z.string().min(1),
            completedTurnDisplaySchema,
          ),
          providerOrder: z.array(z.string()),
        })
        .parse(await readJson(response));
    };
    const enabled = await update({
      ...legacy,
      showUnhandledProviderEvents: true,
    });
    expect(enabled.showDiagnosticEvents).toBe(true);
    const disabled = await update({
      ...enabled,
      showUnhandledProviderEvents: false,
    });
    expect(disabled.showDiagnosticEvents).toBe(false);
    const newEnabled = await update({
      ...disabled,
      showDiagnosticEvents: true,
    });
    expect(newEnabled.showUnhandledProviderEvents).toBe(true);
    expect(getAppSettings(harness.db).showDiagnosticEvents).toBe(true);
  });
});

it("preserves telemetry opt-out when older clients update other settings", async () => {
  await withTestHarness(async (harness) => {
    const put = (settings: object) =>
      harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
      });
    expect(
      (await put({ ...defaultAppSettings, telemetryEnabled: false })).status,
    ).toBe(200);
    expect(getAppSettings(harness.db).telemetryEnabled).toBe(false);
    const { telemetryEnabled, ...legacy } = defaultAppSettings;
    expect(telemetryEnabled).toBe(true);
    expect((await put({ ...legacy, showKeyboardHints: false })).status).toBe(
      200,
    );
    const config = systemConfigResponseSchema.parse(
      await readJson(await harness.app.request("/api/v1/system/config")),
    );
    expect(config.generalSettings.telemetryEnabled).toBe(false);
    expect(config.generalSettings.showKeyboardHints).toBe(false);
  });
});

it("keeps Command Guard and Mac command review on when a relayed phone tries to turn them off", async () => {
  await withTestHarness(async (harness) => {
    const put = (settings: object) =>
      harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json", "x-room-gate-auth": "session" },
        body: JSON.stringify({ ...defaultAppSettings, ...settings }),
      });
    expect((await put({ commandGuardEnabled: false })).status).toBe(403);
    expect((await put({ macCommandReviewEnabled: false })).status).toBe(403);
    expect((await put({ showKeyboardHints: false })).status).toBe(200);
    expect(getAppSettings(harness.db)).toMatchObject({
      commandGuardEnabled: true,
      macCommandReviewEnabled: true,
      showKeyboardHints: false,
    });
  });
});

it("never lets a relayed save undo a desktop save that turned Command Guard on meanwhile", async () => {
  await withTestHarness(async (harness) => {
    const put = (settings: object, headers: Record<string, string> = {}) =>
      harness.app.request("/api/v1/settings/general", {
        method: "PUT",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ ...defaultAppSettings, ...settings }),
      });
    const off = { commandGuardEnabled: false, macCommandReviewEnabled: false };
    expect((await put(off)).status).toBe(200);
    // The phone's review write awaits a file; the desktop's guard save lands during it.
    const [phone, desktop] = await Promise.all([
      put({ ...off, macCommandReviewEnabled: true }, { "x-room-gate-auth": "session" }),
      put({ ...off, commandGuardEnabled: true }),
    ]);
    expect([phone.status, desktop.status]).toEqual([200, 200]);
    expect(getAppSettings(harness.db)).toMatchObject({ commandGuardEnabled: true, macCommandReviewEnabled: true });
  });
});
