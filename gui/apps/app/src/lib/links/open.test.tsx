// @vitest-environment jsdom
import type { WorkspaceOpenTarget } from "@cloudroom/host-daemon-contract";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  resolveUrlOpenTarget,
  useOpenLinksInAppBrowserPreference,
} from "./link-target";
import { resolvePreferredWorkspaceOpenFileTarget } from "./open-in";
import {
  clearPendingBillingReturn,
  hasPendingBillingReturn,
  openUrlInExternalBrowser,
  UrlOpenRoutingProvider,
  useUrlAnchorClickHandler,
} from "./open-url";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => {
  cleanup();
  clearPendingBillingReturn();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("expects a plan change for 15 minutes after a billing page opened", async () => {
  await openUrlInExternalBrowser("https://cloudroom.dev/docs");
  await openUrlInExternalBrowser("https://cloudroom.dev.evil.test/billing");
  expect(hasPendingBillingReturn()).toBe(false);

  await openUrlInExternalBrowser("https://cloudroom.dev/billing?plan=pro");
  vi.advanceTimersByTime(15 * 60_000);
  expect(hasPendingBillingReturn()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(hasPendingBillingReturn()).toBe(false);
});

function PricingLink() {
  const [, setChoice] = useOpenLinksInAppBrowserPreference();
  useEffect(() => setChoice("all"), [setChoice]);
  const href = "https://cloudroom.dev/pricing";
  return (
    <a href={href} onClick={useUrlAnchorClickHandler(href)} children="Pay" />
  );
}

it("expects it after the built-in browser opened one too", () => {
  vi.stubGlobal("roomDesktop", { browser: {} });
  const openInAppBrowser = vi.fn();
  render(
    <UrlOpenRoutingProvider openInAppBrowser={openInAppBrowser}>
      <PricingLink />
    </UrlOpenRoutingProvider>,
  );
  fireEvent.click(screen.getByText("Pay"));
  expect(openInAppBrowser).toHaveBeenCalledOnce();
  expect(hasPendingBillingReturn()).toBe(true);
});

it.each([
  ["http://localhost:3000", "localhost", true, "in-app-browser"],
  ["https://example.com", "localhost", true, "external-browser"],
  ["https://example.com", "all", true, "in-app-browser"],
  ["http://localhost:3000", "none", true, "external-browser"],
  ["http://localhost:3000", "all", false, "external-browser"],
  ["mailto:me@example.com", "all", true, "unhandled"],
] as const)("opens %s with the setting %s (desktop: %s): %s", (...args) => {
  const [url, openLinksInAppBrowser, desktopBrowserAvailable, target] = args;
  const link = { url, openLinksInAppBrowser, desktopBrowserAvailable };
  expect(resolveUrlOpenTarget(link)).toBe(target);
});

const app = (
  id: string,
  kind: WorkspaceOpenTarget["kind"],
): WorkspaceOpenTarget => ({
  id,
  label: id,
  kind,
  capabilities: { openDirectory: true, openFile: true, openFileAtLine: true },
});
const DEFAULT_APP = app("default-app", "default-app");
const APPS = [DEFAULT_APP, app("iterm", "terminal"), app("zed", "editor")];
const openFile = (path: string, saved: string | null, targets = APPS) =>
  resolvePreferredWorkspaceOpenFileTarget({
    path,
    preferredTargetId: saved,
    targets,
  })?.id;

it("opens a file in the saved app, or the best one when that is gone", () => {
  expect(openFile("/a/main.ts", "iterm")).toBe("iterm");
  expect(openFile("/a/main.ts", "uninstalled")).toBe("zed");
  expect(openFile("/a/photo.PNG", null)).toBe("default-app");
});

it("never hands a file the OS could run to the default app", () => {
  expect(openFile("/a/setup.command", "default-app")).toBe("zed");
  expect(openFile("/a/setup.command", null, [DEFAULT_APP])).toBeUndefined();
});
