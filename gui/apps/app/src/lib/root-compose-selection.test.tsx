// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, renderHook } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { resolveNewThreadProjectId } from "@/components/promptbox/NewThreadComposer";
import { useRootComposeProjectId } from "@/lib/composer/new-thread";

const indexHtml = readFileSync(
  resolve(import.meta.dirname, "../../index.html"),
  "utf8",
);

function bootAppHtml(): void {
  const withoutScripts = indexHtml.replace(/<script[\s\S]*?<\/script>/g, "");
  document.documentElement.innerHTML = withoutScripts
    .replace(/^[\s\S]*?<html[^>]*>/, "")
    .replace(/<\/html>[\s\S]*$/, "");
  for (const match of indexHtml.matchAll(
    /<script(?![^>]*\btype="module")[^>]*>([\s\S]*?)<\/script>/g,
  )) {
    new Function(match[1].replaceAll("%MODE%", "test"))();
  }
}

function renderComposeProject() {
  const store = createStore();
  return renderHook(() => useRootComposeProjectId(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    ),
  });
}

describe("remembered New thread project", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("survives cold restarts and index.html boot scripts without resetting to empty", () => {
    // Legacy pre-rename value migrates on first boot and is read back.
    localStorage.setItem("bb.root-compose.project-id", "proj_legacy");
    bootAppHtml();
    const first = renderComposeProject();
    expect(first.result.current[0]).toBe("proj_legacy");

    // Picking a new project persists across repeated cold launches (new tab / PWA reopen).
    act(() => first.result.current[1]("proj_cloudroom"));
    first.unmount();

    for (let launch = 0; launch < 2; launch += 1) {
      sessionStorage.clear();
      bootAppHtml();
      const reopened = renderComposeProject();
      expect(reopened.result.current[0]).toBe("proj_cloudroom");
      reopened.unmount();
    }
  });

  it("keeps the remembered project while projects load or replay stale cache, and only clears if deleted", () => {
    expect(
      resolveNewThreadProjectId({
        requestedProjectId: "proj_cloudroom",
        projects: undefined,
      }),
    ).toBe("proj_cloudroom");

    expect(
      resolveNewThreadProjectId({
        requestedProjectId: "proj_cloudroom",
        projects: [{ id: "proj_other" }],
        isPlaceholderData: true,
      }),
    ).toBe("proj_cloudroom");

    expect(
      resolveNewThreadProjectId({
        requestedProjectId: "proj_cloudroom",
        projects: [{ id: "proj_other" }, { id: "proj_cloudroom" }],
        isPlaceholderData: false,
      }),
    ).toBe("proj_cloudroom");

    expect(
      resolveNewThreadProjectId({
        requestedProjectId: "proj_cloudroom",
        projects: [{ id: "proj_other" }],
        isPlaceholderData: false,
      }),
    ).toBe(PERSONAL_PROJECT_ID);
  });
});
