// @vitest-environment jsdom

import * as React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPACT_VIEWPORT_QUERY,
  CompactViewportOverrideProvider,
  useIsCompactViewport,
} from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  getMediaQuerySnapshot,
  subscribeMediaQuery,
  useMediaQuery,
} from "@cloudroom/shared-ui/hooks/use-media-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { getAppIcon, setAppIcons } from "@cloudroom/shared-ui/icon-registry";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@cloudroom/shared-ui/toggle-group";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const originalMatchMedia = window.matchMedia;

function installMatchMediaMock(initial: Record<string, boolean> = {}) {
  const state = new Map<string, boolean>(Object.entries(initial));
  const lists = new Map<
    string,
    {
      mql: MediaQueryList;
      listeners: Set<() => void>;
    }
  >();
  const addCalls = vi.fn();
  const removeCalls = vi.fn();

  const matchMedia = vi.fn((query: string): MediaQueryList => {
    let record = lists.get(query);
    if (!record) {
      const listeners = new Set<() => void>();
      const mql = {
        media: query,
        get matches() {
          return state.get(query) ?? false;
        },
        onchange: null,
        addEventListener: (_type: string, cb: () => void) => {
          addCalls(query);
          listeners.add(cb);
        },
        removeEventListener: (_type: string, cb: () => void) => {
          removeCalls(query);
          listeners.delete(cb);
        },
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => true,
      } as unknown as MediaQueryList;
      record = { mql, listeners };
      lists.set(query, record);
    }
    return record.mql;
  });

  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: matchMedia,
  });

  return {
    matchMedia,
    addCalls,
    removeCalls,
    setMatches(query: string, matches: boolean) {
      state.set(query, matches);
      for (const listener of lists.get(query)?.listeners ?? []) listener();
    },
  };
}

afterEach(() => {
  cleanup();
  setAppIcons(new Map());
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.restoreAllMocks();
});

