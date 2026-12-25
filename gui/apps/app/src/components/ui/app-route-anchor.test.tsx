// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { useLayoutEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  type NavigateFunction,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AppBrowserRouter,
  RouteAnchor,
  RouteNavigationProvider,
  useIsRouteNavigationPending,
  useRouteAnchorDelegate,
  useRouteNavigate,
} from "./app-route-anchor";

const openPaneContentInSplit = vi.hoisted(() => vi.fn());
const getDesktopBrowserApi = vi.hoisted(() => vi.fn<() => unknown>(() => null));

vi.mock("@/lib/split/open", async (original) => ({
  ...(await original<object>()),
  openPaneContentInSplit,
}));
vi.mock("@/lib/room-desktop", () => ({
  getDesktopBrowserApi,
}));

afterEach(() => {
  cleanup();
  openPaneContentInSplit.mockReset();
  getDesktopBrowserApi.mockReset();
  getDesktopBrowserApi.mockReturnValue(null);
});

interface NavigationSample {
  isPending: boolean;
  pathname: string;
}

const samples: NavigationSample[] = [];

function NavigationSampler() {
  const isPending = useIsRouteNavigationPending();
  const { pathname } = useLocation();
  samples.push({ isPending, pathname });
  return null;
}

describe("RouteAnchor transition navigation", () => {
  it("swaps the route in a later commit than the tap and signals pending in between", () => {
    samples.length = 0;
    render(
      <MemoryRouter initialEntries={["/threads/thr-old"]}>
        <RouteNavigationProvider>
          <NavigationSampler />
          <RouteAnchor href="/threads/thr-new">open thr-new</RouteAnchor>
        </RouteNavigationProvider>
      </MemoryRouter>,
    );
    expect(samples).toEqual([
      { isPending: false, pathname: "/threads/thr-old" },
    ]);

    fireEvent.click(screen.getByRole("link", { name: "open thr-new" }));

    expect(samples).toContainEqual({
      isPending: true,
      pathname: "/threads/thr-old",
    });
    expect(samples.at(-1)).toEqual({
      isPending: false,
      pathname: "/threads/thr-new",
    });
  });

  it("strips target/rel for internal routes, preserves them for external links, and respects modifiers and preventDefault", () => {
    function Harness() {
      const { pathname } = useLocation();
      return (
        <>
          <span data-testid="path">{pathname}</span>
          <RouteAnchor
            href="/settings"
            target="_blank"
            rel="noopener"
            data-testid="internal"
          >
            Settings
          </RouteAnchor>
          <RouteAnchor
            href="/settings"
            onClick={(event) => event.preventDefault()}
            data-testid="prevented"
          >
            Prevented
          </RouteAnchor>
          <RouteAnchor
            href="https://example.com"
            target="_blank"
            rel="noopener"
            data-testid="external"
          >
            External
          </RouteAnchor>
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={["/threads/thr-old"]}>
        <RouteNavigationProvider>
          <Harness />
        </RouteNavigationProvider>
      </MemoryRouter>,
    );

    const internal = screen.getByTestId("internal");
    expect(internal.getAttribute("target")).toBeNull();
    expect(internal.getAttribute("rel")).toBeNull();

    const external = screen.getByTestId("external");
    expect(external.getAttribute("target")).toBe("_blank");
    expect(external.getAttribute("rel")).toBe("noopener");

    // Modified clicks and prevented clicks do not navigate internally.
    const metaClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    fireEvent(internal, metaClick);
    expect(metaClick.defaultPrevented).toBe(false);
    expect(screen.getByTestId("path").textContent).toBe("/threads/thr-old");

    fireEvent.click(screen.getByTestId("prevented"));
    expect(screen.getByTestId("path").textContent).toBe("/threads/thr-old");

    // External link does not prevent default or navigate router.
    const extClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    fireEvent(external, extClick);
    expect(extClick.defaultPrevented).toBe(false);
    expect(screen.getByTestId("path").textContent).toBe("/threads/thr-old");

    // Plain click on internal link navigates.
    fireEvent.click(internal);
    expect(screen.getByTestId("path").textContent).toBe("/settings");
  });
});

describe("useRouteAnchorDelegate and RouteNavigationProvider", () => {
  it("delegates plain clicks to navigate, Cmd/Ctrl clicks on thread links to split, and ignores external or _blank anchors", () => {
    function DelegateHarness() {
      const onClick = useRouteAnchorDelegate();
      const { pathname } = useLocation();
      return (
        <>
          <span data-testid="path">{pathname}</span>
          <div onClick={onClick}>
            <a
              href="/projects/p1/threads/thr-42?tab=diff"
              data-testid="thread-link"
            >
              <span>Thread 42</span>
            </a>
            <a href="/settings" data-testid="settings-link">
              Settings
            </a>
            <a
              href="/settings"
              target="_blank"
              rel="noreferrer"
              data-testid="blank-link"
            >
              Blank
            </a>
            <a href="https://example.com" data-testid="ext-link">
              External
            </a>
          </div>
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={["/threads/thr-1"]}>
        <RouteNavigationProvider>
          <DelegateHarness />
        </RouteNavigationProvider>
      </MemoryRouter>,
    );

    // Cmd+click on a splittable thread link calls openPaneContentInSplit.
    const splitClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    fireEvent(screen.getByTestId("thread-link").firstElementChild!, splitClick);
    expect(splitClick.defaultPrevented).toBe(true);
    expect(openPaneContentInSplit).toHaveBeenCalledWith(
      expect.objectContaining({
        route: "/projects/p1/threads/thr-42?tab=diff",
        content: { kind: "thread", projectId: "p1", threadId: "thr-42" },
      }),
    );

    // Cmd+click on a non-splittable route does not prevent default.
    const nonSplitClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      ctrlKey: true,
    });
    fireEvent(screen.getByTestId("settings-link"), nonSplitClick);
    expect(nonSplitClick.defaultPrevented).toBe(false);

    // _blank and external links are ignored.
    const blankClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    fireEvent(screen.getByTestId("blank-link"), blankClick);
    expect(blankClick.defaultPrevented).toBe(false);

    const extClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
    });
    fireEvent(screen.getByTestId("ext-link"), extClick);
    expect(extClick.defaultPrevented).toBe(false);

    // Plain click on nested element inside anchor navigates.
    fireEvent.click(screen.getByTestId("thread-link").firstElementChild!);
    expect(screen.getByTestId("path").textContent).toBe(
      "/projects/p1/threads/thr-42",
    );
  });

  it("throws when useRouteNavigate is invoked without a provider and forwards replace/state options with one", () => {
    let bareNavigate: ReturnType<typeof useRouteNavigate> | undefined;
    function BareCapture() {
      const navigate = useRouteNavigate();
      useLayoutEffect(() => {
        bareNavigate = navigate;
      });
      return null;
    }
    render(<BareCapture />);
    expect(() => bareNavigate?.("/settings")).toThrow(
      'useRouteNavigate: no <RouteNavigationProvider> above the caller (navigating to "/settings")',
    );
    cleanup();

    function ProvidedCaller() {
      const navigate = useRouteNavigate();
      const rawNavigate = useNavigate();
      const location = useLocation();
      return (
        <>
          <span data-testid="path">{location.pathname}</span>
          <span data-testid="state">{JSON.stringify(location.state)}</span>
          <button
            type="button"
            data-testid="go"
            onClick={() =>
              navigate("/settings", { replace: true, state: { from: "test" } })
            }
          >
            Go
          </button>
          <button
            type="button"
            data-testid="back"
            onClick={() => void rawNavigate(-1)}
          >
            Back
          </button>
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={["/threads/thr-0", "/threads/thr-1"]}>
        <RouteNavigationProvider>
          <ProvidedCaller />
        </RouteNavigationProvider>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("go"));
    expect(screen.getByTestId("path").textContent).toBe("/settings");
    expect(screen.getByTestId("state").textContent).toBe(
      JSON.stringify({ from: "test" }),
    );
    // Going back skips /threads/thr-1 because replace: true replaced that history entry.
    fireEvent.click(screen.getByTestId("back"));
    expect(screen.getByTestId("path").textContent).toBe("/threads/thr-0");
  });

  it("navigates on desktop browser onOpenTab for in-app routes and ignores external URLs", () => {
    let listener: ((payload: { url: string }) => void) | undefined;
    const unsubscribe = vi.fn();
    getDesktopBrowserApi.mockReturnValue({
      onOpenTab: (cb: (payload: { url: string }) => void) => {
        listener = cb;
        return unsubscribe;
      },
    });

    function PathReadout() {
      return <span data-testid="path">{useLocation().pathname}</span>;
    }
    const view = render(
      <MemoryRouter initialEntries={["/threads/thr-1"]}>
        <RouteNavigationProvider>
          <PathReadout />
        </RouteNavigationProvider>
      </MemoryRouter>,
    );

    act(() => {
      listener?.({ url: "https://example.com/outside" });
    });
    expect(screen.getByTestId("path").textContent).toBe("/threads/thr-1");

    act(() => {
      listener?.({ url: "/settings" });
    });
    expect(screen.getByTestId("path").textContent).toBe("/settings");

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe("AppBrowserRouter", () => {
  it.each([
    ["project", "/projects/p/threads"],
    ["projectless", "/threads"],
  ])(
    "commits a slow %s thread route change while a sync store ticks faster than it renders",
    async (_, base) => {
      const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
      const usedAct = env.IS_REACT_ACT_ENVIRONMENT;
      env.IS_REACT_ACT_ENVIRONMENT = false; // act() would flush the transition at once
      window.history.replaceState(null, "", `${base}/a`);
      let tick = 0;
      let onTick = () => {};
      const timer = setInterval(() => {
        tick += 1;
        onTick();
      }, 40);
      let navigate: NavigateFunction | undefined;
      let committedAt = 0;
      function Navigator() {
        const current = useNavigate();
        useLayoutEffect(() => void (navigate = current));
        return null;
      }
      function Ticker() {
        return useSyncExternalStore(
          (listener) => ((onTick = listener), () => {}),
          () => tick,
        );
      }
      function SlowRow() {
        const end = performance.now() + 1;
        while (performance.now() < end);
        return null;
      }
      function SlowPage() {
        useLayoutEffect(() => void (committedAt = performance.now()), []);
        return Array.from({ length: 150 }, (_, i) => <SlowRow key={i} />);
      }
      const root = createRoot(document.createElement("div"));
      root.render(
        <AppBrowserRouter>
          <Navigator />
          <Ticker />
          <Routes>
            <Route path={`${base}/a`} element={null} />
            <Route path={`${base}/b`} element={<SlowPage />} />
          </Routes>
        </AppBrowserRouter>,
      );
      await vi.waitFor(() => expect(navigate).toBeDefined());
      const startedAt = performance.now();
      void navigate?.(`${base}/b`);
      // React restarts the transition on every tick; without a fallback it waits for its 5 s expiry.
      await vi.waitFor(() => expect(committedAt).toBeGreaterThan(0), {
        timeout: 6_000,
      });
      clearInterval(timer);
      root.unmount();
      env.IS_REACT_ACT_ENVIRONMENT = usedAct;
      expect(committedAt - startedAt).toBeLessThan(2_000);
    },
  );
});
