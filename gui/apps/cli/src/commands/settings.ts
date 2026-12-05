import { Command } from "commander";
import { z } from "zod";
import {
  appSettingsSchema,
  appShortcutSchema,
  completedTurnDisplaySchema,
  describeUiPreference,
  experimentKeySchema,
  experimentsSchema,
  isUiPreferenceKey,
  keyboardCommandIdSchema,
  parseUiPreferenceValue,
  UI_PREFERENCE_KEYS,
  type AppSettings,
  type AppShortcut,
  type CompletedTurnDisplay,
  type Experiments,
  type UiPreferenceKey,
  type UiPreferenceValue,
} from "@cloudroom/domain";
import { RoomHttpError } from "@cloudroom/sdk";
import type { SystemProviderInfo } from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";
import { resolveMachineHostId, resolveMachineTargetOption } from "./machine.js";

const ALLOWED_MODIFIERS = new Set([
  "mod",
  "meta",
  "control",
  "ctrl",
  "alt",
  "shift",
]);

interface TurnDisplayRow {
  completedTurnDisplay: CompletedTurnDisplay;
  displayName: string;
  providerDefault: CompletedTurnDisplay;
  providerId: string;
  source: "setting" | "provider-default";
}

function parseBoolWord(raw: string): boolean {
  if (raw === "true" || raw === "on") return true;
  if (raw === "false" || raw === "off") return false;
  throw new Error("value must be true, false, on, or off.");
}

function parseShortcutSpec(raw: string): AppShortcut {
  const tokens = raw
    .split("+")
    .map((t) => t.trim())
    .filter(Boolean);
  const key = tokens.pop();
  if (!key) throw new Error("shortcut must include a key.");
  const mods = new Set(tokens.map((t) => t.toLowerCase()));
  for (const mod of mods) {
    if (!ALLOWED_MODIFIERS.has(mod)) {
      throw new Error(`Unknown shortcut modifier '${mod}'.`);
    }
  }
  return appShortcutSchema.parse({
    key,
    mod: mods.has("mod"),
    meta: mods.has("meta"),
    control: mods.has("control") || mods.has("ctrl"),
    alt: mods.has("alt"),
    shift: mods.has("shift"),
  });
}

function parseJsonOrStringCandidates(raw: string, allowOnOff: boolean): unknown[] {
  if (allowOnOff && raw === "on") return [true, raw];
  if (allowOnOff && raw === "off") return [false, raw];
  try {
    return [JSON.parse(raw), raw];
  } catch {
    return [raw];
  }
}

function applyGeneralSetting(
  current: AppSettings,
  key: string,
  raw: string,
): AppSettings {
  const keyCheck = appSettingsSchema.keyof().safeParse(key);
  if (!keyCheck.success) {
    const known = appSettingsSchema.keyof().options.join(", ");
    throw new Error(`Unknown general setting '${key}'. Known settings: ${known}.`);
  }
  for (const candidate of parseJsonOrStringCandidates(raw, true)) {
    const next = appSettingsSchema.strip().safeParse({
      ...current,
      [keyCheck.data]: candidate,
    });
    if (next.success) return next.data;
  }
  throw new Error(
    `Invalid value '${raw}' for '${keyCheck.data}'. Booleans take true, false, on, or off, null clears a nullable setting, and structured values take JSON.`,
  );
}

function buildTurnDisplayRow(
  settings: AppSettings,
  provider: SystemProviderInfo,
): TurnDisplayRow {
  const override = settings.providerCompletedTurnDisplay[provider.id];
  return {
    providerId: provider.id,
    displayName: provider.displayName,
    completedTurnDisplay: override ?? provider.completedTurnDisplay,
    providerDefault: provider.completedTurnDisplay,
    source: override === undefined ? "provider-default" : "setting",
  };
}

function renderTurnDisplayTable(rows: readonly TurnDisplayRow[]): void {
  const cells = rows.map((r) => [
    r.providerId,
    r.displayName,
    r.completedTurnDisplay,
    r.source === "setting" ? "setting" : "provider default",
  ]);
  printBorderlessTable(
    {
      head: ["ID", "Name", "Finished turns", "Source"],
      colWidths: columnWidths(cells, [2, 4, 14, 6]),
      trimTrailingWhitespace: true,
    },
    cells,
  );
}

function applyTurnDisplayOverride(
  settings: AppSettings,
  providerId: string,
  rawDisplay: string,
): AppSettings {
  let nextVal: CompletedTurnDisplay | null;
  if (rawDisplay === "default") {
    nextVal = null;
  } else {
    const parsed = completedTurnDisplaySchema.safeParse(rawDisplay);
    if (!parsed.success) {
      throw new Error(
        `Invalid finished turn display '${rawDisplay}'. Use collapse, flat, or default.`,
      );
    }
    nextVal = parsed.data;
  }
  const nextMap = { ...settings.providerCompletedTurnDisplay };
  if (nextVal === null) delete nextMap[providerId];
  else nextMap[providerId] = nextVal;
  return appSettingsSchema.strip().parse({
    ...settings,
    providerCompletedTurnDisplay: nextMap,
  });
}

