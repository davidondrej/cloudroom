import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ComponentPropsWithoutRef,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import {
  matchPath,
  Router,
  UNSAFE_createBrowserHistory as createBrowserHistory,
  useNavigate,
  type NavigateOptions,
} from "react-router";
import { useStore } from "jotai";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { APP_ROOT_ROUTE_PATH } from "@cloudroom/client-core";
import { isRoutePath, resolveRouteHref } from "@/lib/links/routes";
import { markNewThreadNavigation, markThreadNavigation } from "@/lib/perf";
import { getDesktopBrowserApi } from "@/lib/room-desktop";
import { openPaneContentInSplit } from "@/lib/split/open";
import { paneContentForPathname } from "@/views/thread-detail/splitThreadNavigation";

type RouteNavigate = (
  path: string,
  options?: { replace?: boolean; state?: NavigateOptions["state"] },
) => void;

interface RouteNavigation {
  navigate: RouteNavigate;
  openInSplit: (path: string) => boolean;
}

interface RouteAnchorProps extends Omit<ComponentPropsWithoutRef<"a">, "href"> {
  href: string | undefined;
}

const RouteNavigationContext = createContext<RouteNavigation | null>(null);
const RouteNavigationPendingContext = createContext(false);

function missingProviderNavigate(path: string): never {
  throw new Error(
    `useRouteNavigate: no <RouteNavigationProvider> above the caller (navigating to "${path}")`,
  );
}

function threadIdForPathname(pathname: string): string | null {
  const content = paneContentForPathname(pathname);
  if (content?.kind === "thread") return content.threadId;
  return (
    matchPath({ path: "/threads/:threadId", end: false }, pathname)?.params
      .threadId ?? null
  );
}

function resolveInAppRoute(href: string | undefined) {
  if (href === undefined || typeof window === "undefined") return null;
  return resolveRouteHref({ currentOrigin: window.location.origin, href });
}

function canHandleAnchorClick(
  event: ReactMouseEvent<HTMLElement>,
  anchor: HTMLAnchorElement,
  allowSplitModifier: boolean,
): boolean {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.altKey ||
    event.shiftKey ||
    (!allowSplitModifier && (event.ctrlKey || event.metaKey))
  ) {
    return false;
  }
  const target = anchor.getAttribute("target");
  return target === null || target === "" || target === "_self";
}

/**
 * BrowserRouter that commits thread and root compose route switches at default
 * priority so already-loaded workspace views are not starved by sync
 * external-store ticks, while lazy routes stay in a transition so chunks keep
 * the current view instead of flashing a Suspense fallback.
 */
export function AppBrowserRouter({ children }: { children: ReactNode }) {
  const [history] = useState(() => createBrowserHistory({ v5Compat: true }));
  const [route, setRoute] = useState(() => ({
    action: history.action,
    location: history.location,
  }));

  useLayoutEffect(
    () =>
      history.listen(({ action, location }) => {
        const next = { action, location };
        const threadId = threadIdForPathname(location.pathname);
        const isRootCompose = location.pathname === APP_ROOT_ROUTE_PATH;
        markThreadNavigation(threadId);
        if (isRootCompose) markNewThreadNavigation();
        if (threadId !== null || isRootCompose) {
          setRoute(next);
        } else {
          startTransition(() => setRoute(next));
        }
      }),
    [history],
  );

  return (
    <Router
      location={route.location}
      navigationType={route.action}
      navigator={history}
    >
      {children}
    </Router>
  );
}

export function useIsRouteNavigationPending(): boolean {
  return useContext(RouteNavigationPendingContext);
}

export function useRouteNavigate(): RouteNavigate {
  return (
    useContext(RouteNavigationContext)?.navigate ?? missingProviderNavigate
  );
}

export function RouteNavigationProvider({ children }: { children: ReactNode }) {
  const routerNavigate = useNavigate();
  const store = useStore();
  const isCompact = useIsCompactViewport();
  const [isPending, startNavTransition] = useTransition();
  const navigateRef = useRef(routerNavigate);
  useLayoutEffect(() => {
    navigateRef.current = routerNavigate;
  }, [routerNavigate]);

  const navigate = useCallback<RouteNavigate>(
    (path, options) => {
      startNavTransition(() => {
        if (options === undefined) navigateRef.current(path);
        else navigateRef.current(path, options);
      });
    },
    [startNavTransition],
  );

  const openInSplit = useCallback(
    (path: string): boolean => {
      const content = paneContentForPathname(path.split(/[?#]/, 1)[0] ?? path);
      if (content === null) return false;
      openPaneContentInSplit({
        store,
        navigate,
        content,
        route: path,
        enabled: !isCompact,
      });
      return true;
    },
    [isCompact, navigate, store],
  );

  useEffect(() => {
    const browserApi = getDesktopBrowserApi();
    if (browserApi === null) return;
    return browserApi.onOpenTab(({ url }) => {
      if (isRoutePath({ path: url })) navigate(url);
    });
  }, [navigate]);

  const value = useMemo<RouteNavigation>(
    () => ({ navigate, openInSplit }),
    [navigate, openInSplit],
  );

  return (
    <RouteNavigationContext.Provider value={value}>
      <RouteNavigationPendingContext.Provider value={isPending}>
        {children}
      </RouteNavigationPendingContext.Provider>
    </RouteNavigationContext.Provider>
  );
}

export function useRouteAnchorDelegate(): (
  event: ReactMouseEvent<HTMLElement>,
) => void {
  const navigation = useContext(RouteNavigationContext);
  return useCallback(
    (event) => {
      if (navigation === null || !(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
      if (
        anchor === null ||
        !event.currentTarget.contains(anchor) ||
        !canHandleAnchorClick(event, anchor, true)
      ) {
        return;
      }
      const route = resolveInAppRoute(anchor.getAttribute("href") ?? "");
      if (route === null) return;
      if (event.metaKey || event.ctrlKey) {
        if (navigation.openInSplit(route.path)) event.preventDefault();
        return;
      }
      event.preventDefault();
      navigation.navigate(route.path);
    },
    [navigation],
  );
}

export function RouteAnchor({
  href,
  onClick,
  rel,
  target,
  ...anchorProps
}: RouteAnchorProps) {
  const navigation = useContext(RouteNavigationContext);
  const route = useMemo(() => resolveInAppRoute(href), [href]);

  const handleClick = useCallback(
    (event: ReactMouseEvent<HTMLAnchorElement>) => {
      onClick?.(event);
      if (
        route === null ||
        navigation === null ||
        !canHandleAnchorClick(event, event.currentTarget, false)
      ) {
        return;
      }
      event.preventDefault();
      navigation.navigate(route.path);
    },
    [navigation, onClick, route],
  );

  return (
    <a
      {...anchorProps}
      href={href}
      rel={route === null ? rel : undefined}
      target={route === null ? target : undefined}
      onClick={handleClick}
    />
  );
}
