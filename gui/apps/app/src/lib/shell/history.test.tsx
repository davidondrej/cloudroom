// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useLocation, useNavigate } from "react-router";
import { beforeEach, expect, it, vi } from "vitest";
import { resetAppRouteHistoryForTest, useRouteStateHistoryNavigation } from "./history";

beforeEach(resetAppRouteHistoryForTest);

it("goes back and forward to the nearest different page", () => {
  const { result } = renderHook(
    () => ({ go: useNavigate(), path: useLocation().pathname, ...useRouteStateHistoryNavigation() }),
    { wrapper: MemoryRouter },
  );
  const visit = (path: string, replace = false) => act(() => void result.current.go(path, { replace }));
  expect(result.current).toMatchObject({ canGoBack: false, canGoForward: false });
  for (const path of ["/a", "/b", "/b", "/b"]) visit(path);

  act(() => result.current.goBack());
  expect(result.current).toMatchObject({ path: "/a", canGoForward: true });
  act(() => result.current.goForward());
  expect(result.current).toMatchObject({ path: "/b", canGoBack: true });

  act(() => result.current.goBack());
  visit("/c");
  expect(result.current.canGoForward).toBe(false);
  visit("/a", true);
  expect(result.current.canGoBack).toBe(true);
  act(() => result.current.goBack());
  expect(result.current).toMatchObject({ path: "/", canGoBack: false });
});

it("offers no Forward after a plain hash link, which reuses the first page's key", async () => {
  const { result } = renderHook(
    () => ({ go: useNavigate(), location: useLocation(), ...useRouteStateHistoryNavigation() }),
    { wrapper: BrowserRouter },
  );
  const firstKey = result.current.location.key;
  act(() => void result.current.go("/a"));
  act(() => window.location.assign("#part"));
  await vi.waitFor(() => expect(result.current.location).toMatchObject({ hash: "#part", key: firstKey }));
  expect(result.current.canGoForward).toBe(false);
});
