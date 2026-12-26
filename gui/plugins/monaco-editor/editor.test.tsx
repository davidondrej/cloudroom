// @vitest-environment jsdom

import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";
import type { PluginFileOpenerProps } from "@cloudroom/plugin-sdk/app";
import { convertToMonacoTheme, detectLanguage } from "./src/monaco.js";
import { createFileTree, filterFileTree, parentDirs } from "./src/file-tree.js";

const mockEditor = vi.hoisted(() => ({
  setSelection: vi.fn(),
  revealRangeInCenter: vi.fn(),
  focus: vi.fn(),
  getValue: vi.fn(() => "edited"),
  setValue: vi.fn(),
  getDomNode: vi.fn(() => document.body),
  getSelections: vi.fn(() => []),
  getModel: vi.fn(() => ({ getLineCount: () => 50, getLineMaxColumn: () => 20, dispose: vi.fn() })),
  onDidFocusEditorWidget: vi.fn(),
  onDidChangeModelContent: vi.fn(),
  addCommand: vi.fn(),
  updateOptions: vi.fn(),
  saveViewState: vi.fn(),
  dispose: vi.fn(),
}));

const mockCreate = vi.hoisted(() => vi.fn(() => mockEditor));
vi.mock("./src/monaco.js", async (orig) => {
  const actual = await orig<typeof import("./src/monaco.js")>();
  return {
    ...actual,
    loadMonacoRuntime: async () => ({
      editor: { create: mockCreate, createModel: () => ({ dispose: vi.fn() }), defineTheme: vi.fn() },
      KeyMod: { CtrlCmd: 1 },
      KeyCode: { KeyS: 2 },
    }),
  };
});

const loadedApp = await loadPluginApp(() => import("./app"));
const openerReg = loadedApp.fileOpeners[0]!;

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("monaco-editor app & helpers", () => {
  it("detects languages, builds/filters trees, and converts themes", () => {
    expect(detectLanguage("src/main.tsx")).toBe("typescript");
    expect(detectLanguage("Makefile")).toBe("plaintext");
    expect(parentDirs("a/b/c.ts")).toEqual(["a", "a/b"]);

    const tree = createFileTree([
      { path: "b.ts", kind: "file" },
      { path: "src/app.ts", kind: "file" },
      { path: "src/sub/util.ts", kind: "file" },
    ]);
    expect(tree[0]?.name).toBe("src");
    const filtered = filterFileTree(tree, "util");
    expect(filtered.autoExpand.has("src/sub")).toBe(true);
    expect(filtered.nodes).toHaveLength(1);

    const theme = convertToMonacoTheme({
      name: "Test Dark",
      type: "dark",
      bg: "#111111",
      fg: "#eeeeee",
      colors: {},
      tokenColors: [{ scope: "keyword, storage", settings: { foreground: "#abc", fontStyle: "bold" } }],
    });
    expect(theme.base).toBe("vs-dark");
    expect(theme.colors["editor.background"]).toBe("#111111");
    expect(theme.rules.some((r) => r.token === "keyword" && r.foreground === "aabbcc")).toBe(true);
  });

  it("mounts Monaco, reveals line range, and delegates unsupported files", async () => {
    const baseProps: PluginFileOpenerProps = {
      path: "src/app.ts",
      source: { kind: "workspace", environmentId: "env_1", projectId: "p_1", threadId: null },
      Original: () => <div data-testid="orig-preview">fallback</div>,
      experimental_lineRange: { startLineNumber: 10, endLineNumber: 12 },
    };

    renderSlot(openerReg, baseProps, {
      rpc: {
        assets: async () => ({ baseUrl: "http://localhost/assets", expiresAtMs: Date.now() + 60_000 }),
        read: async () => ({
          kind: "text",
          content: "const x = 1;",
          sha256: "s1",
          absolutePath: "/repo/src/app.ts",
          relativePath: "src/app.ts",
        }),
      },
    });

    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockEditor.revealRangeInCenter).toHaveBeenCalledWith({
      startLineNumber: 10,
      startColumn: 1,
      endLineNumber: 12,
      endColumn: 20,
    });

    cleanup();
    const fallbackView = renderSlot(openerReg, baseProps, {
      rpc: {
        assets: async () => ({ baseUrl: "http://localhost/assets", expiresAtMs: Date.now() + 60_000 }),
        read: async () => ({ kind: "unsupported", reason: "binary" }),
      },
    });
    await waitFor(() => expect(fallbackView.getByTestId("orig-preview")).toBeTruthy());
  });
});
