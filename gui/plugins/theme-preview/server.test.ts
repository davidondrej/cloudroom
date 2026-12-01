import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import registerThemePreview, {
  assembleCatalog,
  extractSwatchesFromCss,
  matchSelectorScope,
} from "./server.js";

describe("theme-preview server", () => {
  it("classifies selectors and extracts resolved swatches from CSS", () => {
    expect(matchSelectorScope(":root, .light")).toBe("both");
    expect(matchSelectorScope(".dark")).toBe("dark");
    expect(matchSelectorScope(".dark .sidebar")).toBeNull();

    const parsed = extractSwatchesFromCss(`
      /* .dark { --canvas: #000000; } */
      :root { --brand: #112233; --primary: var(--brand); --canvas: #ffffff; }
      .dark { --canvas: #101010; --foreground: #eeeeee; }
    `);
    expect(parsed.light.primary).toBe("#112233");
    expect(parsed.light.canvas).toBe("#ffffff");
    expect(parsed.dark.canvas).toBe("#101010");
    expect(parsed.dark.foreground).toBe("#eeeeee");
  });

  it("assembles custom, plugin, and built-in themes and reloads modified files on disk", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "cr-theme-"));
    try {
      mkdirSync(path.join(dir, "ocean"));
      const cssFile = path.join(dir, "ocean", "theme.css");
      writeFileSync(cssFile, ":root { --canvas: #f0f8ff; }\n");

      const setTheme = vi.fn(async () => undefined);
      const { bb, harness } = createFakePluginHost({
        pluginId: "theme-preview",
        sdk: {
          theme: {
            catalog: vi.fn(async () => ({ dir, custom: ["ocean"], plugins: [], active: { themeId: "ocean" } })),
            set: setTheme,
          },
          plugins: { list: vi.fn(async () => ({ plugins: [] })) },
        },
      });
      await registerThemePreview(bb);

      const first = (await harness.callRpc("themeCatalog", {})) as { activeThemeId: string; themes: Array<{ id: string; light: { canvas: string } }>; revision: number };
      expect(first.activeThemeId).toBe("ocean");
      expect(first.themes.find((t) => t.id === "ocean")?.light.canvas).toBe("#f0f8ff");
      expect(first.revision).toBe(0);

      writeFileSync(cssFile, ":root { --canvas: #e0f0ff; /* updated */ }\n");
      const second = (await harness.callRpc("themeCatalog", {})) as { revision: number };
      expect(setTheme).toHaveBeenCalledWith("ocean");
      expect(second.revision).toBe(1);

      const switched = (await harness.callRpc("setTheme", { themeId: "nord" })) as { activeThemeId: string };
      expect(switched.activeThemeId).toBe("nord");
      expect(setTheme).toHaveBeenCalledWith("nord");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains unknown active theme ids in catalog", async () => {
    const cat = await assembleCatalog({ active: { themeId: "custom-future" }, custom: [], plugins: [] }, async () => null);
    expect(cat.themes[0]?.id).toBe("custom-future");
  });
});
