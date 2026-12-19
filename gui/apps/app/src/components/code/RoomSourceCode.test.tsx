// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { act, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PierreWorkerPoolGateContext,
  type PierreWorkerPoolGate,
} from "@/lib/pierre-worker-pool-gate";
import {
  SOURCE_CODE_MAX_LINES,
  extractSourceLines,
  formatSourceLineCopy,
  formatSourceLineSelection,
  resolveSourceCodeCacheKey,
  truncateSourceCode,
} from "./source-code-budget";
import { computeTargetScrollTop } from "./source-code-scroll";
import { SourceCodeHost } from "./SourceCodeHost";

interface WorkerStats {
  activeTasks: number;
  busyWorkers: number;
  diffCacheSize: number;
  fileCacheSize: number;
  managerState: "waiting" | "initializing" | "initialized";
  queuedTasks: number;
  themeSubscribers: number;
  totalWorkers: number;
  workersFailed: boolean;
}

const pierre = vi.hoisted(() => {
  type StatsListener = (stats: WorkerStats) => void;

  function makeStats(overrides: Partial<WorkerStats> = {}): WorkerStats {
    return {
      activeTasks: 0,
      busyWorkers: 0,
      diffCacheSize: 0,
      fileCacheSize: 0,
      managerState: "initialized",
      queuedTasks: 0,
      themeSubscribers: 0,
      totalWorkers: 1,
      workersFailed: false,
      ...overrides,
    };
  }

  const state = {
    initialStats: makeStats(),
    lastFile: null as {
      cacheKey?: string;
      contents: string;
      name: string;
    } | null,
    lastOptions: null as Record<string, unknown> | null,
    listener: null as StatsListener | null,
    mountCount: 0,
    renderCount: 0,
  };

  return {
    makeStats,
    state,
    workerPool: {
      getFileResultCache: vi.fn(() => undefined),
      subscribeToStatChanges: vi.fn((cb: StatsListener) => {
        state.listener = cb;
        cb(state.initialStats);
        return () => undefined;
      }),
    },
  };
});

vi.mock("@pierre/diffs/react", async () => {
  const React = await import("react");
  return {
    File: ({
      file,
      options,
    }: {
      file: { cacheKey?: string; contents: string; name: string };
      options: Record<string, unknown>;
    }) => {
      const [instanceId] = React.useState(() => {
        pierre.state.mountCount += 1;
        return pierre.state.mountCount;
      });
      pierre.state.lastFile = file;
      pierre.state.lastOptions = options;
      pierre.state.renderCount += 1;
      return React.createElement("div", {
        "data-instance-id": String(instanceId),
        "data-render-count": String(pierre.state.renderCount),
        "data-testid": "pierre-file",
      });
    },
    VirtualizerContext: React.createContext(undefined),
    WorkerPoolContext: React.createContext(undefined),
  };
});

function renderWithPool(ui: ReactElement) {
  const gate: PierreWorkerPoolGate = {
    pool: pierre.workerPool as unknown as NonNullable<
      PierreWorkerPoolGate["pool"]
    >,
    ready: true,
    request: () => undefined,
  };
  return render(
    <PierreWorkerPoolGateContext.Provider value={gate}>
      {ui}
    </PierreWorkerPoolGateContext.Provider>,
  );
}

