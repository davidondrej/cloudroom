import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  REWRITE_LOCALHOST_LINKS_DEFAULT,
  REWRITE_LOCALHOST_LINKS_STORAGE_KEY,
} from "@cloudroom/client-core";
import { isLocalOnlyUrl } from "@/lib/links/addresses";
import {
  createBooleanPreferenceAtom,
  createLocalStorageSyncStorage,
} from "@/lib/settings/storage";

/** Which web links open in the built-in browser. */
export type OpenLinksInAppBrowser = "all" | "localhost" | "none";

const STORED_CHOICES = new Map<string | null, OpenLinksInAppBrowser>([
  ["all", "all"],
  ["localhost", "localhost"],
  ["none", "none"],
  // It was a switch until 2026-12-19.
  ["true", "all"],
  ["false", "none"],
]);

const openLinksInAppBrowserAtom = atomWithStorage<OpenLinksInAppBrowser>(
  "room.openLinksInAppBrowser",
  "localhost",
  createLocalStorageSyncStorage<OpenLinksInAppBrowser>({
    parse: (stored, initial) => STORED_CHOICES.get(stored) ?? initial,
    serialize: String,
  }),
  { getOnInit: true },
);

const rewriteLocalhostLinksAtom = createBooleanPreferenceAtom(
  REWRITE_LOCALHOST_LINKS_STORAGE_KEY,
  REWRITE_LOCALHOST_LINKS_DEFAULT,
);

export const useOpenLinksInAppBrowserPreference = () =>
  useAtom(openLinksInAppBrowserAtom);

export const useRewriteLocalhostLinksPreference = () =>
  useAtom(rewriteLocalhostLinksAtom);

export interface LinkContext {
  url: string;
  openLinksInAppBrowser: OpenLinksInAppBrowser;
  desktopBrowserAvailable: boolean;
}

export function resolveUrlOpenTarget({
  url,
  openLinksInAppBrowser: choice,
  desktopBrowserAvailable,
}: LinkContext): "in-app-browser" | "external-browser" | "unhandled" {
  if (!/^https?:\/\//iu.test(url)) return "unhandled";
  // Local sites go to the built-in browser by default: there they are one click from being published.
  const wantsInApp =
    choice === "all" || (choice === "localhost" && isLocalOnlyUrl(url));
  return desktopBrowserAvailable && wantsInApp
    ? "in-app-browser"
    : "external-browser";
}
