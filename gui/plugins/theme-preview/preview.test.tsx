// @vitest-environment jsdom

import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";
import { contrastGrade, wcagContrast } from "./src/contrast.js";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

const loadedApp = await loadPluginApp(() => import("./app"));
const panelReg = loadedApp.navPanels[0]!;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("theme-preview UI & contrast", () => {
  it("computes accurate WCAG contrast ratios including alpha blending and oklch()", () => {
    expect(wcagContrast("rgb(0, 0, 0)", "rgb(255, 255, 255)")).toBeCloseTo(21, 1);
    expect(wcagContrast("rgba(0, 0, 0, 0.5)", "rgb(255, 255, 255)")).toBeCloseTo(3.95, 1);
    // Cloudroom theme.css oklch() palette pairs
    expect(wcagContrast("oklch(0.145 0 0)", "oklch(0.985 0 0)")).toBeGreaterThan(15);
    expect(wcagContrast("oklch(0.985 0 0)", "oklch(0.145 0 0)")).toBeGreaterThan(15);
    expect(contrastGrade(7.5)).toEqual({ label: "7.5 AAA", pass: true, status: "pass" });
    expect(contrastGrade(2.1)).toEqual({ label: "2.1 Fail", pass: false, status: "fail" });
    expect(contrastGrade(null)).toEqual({ label: "Unknown", pass: false, status: "unknown" });
  });

  it("renders mock screen tabs, theme catalog, style sheet, and persists room.theme on mode toggle", async () => {
    localStorage.clear();
    document.documentElement.classList.remove("dark", "light");
    const view = renderSlot(
      panelReg,
      { subPath: "settings" },
      {
        rpc: {
          themeCatalog: async () => ({
            activeThemeId: "nord",
            revision: 0,
            themes: [
              { id: "default", name: "Default", light: null, dark: null },
              { id: "nord", name: "Nord", light: null, dark: null },
            ],
          }),
        },
      },
    );

    await waitFor(() => expect(view.getByText(/Nord \(/)).toBeTruthy());
    expect(view.getByText("Style sheet & WCAG contrast")).toBeTruthy();
    expect(view.getByText("--canvas")).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Toggle light or dark mode" }));
    expect(localStorage.getItem("room.theme")).toBe("dark");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
  });
});