function applyExperimentToggle(
  current: Experiments,
  key: string,
  raw: string,
): Experiments {
  const flag = parseBoolWord(raw);
  const keyCheck = experimentKeySchema.safeParse(key);
  if (!keyCheck.success) throw new Error(`Unknown experiment '${key}'.`);
  return experimentsSchema.parse({ ...current, [keyCheck.data]: flag });
}

function assertUiPrefKey(key: string): UiPreferenceKey {
  if (isUiPreferenceKey(key)) return key;
  throw new Error(
    `Unknown UI preference '${key}'. Known preferences: ${UI_PREFERENCE_KEYS.join(", ")}.`,
  );
}

function parseUiPref<K extends UiPreferenceKey>(
  key: K,
  raw: string,
): UiPreferenceValue<K> {
  let errMsg = "";
  for (const candidate of parseJsonOrStringCandidates(raw, false)) {
    const res = parseUiPreferenceValue(key, candidate);
    if (res.success) return res.value;
    errMsg = res.message;
  }
  throw new Error(
    `Invalid value '${raw}' for '${key}': ${errMsg}. Lists and null take JSON; plain strings may be unquoted.`,
  );
}

export function registerSettingsCommands(
  program: Command,
  getUrl: () => string,
): void {
  const settings = program
    .command("settings")
    .description("Inspect and update Cloudroom settings");

  settings
    .command("show")
    .description("Show server-backed settings and feature state")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const cfg = await createCliRoomSdk(getUrl()).system.config();
        if (outputJson(opts, cfg)) return;
        console.log(JSON.stringify(cfg, null, 2));
      }),
    );

  settings
    .command("ai-services")
    .description(
      "Show the AI-service settings (ROOM_INFERENCE, ROOM_INFERENCE_FALLBACK, ROOM_TRANSCRIPTION) and the plugin services they may name",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const { aiServices } = await createCliRoomSdk(getUrl()).system.config();
        if (outputJson(opts, aiServices)) return;
        console.log(`ROOM_INFERENCE          ${aiServices.inference}`);
        console.log(`ROOM_INFERENCE_FALLBACK ${aiServices.inferenceFallback}`);
        console.log(`ROOM_TRANSCRIPTION      ${aiServices.transcription}`);
        console.log("");
        if (aiServices.services.length === 0) {
          console.log("No plugin registers an AI service.");
          return;
        }
        console.log(
          "Registered services (<id>/<model> in the settings above):",
        );
        for (const svc of aiServices.services) {
          console.log(
            `  ${svc.id}  ${svc.displayName}  [${svc.kinds.join(", ")}]  plugin ${svc.pluginId}`,
          );
        }
      }),
    );

  settings
    .command("general <key> <value>")
    .description("Set a Settings → General preference")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (key: string, value: string, opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const cfg = await sdk.system.config();
        const updated = await sdk.system.updateGeneralSettings(
          applyGeneralSetting(cfg.generalSettings, key, value),
        );
        if (outputJson(opts, updated)) return;
        console.log(`${key} updated`);
      }),
    );

  settings
    .command("completed-turns [providerId] [display]")
    .description(
      "Show or set whether each provider's finished turns collapse or stay flat (collapse, flat, or default)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          providerId: string | undefined,
          display: string | undefined,
          opts: JsonOutputOptions,
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const [cfg, providers] = await Promise.all([
            sdk.system.config(),
            sdk.providers.list(),
          ]);

          if (providerId === undefined) {
            const rows = providers.map((p) =>
              buildTurnDisplayRow(cfg.generalSettings, p),
            );
            if (outputJson(opts, rows)) return;
            if (rows.length === 0) {
              console.log("No providers available");
              return;
            }
            renderTurnDisplayTable(rows);
            return;
          }

          const provider = providers.find((p) => p.id === providerId);
          if (!provider) {
            const ids = providers.map((p) => p.id).join(", ");
            throw new Error(
              `Unknown provider '${providerId}'. Known providers: ${ids}.`,
            );
          }

          if (display === undefined) {
            const row = buildTurnDisplayRow(cfg.generalSettings, provider);
            if (outputJson(opts, row)) return;
            renderTurnDisplayTable([row]);
            return;
          }

          const updated = await sdk.system.updateGeneralSettings(
            applyTurnDisplayOverride(cfg.generalSettings, provider.id, display),
          );
          const row = buildTurnDisplayRow(updated, provider);
          if (outputJson(opts, row)) return;
          const src = row.source === "setting" ? "setting" : "provider default";
          console.log(
            `${provider.id} finished turns: ${row.completedTurnDisplay} (${src})`,
          );
        },
      ),
    );

  registerUiPreferenceSubcommands(settings, getUrl);

  settings
    .command("experiment <key> <value>")
    .description("Set an experiment value")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (key: string, value: string, opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const cfg = await sdk.system.config();
        const updated = await sdk.system.updateExperiments(
          applyExperimentToggle(cfg.experiments, key, value),
        );
        if (outputJson(opts, updated)) return;
        console.log(`${key} updated`);
      }),
    );

  registerKeyboardSubcommands(settings, getUrl);

  const trajectorySchema = z.object({
    observedAt: z.number(),
    series: z.array(
      z.object({
        id: z.string(),
        providerId: z.string(),
        displayName: z.string(),
        accountLabel: z.nullable(z.string()),
        windowLabel: z.string(),
        bucket: z.enum(["5h", "24h", "7d"]),
        usedPct: z.number(),
        elapsedPct: z.number(),
        paceRatio: z.number(),
        burnPctPerHour: z.number(),
        projectedAtReset: z.number(),
        hitElapsedPct: z.number(),
        hitsInMs: z.nullable(z.number()),
        resetsAt: z.string(),
        resetsInMs: z.number(),
        points: z.array(z.tuple([z.number(), z.number()])),
      }),
    ),
  });
  const formatSpan = (ms: number): string => {
    const mins = Math.max(0, Math.round(ms / 60_000));
    if (mins === 0) return "now";
    if (mins < 60) return `${mins}m`;
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hrs < 48) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
    const days = Math.floor(hrs / 24);
    const remHrs = hrs % 24;
    return remHrs > 0 ? `${days}d ${remHrs}h` : `${days}d`;
  };

  settings
    .command("usage")
    .description("Show provider usage limits (add --trajectory for burn pace & ETA)")
    .option(
      "--machine <id-or-name>",
      "Machine whose provider usage should be shown",
    )
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--trajectory", "Show plan burn rate and projected time to 100%")
    .option("--force", "Refresh provider usage before computing trajectory (use with --trajectory)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          opts: JsonOutputOptions & {
            host?: string;
            machine?: string;
            trajectory?: boolean;
            force?: boolean;
          },
        ) => {
          const url = getUrl();
          if (opts.trajectory) {
            const data = await createCliRoomSdk(url).plugins.callRpc({
              pluginId: "provider-usage",
              method: "getTrajectory",
              input: { force: Boolean(opts.force) },
              outputSchema: trajectorySchema,
            });
            if (outputJson(opts, data)) return;
            if (data.series.length === 0) {
              console.log("No active plan limits tracked yet.");
              return;
            }
            const head = ["Plan", "Win", "Used", "Pace", "Forecast", "Resets"];
            const rows = data.series.map((s) => {
              const early = s.elapsedPct < 5 && s.usedPct < 100;
              return [
                s.accountLabel ? `${s.displayName} (${s.accountLabel})` : s.displayName,
                s.bucket,
                `${Math.round(s.usedPct)}%`,
                early ? "—" : `${s.paceRatio.toFixed(1)}x`,
                early
                  ? "too early"
                  : s.hitsInMs !== null
                    ? s.hitsInMs === 0
                      ? "at 100% now"
                      : `hits 100% in ${formatSpan(s.hitsInMs)}`
                    : `~${s.projectedAtReset}% at reset`,
                `in ${formatSpan(s.resetsInMs)}`,
              ];
            });
            printBorderlessTable(
              { head, colWidths: columnWidths(rows, head.map((h) => h.length)), trimTrailingWhitespace: true },
              rows,
            );
            return;
          }
          const target = resolveMachineTargetOption(opts);
          const hostId =
            target !== undefined
              ? await resolveMachineHostId({ serverUrl: url, target })
              : undefined;
          const res = await createCliRoomSdk(url).system.usageLimits(
            hostId !== undefined ? { hostId } : {},
          );
          if (outputJson(opts, res)) return;
          console.log(JSON.stringify(res, null, 2));
        },
      ),
    );

  settings
    .command("version")
    .description("Check the running and latest Cloudroom versions")
    .option("--force", "Bypass the latest-version cache")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions & { force?: boolean }) => {
        const res = await createCliRoomSdk(getUrl()).system.version({
          force: opts.force,
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  settings
    .command("reload")
    .description("Reload Cloudroom's managed configuration")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).system.reloadConfig();
        if (outputJson(opts, res)) return;
        console.log("Configuration reloaded");
      }),
    );
}

