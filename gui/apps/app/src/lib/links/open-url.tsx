import {
  createContext,
  useCallback,
  useContext,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { appToast } from "@/components/ui/app-toast";
import { isPhoneRelay } from "@/cloud/phone-relay";
import { isCloudPreviewUrl } from "@/lib/links/addresses";
import {
  type LinkContext,
  resolveUrlOpenTarget,
  useOpenLinksInAppBrowserPreference,
} from "@/lib/links/link-target";
import {
  getRoomDesktopInfo,
  isDesktopBrowserAvailable,
} from "@/lib/room-desktop";
import { AppNavigationHostProvider } from "@/lib/shell/navigation";

const BILLING_PAGE =
  /^https:\/\/(?:www\.)?cloudroom\.dev\/(?:billing|pricing|welcome)(?:[/?#]|$)/u;
const BILLING_RETURN_WINDOW_MS = 15 * 60_000;

let billingOpenedAt: number | null = null;

function noteBillingVisit(url: string): void {
  if (BILLING_PAGE.test(url)) billingOpenedAt = Date.now();
}

/** True when a billing page was opened lately, so the plan may have changed. */
export function hasPendingBillingReturn(now = Date.now()): boolean {
  const isPending =
    billingOpenedAt !== null &&
    now - billingOpenedAt <= BILLING_RETURN_WINDOW_MS;
  if (!isPending) billingOpenedAt = null;
  return isPending;
}

export function clearPendingBillingReturn(): void {
  billingOpenedAt = null;
}

const openTab = (url: string) =>
  window.open(url, "_blank", "noopener,noreferrer");

/** Opens at once, before any await: a popup must start inside the click. False only when it surely failed. */
export async function openUrlInExternalBrowser(url: string): Promise<boolean> {
  noteBillingVisit(url);
  const desktop = getRoomDesktopInfo();
  if (desktop) {
    try {
      // Older desktop apps answer nothing: that counts as opened (#4251).
      return (await desktop.openExternalUrl(url)) !== false;
    } catch {
      return false;
    }
  }
  if (isPhoneRelay() && isCloudPreviewUrl(url)) {
    appToast.warning("Cloud previews open only on your computer", {
      description:
        "Open this link in Cloudroom on the computer paired with this sandbox.",
      action: { label: "Open anyway", onClick: () => void openTab(url) },
    });
  } else {
    openTab(url);
  }
  return true;
}

/** False leaves the link to the browser. */
export function openUrlByPreference({
  openInAppBrowser,
  openExternalBrowser,
  ...link
}: LinkContext & {
  openInAppBrowser: (url: string) => void;
  openExternalBrowser: (url: string) => void;
}): boolean {
  const target = resolveUrlOpenTarget(link);
  if (target === "unhandled") return false;
  // Before the browser opens: a visit counts in the built-in one too.
  noteBillingVisit(link.url);
  const open =
    target === "in-app-browser" ? openInAppBrowser : openExternalBrowser;
  open(link.url);
  return true;
}

type OpenInAppBrowser = (url: string) => void;

const InAppBrowserContext = createContext<OpenInAppBrowser | null>(null);

/** Opens a web link where the user wants it. False when it isn't a web link. */
function useOpenUrl(): (url: string) => boolean {
  const openInAppBrowser = useContext(InAppBrowserContext);
  const [openLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  // Plugins put this in effect deps, and the dev app has no compiler to keep it the same.
  return useCallback(
    (url) =>
      openUrlByPreference({
        url,
        openLinksInAppBrowser,
        desktopBrowserAvailable:
          openInAppBrowser !== null && isDesktopBrowserAvailable(),
        openInAppBrowser: (target) => openInAppBrowser?.(target),
        openExternalBrowser: (target) => void openUrlInExternalBrowser(target),
      }),
    [openInAppBrowser, openLinksInAppBrowser],
  );
}

/** Lets plugins open web links the same way the app does. */
export function AppNavigationUrlHost({ children }: { children: ReactNode }) {
  const openUrl = useOpenUrl();
  const openPluginUrl = useCallback(
    ({ url }: { url: string }) => openUrl(url),
    [openUrl],
  );
  return (
    <AppNavigationHostProvider capabilities={{ openUrl: openPluginUrl }}>
      {children}
    </AppNavigationHostProvider>
  );
}

/** Gives the tree below a built-in browser, or takes it away with null. */
export function UrlOpenRoutingProvider({
  children,
  openInAppBrowser,
}: {
  children: ReactNode;
  openInAppBrowser: OpenInAppBrowser | null;
}) {
  return (
    <InAppBrowserContext value={openInAppBrowser}>
      <AppNavigationUrlHost>{children}</AppNavigationUrlHost>
    </InAppBrowserContext>
  );
}

export function useUrlAnchorClickHandler(url: string | undefined) {
  const openUrl = useOpenUrl();
  return (event: ReactMouseEvent<HTMLAnchorElement>): void => {
    const hasModifier =
      event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (!url || event.defaultPrevented || event.button !== 0 || hasModifier) {
      return;
    }
    if (openUrl(url)) event.preventDefault();
  };
}