describe("useMediaQuery and useIsCompactViewport", () => {
  it("keeps the matchMedia subscription stable across re-renders and updates on change", () => {
    const query = "(min-width: 900px)";
    const mock = installMatchMediaMock({ [query]: false });

    function Probe({ tick }: { tick: number }) {
      const matches = useMediaQuery(query);
      return (
        <span data-testid="probe">
          {tick}:{String(matches)}
        </span>
      );
    }

    const view = render(<Probe tick={1} />);
    expect(screen.getByTestId("probe").textContent).toBe("1:false");
    expect(mock.addCalls).toHaveBeenCalledTimes(1);
    expect(mock.removeCalls).toHaveBeenCalledTimes(0);

    view.rerender(<Probe tick={2} />);
    view.rerender(<Probe tick={3} />);
    expect(mock.addCalls).toHaveBeenCalledTimes(1);
    expect(mock.removeCalls).toHaveBeenCalledTimes(0);

    act(() => mock.setMatches(query, true));
    expect(screen.getByTestId("probe").textContent).toBe("3:true");

    view.unmount();
    expect(mock.removeCalls).toHaveBeenCalledTimes(1);
  });

  it("treats repeated unsubscribe calls as idempotent without attaching a duplicate native listener", () => {
    const query = "(max-width: 600px)";
    const mock = installMatchMediaMock({ [query]: false });
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();

    const unsubFirst = subscribeMediaQuery(query, first);
    unsubFirst();
    expect(mock.addCalls).toHaveBeenCalledTimes(1);
    expect(mock.removeCalls).toHaveBeenCalledTimes(1);

    const unsubSecond = subscribeMediaQuery(query, second);
    expect(mock.addCalls).toHaveBeenCalledTimes(2);
    unsubFirst(); // duplicate stale cleanup must not delete the new cache entry

    const unsubThird = subscribeMediaQuery(query, third);
    expect(mock.addCalls).toHaveBeenCalledTimes(2);

    mock.setMatches(query, true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
    expect(getMediaQuerySnapshot(query)).toBe(true);

    unsubSecond();
    unsubThird();
    expect(mock.removeCalls).toHaveBeenCalledTimes(2);
  });

  it("deduplicates duplicate callback notifications while keeping ref-counted unsubscribe semantics", () => {
    const query = "(min-width: 1200px)";
    const mock = installMatchMediaMock({ [query]: false });
    const shared = vi.fn();

    const unsubA = subscribeMediaQuery(query, shared);
    const unsubB = subscribeMediaQuery(query, shared);

    // Same callback subscribed twice still fires once per media change event.
    mock.setMatches(query, true);
    expect(shared).toHaveBeenCalledTimes(1);

    // Unsubscribing one handle (and repeating it) keeps the second handle active.
    unsubA();
    mock.setMatches(query, false);
    expect(shared).toHaveBeenCalledTimes(2);
    expect(mock.removeCalls).toHaveBeenCalledTimes(0);

    unsubA();
    mock.setMatches(query, true);
    expect(shared).toHaveBeenCalledTimes(3);
    expect(mock.removeCalls).toHaveBeenCalledTimes(0);

    unsubB();
    expect(mock.removeCalls).toHaveBeenCalledTimes(1);
    mock.setMatches(query, false);
    expect(shared).toHaveBeenCalledTimes(3);
  });

  it("attaches a listener and updates when window.matchMedia is polyfilled after mount", () => {
    const query = "(min-width: 1000px)";
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    function Probe({ tick }: { tick: number }) {
      const matches = useMediaQuery(query);
      return (
        <span data-testid="late-probe">
          {tick}:{String(matches)}
        </span>
      );
    }

    const view = render(<Probe tick={1} />);
    expect(screen.getByTestId("late-probe").textContent).toBe("1:false");

    const mock = installMatchMediaMock({ [query]: false });
    view.rerender(<Probe tick={2} />);
    expect(mock.addCalls).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("late-probe").textContent).toBe("2:false");

    act(() => mock.setMatches(query, true));
    expect(screen.getByTestId("late-probe").textContent).toBe("2:true");

    view.unmount();
    expect(mock.removeCalls).toHaveBeenCalledTimes(1);
  });

  it("migrates shared-query subscribers cleanly across staggered and joint rerenders when window.matchMedia is replaced", () => {
    const query = "(min-width: 1100px)";
    const firstMock = installMatchMediaMock({ [query]: false });

    const ProbeA = React.memo(function ProbeA({ tick }: { tick: number }) {
      const matches = useMediaQuery(query);
      return (
        <span data-testid="probe-a">
          {tick}:{String(matches)}
        </span>
      );
    });
    const ProbeB = React.memo(function ProbeB({ tick }: { tick: number }) {
      const matches = useMediaQuery(query);
      return (
        <span data-testid="probe-b">
          {tick}:{String(matches)}
        </span>
      );
    });

    const view = render(
      <>
        <ProbeA tick={1} />
        <ProbeB tick={1} />
      </>,
    );
    expect(firstMock.addCalls).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("probe-a").textContent).toBe("1:false");
    expect(screen.getByTestId("probe-b").textContent).toBe("1:false");

    const secondMock = installMatchMediaMock({ [query]: false });

    // Staggered rerender: ProbeA moves to secondMock while ProbeB stays on firstMock.
    view.rerender(
      <>
        <ProbeA tick={2} />
        <ProbeB tick={1} />
      </>,
    );
    expect(secondMock.addCalls).toHaveBeenCalledTimes(1);
    expect(firstMock.removeCalls).toHaveBeenCalledTimes(0);

    // Staggered rerender: ProbeB moves to secondMock, detaching firstMock cleanly.
    view.rerender(
      <>
        <ProbeA tick={2} />
        <ProbeB tick={2} />
      </>,
    );
    expect(firstMock.removeCalls).toHaveBeenCalledTimes(1);
    expect(secondMock.addCalls).toHaveBeenCalledTimes(1);

    // Joint rerender keeps the shared listener stable and receives updates from secondMock.
    view.rerender(
      <>
        <ProbeA tick={3} />
        <ProbeB tick={3} />
      </>,
    );
    expect(secondMock.addCalls).toHaveBeenCalledTimes(1);
    expect(secondMock.removeCalls).toHaveBeenCalledTimes(0);

    act(() => secondMock.setMatches(query, true));
    expect(screen.getByTestId("probe-a").textContent).toBe("3:true");
    expect(screen.getByTestId("probe-b").textContent).toBe("3:true");

    view.unmount();
    expect(secondMock.removeCalls).toHaveBeenCalledTimes(1);
  });

  it("honors CompactViewportOverrideProvider over matchMedia", () => {
    installMatchMediaMock({ [COMPACT_VIEWPORT_QUERY]: false });
    function CompactProbe() {
      return (
        <span data-testid="compact">{String(useIsCompactViewport())}</span>
      );
    }

    const view = render(
      <CompactViewportOverrideProvider isCompactViewport={true}>
        <CompactProbe />
      </CompactViewportOverrideProvider>,
    );
    expect(screen.getByTestId("compact").textContent).toBe("true");

    view.rerender(
      <CompactViewportOverrideProvider isCompactViewport={false}>
        <CompactProbe />
      </CompactViewportOverrideProvider>,
    );
    expect(screen.getByTestId("compact").textContent).toBe("false");
  });
});

