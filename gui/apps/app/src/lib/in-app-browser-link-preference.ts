import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import { createLocalStorageSyncStorage } from "./browser-storage";
import { isLocalOnlyUrl } from "./loopback-hostname";

const OPEN_LINKS_IN_APP_BROWSER_STORAGE_KEY = "room.openLinksInAppBrowser";

/** Which web links open in the built-in browser. Localhost ones by default: there, a site is one click from being published. */
export type OpenLinksInAppBrowser = "localhost" | "all" | "none";

type UrlOpenTarget = "in-app-browser" | "external-browser" | "unhandled";

interface ResolveUrlOpenTargetArgs {
  desktopBrowserAvailable: boolean;
  openLinksInAppBrowser: OpenLinksInAppBrowser;
  url: string;
}

interface OpenUrlByPreferenceArgs extends ResolveUrlOpenTargetArgs {
  openExternalBrowser: (url: string) => void;
  openInAppBrowser: (url: string) => void;
}

const HTTP_URL_SCHEME_PATTERN = /^https?:\/\//iu;

export function isHttpOrHttpsUrl(url: string): boolean {
  return HTTP_URL_SCHEME_PATTERN.test(url);
}

export function resolveUrlOpenTarget({
  desktopBrowserAvailable,
  openLinksInAppBrowser,
  url,
}: ResolveUrlOpenTargetArgs): UrlOpenTarget {
  if (!isHttpOrHttpsUrl(url)) {
    return "unhandled";
  }
  if (
    desktopBrowserAvailable &&
    (openLinksInAppBrowser === "all" ||
      (openLinksInAppBrowser === "localhost" && isLocalOnlyUrl(url)))
  ) {
    return "in-app-browser";
  }
  return "external-browser";
}

export function openUrlByPreference({
  desktopBrowserAvailable,
  openExternalBrowser,
  openInAppBrowser,
  openLinksInAppBrowser,
  url,
}: OpenUrlByPreferenceArgs): boolean {
  const target = resolveUrlOpenTarget({
    desktopBrowserAvailable,
    openLinksInAppBrowser,
    url,
  });

  switch (target) {
    case "in-app-browser":
      openInAppBrowser(url);
      return true;
    case "external-browser":
      openExternalBrowser(url);
      return true;
    case "unhandled":
      return false;
  }
}

const openLinksInAppBrowserPreferenceAtom =
  atomWithStorage<OpenLinksInAppBrowser>(
    OPEN_LINKS_IN_APP_BROWSER_STORAGE_KEY,
    "localhost",
    createLocalStorageSyncStorage<OpenLinksInAppBrowser>({
      parse: (stored, initial) => {
        // It was a switch until 2026-12-19. A choice made then still counts.
        if (stored === "true") return "all";
        if (stored === "false") return "none";
        return stored === "localhost" || stored === "all" || stored === "none"
          ? stored
          : initial;
      },
      serialize: (value) => value,
    }),
    { getOnInit: true },
  );

export function useOpenLinksInAppBrowserPreference() {
  return useAtom(openLinksInAppBrowserPreferenceAtom);
}
