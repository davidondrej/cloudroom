import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { getRoomDesktopInfo, isDesktopBrowserAvailable } from "@/lib/room-desktop";
import {
  openUrlByPreference,
  useOpenLinksInAppBrowserPreference,
} from "@/lib/in-app-browser-link-preference";
import { AppNavigationHostProvider } from "@/lib/app-navigation-host";
import { isPhoneRelay } from "@/cloud/phone-relay";
import { appToast } from "@/components/ui/app-toast";
import { isCloudPreviewUrl } from "@/lib/loopback-hostname";

type OpenInAppBrowserUrl = (url: string) => void;

interface UrlOpenRoutingProviderProps {
  children: ReactNode;
  openInAppBrowser: OpenInAppBrowserUrl | null;
}

type UrlAnchorClickHandler = (
  event: ReactMouseEvent<HTMLAnchorElement>,
) => void;

const InAppBrowserUrlOpenContext = createContext<OpenInAppBrowserUrl | null>(
  null,
);

const BILLING_RETURN_WINDOW_MS = 15 * 60_000;
let openedBillingAt = 0;
const isBillingUrl = (url: string) =>
  /^https:\/\/(?:www\.)?cloudroom\.dev\/(?:billing|pricing|welcome)(?:[/?#]|$)/.test(url);

export function noteBillingOpened(url: string): void {
  if (isBillingUrl(url)) openedBillingAt = Date.now();
}

export function hasPendingBillingReturn(now = Date.now()): boolean {
  if (!openedBillingAt) return false;
  if (now - openedBillingAt > BILLING_RETURN_WINDOW_MS) {
    openedBillingAt = 0;
    return false;
  }
  return true;
}

export function clearPendingBillingReturn(): void {
  openedBillingAt = 0;
}

/** Resolves false only when the desktop app says the system browser didn't open (#4251). Older desktop apps and
 *  browser tabs can't tell, so they count as opened. Opens before the first await, inside the click. */
export async function openUrlInExternalBrowser(url: string): Promise<boolean> {
  noteBillingOpened(url);
  const desktopInfo = getRoomDesktopInfo();
  if (desktopInfo !== null) {
    try {
      return (await desktopInfo.openExternalUrl(url)) !== false;
    } catch {
      return false;
    }
  }
  if (typeof window === "undefined") return true;
  const open = () => window.open(url, "_blank", "noopener,noreferrer");
  if (isPhoneRelay() && isCloudPreviewUrl(url)) {
    appToast.warning("Cloud previews open only on your computer", {
      description:
        "Open this link in Cloudroom on the computer paired with this sandbox.",
      action: { label: "Open anyway", onClick: open },
    });
    return true;
  }
  open();
  return true;
}

export function UrlOpenRoutingProvider({
  children,
  openInAppBrowser,
}: UrlOpenRoutingProviderProps) {
  return (
    <InAppBrowserUrlOpenContext.Provider value={openInAppBrowser}>
      <AppNavigationUrlHost>{children}</AppNavigationUrlHost>
    </InAppBrowserUrlOpenContext.Provider>
  );
}

export function AppNavigationUrlHost({ children }: { children: ReactNode }) {
  const openUrl = useOpenUrlByPreference();
  const capabilities = useMemo(
    () => ({ openUrl: ({ url }: { url: string }) => openUrl(url) }),
    [openUrl],
  );
  return (
    <AppNavigationHostProvider capabilities={capabilities}>
      {children}
    </AppNavigationHostProvider>
  );
}

function useOpenUrlByPreference(): (url: string) => boolean {
  const openInAppBrowser = useContext(InAppBrowserUrlOpenContext);
  const [openLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const desktopBrowserAvailable =
    openInAppBrowser !== null && isDesktopBrowserAvailable();

  return useCallback(
    (url: string) => {
      noteBillingOpened(url);
      return openUrlByPreference({
        desktopBrowserAvailable,
        openExternalBrowser: openUrlInExternalBrowser,
        openInAppBrowser: openInAppBrowser ?? openUrlInExternalBrowser,
        openLinksInAppBrowser,
        url,
      });
    },
    [desktopBrowserAvailable, openInAppBrowser, openLinksInAppBrowser],
  );
}

export function useUrlAnchorClickHandler(
  url: string | undefined,
): UrlAnchorClickHandler {
  const openUrl = useOpenUrlByPreference();

  return useCallback(
    (event) => {
      if (event.defaultPrevented || event.button !== 0 || url === undefined) {
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      if (openUrl(url)) {
        event.preventDefault();
      }
    },
    [openUrl, url],
  );
}