function registerUiPreferenceSubcommands(
  settings: Command,
  getUrl: () => string,
): void {
  const ui = settings
    .command("ui")
    .description(
      "Manage server-synced UI preferences such as sidebar layout and navigation",
    );

  ui.command("list")
    .description("List every UI preference with its value and revision")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const res =
          await createCliRoomSdk(getUrl()).system.uiPreferences.list();
        if (outputJson(opts, res)) return;
        for (const key of UI_PREFERENCE_KEYS) {
          const entry = res.preferences[key];
          console.log(
            `${key}  ${JSON.stringify(entry.value)}  (revision ${entry.revision})`,
          );
          console.log(`  ${describeUiPreference(key)}`);
        }
      }),
    );

  ui.command("get <key>")
    .description("Show one UI preference")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (rawKey: string, opts: JsonOutputOptions) => {
        const key = assertUiPrefKey(rawKey);
        const { preferences } =
          await createCliRoomSdk(getUrl()).system.uiPreferences.list();
        const entry = preferences[key];
        if (outputJson(opts, { key, ...entry })) return;
        console.log(JSON.stringify(entry.value));
      }),
    );

  ui.command("set <key> <value>")
    .description("Set a UI preference; lists and null take JSON")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (rawKey: string, value: string, opts: JsonOutputOptions) => {
        const key = assertUiPrefKey(rawKey);
        const parsed = parseUiPref(key, value);
        const sdk = createCliRoomSdk(getUrl());
        const attemptSet = async () => {
          const { preferences } = await sdk.system.uiPreferences.list();
          return sdk.system.uiPreferences.set({
            expectedRevision: preferences[key].revision,
            key,
            value: parsed,
          });
        };
        let res;
        try {
          res = await attemptSet();
        } catch (err) {
          if (err instanceof RoomHttpError && err.status === 409) {
            res = await attemptSet();
          } else {
            throw err;
          }
        }
        if (outputJson(opts, res)) return;
        console.log(`${key} updated`);
      }),
    );

  ui.command("reset <key>")
    .description("Reset a UI preference to its default")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (rawKey: string, opts: JsonOutputOptions) => {
        const key = assertUiPrefKey(rawKey);
        const res = await createCliRoomSdk(
          getUrl(),
        ).system.uiPreferences.reset({ key });
        if (outputJson(opts, res)) return;
        console.log(`${key} reset`);
      }),
    );
}

