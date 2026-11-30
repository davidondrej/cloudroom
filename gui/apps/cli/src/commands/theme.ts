import { Command } from "commander";
import {
  builtInThemes,
  defaultAppTheme,
  defaultFaviconColor,
  FAVICON_COLORS,
  faviconColorPreferenceSchema,
  isBuiltInThemeId,
  type AppTheme,
  type FaviconColorPreference,
} from "@cloudroom/domain";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { outputJson, type JsonOutputOptions } from "./helpers.js";

function parseFaviconPref(raw: string): FaviconColorPreference {
  const res = faviconColorPreferenceSchema.safeParse(raw);
  if (res.success) return res.data;
  throw new Error(
    `Invalid favicon color '${raw}'. Expected one of: default, ${FAVICON_COLORS.join(", ")}.`,
  );
}

function labelTheme(t: AppTheme): string {
  if (!isBuiltInThemeId(t.themeId)) {
    return `Custom theme '${t.themeId}' (${t.customCss?.length ?? 0} bytes)`;
  }
  const builtIn = builtInThemes.find((b) => b.id === t.themeId);
  return builtIn ? `${builtIn.name} (${builtIn.id})` : t.themeId;
}

function labelCodeTheme(t: AppTheme): string {
  const { dark, light } = t.resolvedCodeTheme;
  return dark === light ? dark : `${dark} / ${light}`;
}

export function registerThemeCommands(
  program: Command,
  getUrl: () => string,
): void {
  const theme = program
    .command("theme")
    .description("Manage the app theme and favicon color");

  theme
    .command("list")
    .description("List built-in and custom themes and the active palette")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const cat = await createCliRoomSdk(getUrl()).theme.catalog();
        if (
          outputJson(opts, {
            active: cat.active,
            builtInThemes,
            custom: cat.custom,
            plugins: cat.plugins,
            dir: cat.dir,
          })
        ) {
          return;
        }

        const activeId = cat.active.themeId;
        console.log("");
        console.log("Built-in:");
        for (const b of builtInThemes) {
          console.log(
            `${activeId === b.id ? "*" : " "} ${b.id.padEnd(12)} ${b.description}`,
          );
        }
        console.log("");
        console.log(`Custom (${cat.dir}):`);
        if (cat.custom.length === 0) {
          console.log(
            "  (none — create <name>/theme.css under that directory)",
          );
        } else {
          for (const name of cat.custom) {
            console.log(`${activeId === name ? "*" : " "} ${name}`);
          }
        }
        console.log("");
        console.log("Plugins:");
        if (cat.plugins.length === 0) {
          console.log("  (none)");
        } else {
          for (const p of cat.plugins) {
            console.log(
              `${activeId === p.id ? "*" : " "} ${p.id.padEnd(24)} ${p.name}`,
            );
          }
        }
        console.log("");
        console.log(`Active: ${labelTheme(cat.active)}`);
        console.log(`Favicon color: ${cat.active.faviconColor}`);
        console.log(`Code theme: ${labelCodeTheme(cat.active)}`);
      }),
    );

  theme
    .command("set <id>")
    .description(
      "Switch to a built-in, custom, or plugin-contributed theme by id",
    )
    .option(
      "--favicon-color <color>",
      "Set the favicon color in the same appearance update",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string,
          opts: JsonOutputOptions & { faviconColor?: string },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const updated =
            opts.faviconColor !== undefined
              ? await sdk.theme.set({
                  themeId: id,
                  faviconColor: parseFaviconPref(opts.faviconColor),
                })
              : await sdk.theme.set(id);
          if (outputJson(opts, updated)) return;
          console.log(`Theme set to ${labelTheme(updated)}`);
        },
      ),
    );

  theme
    .command("dir")
    .description("Print the directory where custom themes live")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const cat = await createCliRoomSdk(getUrl()).theme.catalog();
        if (outputJson(opts, { dir: cat.dir })) return;
        console.log(cat.dir);
      }),
    );

  const favicon = theme
    .command("favicon")
    .description("Manage the app favicon color without changing the theme");

  favicon
    .command("set <color>")
    .description(
      `Set the favicon color (${FAVICON_COLORS.join(", ")}, or default)`,
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (color: string, opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const current = await sdk.theme.get();
        const updated = await sdk.theme.set({
          themeId: current.themeId,
          faviconColor: parseFaviconPref(color),
        });
        if (outputJson(opts, updated)) return;
        console.log(`Favicon color set to ${updated.faviconColor}`);
      }),
    );

  favicon
    .command("reset")
    .description("Reset the favicon color without changing the theme")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const sdk = createCliRoomSdk(getUrl());
        const current = await sdk.theme.get();
        const updated = await sdk.theme.set({
          themeId: current.themeId,
          faviconColor: defaultFaviconColor,
        });
        if (outputJson(opts, updated)) return;
        console.log(`Favicon color reset to ${updated.faviconColor}`);
      }),
    );

  theme
    .command("show [id]")
    .description(
      "Show the active theme, or resolve a theme by id without activating it",
    )
    .option("--css", "Print the theme's CSS (custom and plugin themes only)")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: JsonOutputOptions & { css?: boolean },
        ) => {
          const sdk = createCliRoomSdk(getUrl());
          const found =
            id === undefined
              ? await sdk.theme.get()
              : await sdk.theme.resolve({ themeId: id });
          if (outputJson(opts, found)) return;
          if (opts.css) {
            console.log(
              found.customCss ??
                "// Built-in theme CSS is bundled in the app, not stored on disk.",
            );
            return;
          }
          if (id === undefined) {
            console.log(`Active: ${labelTheme(found)}`);
            console.log(`Favicon color: ${found.faviconColor}`);
          } else {
            console.log(`Theme: ${labelTheme(found)}`);
          }
          console.log(`Code theme: ${labelCodeTheme(found)}`);
        },
      ),
    );

  theme
    .command("reset")
    .description("Reset to the Default theme")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const updated = await createCliRoomSdk(getUrl()).theme.set(
          defaultAppTheme.themeId,
        );
        if (outputJson(opts, updated)) return;
        console.log(`Theme reset to ${labelTheme(updated)}`);
      }),
    );
}