beforeEach(() => {
  pierre.state.initialStats = pierre.makeStats();
  pierre.state.lastFile = null;
  pierre.state.lastOptions = null;
  pierre.state.listener = null;
  pierre.state.mountCount = 0;
  pierre.state.renderCount = 0;
  pierre.workerPool.getFileResultCache.mockClear();
  pierre.workerPool.subscribeToStatChanges.mockClear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("source-code-budget pure model", () => {
  it.each([
    { contents: "", expected: null, name: "empty content" },
    { contents: "alpha\nbeta\n", expected: null, name: "small file" },
    {
      contents: "x".repeat(1024 * 1024),
      expected: null,
      name: "1 MB single line without newline",
    },
    {
      contents: `${"x".repeat(1024 * 1024)}\n`,
      expected: null,
      name: "1 MB single line with trailing newline",
    },
    {
      contents: Array.from(
        { length: SOURCE_CODE_MAX_LINES },
        (_, i) => `l${i}`,
      ).join("\n"),
      expected: null,
      name: "exact line cap",
    },
  ])("truncateSourceCode returns null for $name", ({ contents, expected }) => {
    expect(truncateSourceCode(contents)).toBe(expected);
  });

  it("truncateSourceCode cuts past line and char caps without dropping empty final lines", () => {
    const overLines = Array.from(
      { length: SOURCE_CODE_MAX_LINES + 5 },
      (_, i) => `line ${i + 1}`,
    ).join("\n");
    const lineCut = truncateSourceCode(overLines);
    expect(lineCut?.renderedLineCount).toBe(SOURCE_CODE_MAX_LINES);
    expect(lineCut?.totalLineCount).toBe(SOURCE_CODE_MAX_LINES + 5);

    expect(truncateSourceCode(`${"a".repeat(600_000)}\ntail`)).toEqual({
      contents: "a".repeat(600_000),
      renderedLineCount: 1,
      totalLineCount: 2,
    });
    expect(truncateSourceCode(`\n${"a".repeat(600_000)}`)).toEqual({
      contents: "\n",
      renderedLineCount: 1,
      totalLineCount: 2,
    });
  });

  it.each([
    {
      contents: "a\rb\nc\nd",
      expectedCopy: "c",
      expectedSelection: "src/app.ts:2\nc",
      name: "lone CR stays on line 1 like @pierre/diffs",
      range: { end: 2, start: 2 },
    },
    {
      contents: "first\r\nsecond\r\nthird\r\n",
      expectedCopy: "first\nsecond",
      expectedSelection: "src/app.ts:1-2\nfirst\nsecond",
      name: "CRLF strips CR before LF without shifting lines",
      range: { end: 2, start: 1 },
    },
    {
      contents: "one\ntwo\nthree",
      expectedCopy: "two\nthree",
      expectedSelection: "src/app.ts:2-3\ntwo\nthree",
      name: "reversed range normalizes start/end",
      range: { end: 2, start: 3 },
    },
    {
      contents: "one\n   \nthree",
      expectedCopy: "   ",
      expectedSelection: null,
      name: "whitespace-only selection returns null for chat while copy preserves text",
      range: { end: 2, start: 2 },
    },
    {
      contents: "one\ntwo\n",
      expectedCopy: null,
      expectedSelection: null,
      name: "out-of-range selection past trailing LF returns null",
      range: { end: 3, start: 3 },
    },
  ])(
    "line selection & copy: $name",
    ({ contents, expectedCopy, expectedSelection, range }) => {
      expect(formatSourceLineSelection("src/app.ts", contents, range)).toBe(
        expectedSelection,
      );
      expect(formatSourceLineCopy(contents, range)).toBe(expectedCopy);
    },
  );

  it("extractSourceLines clamps out-of-bounds end and resolves content-hashed default cache keys", () => {
    expect(extractSourceLines("a\nb\n", { end: 10, start: 2 })).toEqual({
      endLineNumber: 2,
      lines: ["b"],
      startLineNumber: 2,
    });

    const k1 = resolveSourceCodeCacheKey("src/a.ts", "const x = 1;\n");
    expect(k1).toBe(resolveSourceCodeCacheKey("src/a.ts", "const x = 1;\n"));
    expect(k1).not.toBe(
      resolveSourceCodeCacheKey("src/a.ts", "const x = 2;\n"),
    );
    expect(resolveSourceCodeCacheKey("src/a.ts", "x", "explicit")).toBe(
      "explicit",
    );
  });

  it("computeTargetScrollTop estimates upward, downward, and empty-window scroll targets", () => {
    expect(
      computeTargetScrollTop({
        gapBlockPx: 16,
        lineHeightPx: 18,
        scrollTop: 0,
        targetLine: 100,
        viewportHeight: 600,
        viewportTop: 0,
        visibleWindow: null,
      }),
    ).toBe(1498);

    expect(
      computeTargetScrollTop({
        gapBlockPx: 16,
        lineHeightPx: 18,
        scrollTop: 1000,
        targetLine: 5500,
        viewportHeight: 600,
        viewportTop: 0,
        visibleWindow: {
          firstLine: 1,
          firstTop: 0,
          lastBottom: 1800,
          lastLine: 100,
        },
      }),
    ).toBe(99682);

    expect(
      computeTargetScrollTop({
        gapBlockPx: 16,
        lineHeightPx: 18,
        scrollTop: 5000,
        targetLine: 50,
        viewportHeight: 600,
        viewportTop: 0,
        visibleWindow: {
          firstLine: 20,
          firstTop: -100,
          lastBottom: 1000,
          lastLine: 80,
        },
      }),
    ).toBeNull();
  });
});

describe("RoomSourceCode behavior", () => {
  it("gives Pierre distinct cacheKeys for different content at the same path when cacheKey is omitted", async () => {
    const { rerender } = render(
      <SourceCodeHost content={"const v = 1;\n"} path="src/app.ts" />,
    );
    await screen.findByTestId("pierre-file");
    const firstKey = pierre.state.lastFile?.cacheKey;

    rerender(<SourceCodeHost content={"const v = 1;\n"} path="src/app.ts" />);
    expect(pierre.state.lastFile?.cacheKey).toBe(firstKey);

    rerender(<SourceCodeHost content={"const v = 2;\n"} path="src/app.ts" />);
    expect(pierre.state.lastFile?.cacheKey).not.toBe(firstKey);
  });

  it("does not show Load full file for a 1 MB single-line file", async () => {
    const oneMb = "x".repeat(1024 * 1024);
    render(<SourceCodeHost content={oneMb} path="src/minified.js" />);
    await screen.findByTestId("pierre-file");
    expect(pierre.state.lastFile?.contents).toBe(oneMb);
    expect(screen.queryByRole("button", { name: "Load full file" })).toBeNull();
  });

  it("ignores unrelated pool stat broadcasts while re-reading highlight cache on fileCacheSize changes", async () => {
    renderWithPool(
      <SourceCodeHost content={"const ok = true;\n"} path="src/app.ts" />,
    );
    await screen.findByTestId("pierre-file");
    await waitFor(() => expect(pierre.state.listener).not.toBeNull());
    const countBefore = pierre.state.renderCount;
    const cacheReadsBefore =
      pierre.workerPool.getFileResultCache.mock.calls.length;

    act(() => {
      pierre.state.listener?.(
        pierre.makeStats({
          diffCacheSize: 42,
          themeSubscribers: 7,
          totalWorkers: 4,
        }),
      );
    });
    expect(pierre.state.renderCount).toBe(countBefore);

    act(() => {
      pierre.state.listener?.(
        pierre.makeStats({
          diffCacheSize: 42,
          fileCacheSize: 1,
          themeSubscribers: 7,
          totalWorkers: 4,
        }),
      );
    });
    expect(pierre.state.renderCount).toBeGreaterThan(countBefore);
    expect(
      pierre.workerPool.getFileResultCache.mock.calls.length,
    ).toBeGreaterThan(cacheReadsBefore);
  });

  it("keeps the linked target line fixed when a user selects and clears another line", async () => {
    const { container } = render(
      <SourceCodeHost
        content={"one\ntwo\nthree\nfour\n"}
        highlightedLines={{ end: 1, start: 1 }}
        onSelectionAddToChat={() => undefined}
        path="src/app.ts"
        scrollToHighlightedLines
      />,
    );
    await screen.findByTestId("pierre-file");

    const host = container.querySelector("[data-room-source-code-line-number]");
    expect(host?.getAttribute("data-room-source-code-line-number")).toBe("1");

    const onStart = pierre.state.lastOptions?.onLineSelectionStart;
    const onEnd = pierre.state.lastOptions?.onLineSelectionEnd;
    expect(onStart).toBeTypeOf("function");
    expect(onEnd).toBeTypeOf("function");

    act(() => {
      (onStart as (range: { end: number; start: number } | null) => void)({
        end: 4,
        start: 4,
      });
      (onEnd as (range: { end: number; start: number } | null) => void)({
        end: 4,
        start: 4,
      });
    });
    expect(host?.getAttribute("data-room-source-code-line-number")).toBe("1");

    act(() => {
      (onEnd as (range: { end: number; start: number } | null) => void)(null);
    });
    expect(host?.getAttribute("data-room-source-code-line-number")).toBe("1");
  });
});