function registerKeyboardSubcommands(
  settings: Command,
  getUrl: () => string,
): void {
  const kb = settings
    .command("keyboard")
    .description("Manage keyboard settings and shortcut overrides");

  kb.command("hints <value>")
    .description("Show or hide held-modifier shortcut hints")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (value: string, opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const cfg = await sdk.system.config();
        const updated = await sdk.system.updateGeneralSettings(
          applyGeneralSetting(cfg.generalSettings, "showKeyboardHints", value),
        );
        if (outputJson(opts, updated)) return;
        console.log("Keyboard hint visibility updated");
      }),
    );

  kb.command("list")
    .description("List effective keybindings and overrides")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const cfg = await createCliRoomSdk(getUrl()).system.config();
        const payload = {
          bindings: cfg.keybindings,
          overrides: cfg.keybindingOverrides,
        };
        if (outputJson(opts, payload)) return;
        console.log(JSON.stringify(payload, null, 2));
      }),
    );

  kb.command("set <command> <shortcut>")
    .description("Set a command shortcut; use 'disabled' to clear it")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (rawCommand: string, shortcut: string, opts: JsonOutputOptions) => {
          const command = keyboardCommandIdSchema.parse(rawCommand);
          const sdk = createCliRoomSdk(getUrl());
          const cfg = await sdk.system.config();
          const next = [
            ...cfg.keybindingOverrides.filter((o) => o.command !== command),
            {
              command,
              shortcut:
                shortcut === "disabled" ? null : parseShortcutSpec(shortcut),
            },
          ];
          const updated = await sdk.system.updateKeyboardSettings(next);
          if (outputJson(opts, updated)) return;
          console.log(`Shortcut for ${command} updated`);
        },
      ),
    );

  kb.command("reset [command]")
    .description("Reset one command override or all keyboard overrides")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (rawCommand: string | undefined, opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const cfg = await sdk.system.config();
        const next =
          rawCommand === undefined
            ? []
            : cfg.keybindingOverrides.filter(
                (o) => o.command !== keyboardCommandIdSchema.parse(rawCommand),
              );
        const updated = await sdk.system.updateKeyboardSettings(next);
        if (outputJson(opts, updated)) return;
        console.log(
          rawCommand
            ? `Shortcut for ${rawCommand} reset`
            : "Keyboard overrides reset",
        );
      }),
    );
}