describe("ToggleGroup and Icon rewrites", () => {
  it("ToggleGroup preserves displayName, forwards refs, and inherits variant/size", () => {
    const groupRef = React.createRef<HTMLDivElement>();
    const itemRef = React.createRef<HTMLButtonElement>();

    expect(ToggleGroup.displayName).toBe("ToggleGroup");
    expect(ToggleGroupItem.displayName).toBe("ToggleGroupItem");

    const view = render(
      <ToggleGroup
        ref={groupRef}
        type="single"
        variant="outline"
        size="sm"
        defaultValue="a"
      >
        <ToggleGroupItem ref={itemRef} value="a" size="lg">
          A
        </ToggleGroupItem>
      </ToggleGroup>,
    );
    expect(groupRef.current).toBeInstanceOf(HTMLDivElement);
    expect(itemRef.current).toBeInstanceOf(HTMLButtonElement);
    expect(itemRef.current?.className).toContain("border-input");
    expect(itemRef.current?.className).toContain("h-8");

    view.rerender(
      <ToggleGroup ref={groupRef} type="single" defaultValue="a">
        <ToggleGroupItem ref={itemRef} value="a" size="lg">
          A
        </ToggleGroupItem>
      </ToggleGroup>,
    );
    expect(itemRef.current?.className).toContain("h-10");
  });

  it("does not re-render builtin icons when only the fallback icon is overridden", () => {
    const onRender = vi.fn();
    render(
      <React.Profiler id="check-icon" onRender={onRender}>
        <Icon name="Check" />
      </React.Profiler>,
    );
    expect(onRender).toHaveBeenCalledTimes(1);

    const CustomMark = () => <svg data-custom-mark="" />;
    act(() =>
      setAppIcons(new Map([["Zap", { component: CustomMark, key: "zap-1" }]])),
    );
    expect(onRender).toHaveBeenCalledTimes(1);

    act(() =>
      setAppIcons(
        new Map([["Check", { component: CustomMark, key: "check-1" }]]),
      ),
    );
    expect(onRender).toHaveBeenCalledTimes(2);
  });

  it("preserves stateful plugin icon state and DOM node when transitioning between fallback and builtin names", () => {
    const mounts = vi.fn();
    function StatefulGlyph({ className }: { className?: string }) {
      const [count, setCount] = React.useState(0);
      React.useEffect(() => {
        mounts();
      }, []);
      return (
        <svg
          data-stateful-glyph=""
          data-count={String(count)}
          className={className}
          onClick={() => setCount((n) => n + 1)}
        />
      );
    }

    setAppIcons(
      new Map([["Check", { component: StatefulGlyph, key: "check-stateful" }]]),
    );

    const view = render(<Icon name="missing" fallback="Check" />);
    const initialSvg = view.container.querySelector("svg[data-stateful-glyph]");
    expect(initialSvg).not.toBeNull();
    expect(mounts).toHaveBeenCalledTimes(1);

    fireEvent.click(initialSvg!);
    expect(initialSvg?.getAttribute("data-count")).toBe("1");

    view.rerender(<Icon name="Check" />);
    const afterBuiltinSvg = view.container.querySelector(
      "svg[data-stateful-glyph]",
    );
    expect(afterBuiltinSvg).toBe(initialSvg);
    expect(afterBuiltinSvg?.getAttribute("data-count")).toBe("1");
    expect(mounts).toHaveBeenCalledTimes(1);

    view.rerender(<Icon name="missing" fallback="Check" />);
    const afterFallbackSvg = view.container.querySelector(
      "svg[data-stateful-glyph]",
    );
    expect(afterFallbackSvg).toBe(initialSvg);
    expect(afterFallbackSvg?.getAttribute("data-count")).toBe("1");
    expect(mounts).toHaveBeenCalledTimes(1);
  });

  it("preserves prototype getters on class-instance AppIconDefinition entries", () => {
    const ProtoGlyph = ({ className }: { className?: string }) => (
      <svg data-proto-glyph="" className={className} />
    );

    class GetterIconDefinition {
      constructor(
        private readonly glyph: React.ComponentType<{ className?: string }>,
        private readonly id: string,
      ) {}

      get component() {
        return this.glyph;
      }

      get key() {
        return this.id;
      }
    }

    const customDef = new GetterIconDefinition(ProtoGlyph, "proto-custom");
    const overrideDef = new GetterIconDefinition(ProtoGlyph, "proto-check");
    setAppIcons(
      new Map([
        ["custom:proto", customDef],
        ["Check", overrideDef],
      ]),
    );

    expect(getAppIcon("custom:proto")).toBe(customDef);
    expect(getAppIcon("Check")).toBe(overrideDef);

    const { container } = render(
      <>
        <Icon name="custom:proto" />
        <Icon name="Check" />
      </>,
    );
    expect(container.querySelectorAll("svg[data-proto-glyph]")).toHaveLength(2);
    expect(
      container.querySelector("[data-icon='custom:proto'] [data-proto-glyph]"),
    ).not.toBeNull();
    expect(
      container.querySelector("[data-icon='Check'] [data-proto-glyph]"),
    ).not.toBeNull();
  });

  it("retries loading an extended icon on rerender after a failed chunk import", async () => {
    vi.resetModules();
    let attempts = 0;
    const firstAttempt = deferred();
    const secondAttempt = deferred();

    vi.doMock("@cloudroom/shared-ui/icon-extended", async () => {
      attempts += 1;
      if (attempts === 1) {
        firstAttempt.resolve();
        throw new Error("transient chunk failure");
      }
      secondAttempt.resolve();
      return vi.importActual<
        typeof import("@cloudroom/shared-ui/icon-extended")
      >("@cloudroom/shared-ui/icon-extended");
    });

    try {
      const [{ Icon: FreshIcon }, registry] = await Promise.all([
        import("@cloudroom/shared-ui/icon"),
        import("@cloudroom/shared-ui/icon-registry"),
      ]);

      const loadedSignal = deferred();
      const unsub = registry.subscribeExtendedIcons(() => {
        if (registry.getExtendedIcons() !== null) loadedSignal.resolve();
      });
      try {
        const view = render(<FreshIcon name="Palette" className="a" />);
        await firstAttempt.promise;
        // Let the rejection handler clear extendedIconsLoad before retrying.
        await act(async () => {
          await Promise.resolve();
        });
        expect(attempts).toBe(1);
        expect(registry.getExtendedIcons()).toBeNull();
        expect(
          view.container
            .querySelector("svg[data-icon=Palette]")
            ?.hasAttribute("data-icon-pending"),
        ).toBe(true);

        view.rerender(<FreshIcon name="Palette" className="b" />);
        await secondAttempt.promise;
        await act(async () => {
          await loadedSignal.promise;
        });

        const loaded = view.container.querySelector("svg[data-icon=Palette]");
        expect(loaded?.hasAttribute("data-icon-pending")).toBe(false);
        expect(loaded?.childElementCount).toBeGreaterThan(0);
      } finally {
        unsub();
      }
    } finally {
      vi.doUnmock("@cloudroom/shared-ui/icon-extended");
      vi.resetModules();
    }
  });
});
