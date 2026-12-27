import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { JsonValue } from "@cloudroom/domain";
import type {
  ExperimentalAppPanelSurface,
  ExperimentalFileOpenOptions,
} from "@cloudroom/plugin-sdk";
import type { FileOpenerOverride } from "@/lib/plugins/resolvers";

export interface AppFilePreviewIntent extends ExperimentalFileOpenOptions {
  viewer?: FileOpenerOverride;
}

export interface AppFixedTabReference {
  ownerId: string;
  tabId: string;
}

export interface AppFixedTabOpenIntent {
  surface: ExperimentalAppPanelSurface;
  tab: AppFixedTabReference;
  target?: JsonValue;
}

export interface AppFixedTabDestination {
  open: (target: JsonValue | undefined) => boolean;
  tab: AppFixedTabReference;
}

export interface AppFixedTabTargetState extends AppFixedTabReference {
  clear: () => void;
  sequence: number;
  target: JsonValue;
}

/** What the page around a plugin can open. Each returns whether it did. */
interface AppNavigationHost {
  openFileExternally: (intent: ExperimentalFileOpenOptions) => boolean;
  openFilePreview: (intent: AppFilePreviewIntent) => boolean;
  openFixedTab: (intent: AppFixedTabOpenIntent) => boolean;
  openUrl: (intent: { url: string }) => boolean;
}

const decline = () => false;
const NavigationHostContext = createContext<AppNavigationHost>({
  openFileExternally: decline,
  openFilePreview: decline,
  openFixedTab: decline,
  openUrl: decline,
});
const FixedTabTargetContext = createContext<AppFixedTabTargetState | null>(
  null,
);

export const useAppNavigationHost = () => useContext(NavigationHostContext);

/** Whatever `capabilities` leaves out still goes to the provider outside. */
export function AppNavigationHostProvider({
  capabilities,
  children,
}: {
  capabilities: Partial<AppNavigationHost>;
  children: ReactNode;
}) {
  const outer = useAppNavigationHost();
  const {
    openFileExternally = outer.openFileExternally,
    openFilePreview = outer.openFilePreview,
    openFixedTab = outer.openFixedTab,
    openUrl = outer.openUrl,
  } = capabilities;
  // By hand: plugins use this in effect deps, and the dev app runs without the React Compiler.
  const host = useMemo(
    () => ({ openFileExternally, openFilePreview, openFixedTab, openUrl }),
    [openFileExternally, openFilePreview, openFixedTab, openUrl],
  );
  return <NavigationHostContext value={host}>{children}</NavigationHostContext>;
}

export const AppFixedTabTargetProvider = (props: {
  children: ReactNode;
  state: AppFixedTabTargetState | null;
}) => (
  <FixedTabTargetContext value={props.state}>
    {props.children}
  </FixedTabTargetContext>
);

const isSameTab = (left: AppFixedTabReference, right: AppFixedTabReference) =>
  left.ownerId === right.ownerId && left.tabId === right.tabId;

export function useAppFixedTabTarget(
  ownerId: string,
  tabId: string,
): AppFixedTabTargetState | null {
  const state = useContext(FixedTabTargetContext);
  return state && isSameTab(state, { ownerId, tabId }) ? state : null;
}

export function getPluginFixedTabOwnerId(
  pluginId: string,
  panelId: string,
): string {
  return `plugin:${pluginId}:${panelId}`;
}

export function openAppFixedTabFromDestinations(
  destinations: readonly AppFixedTabDestination[],
  { tab, target }: AppFixedTabOpenIntent,
): boolean {
  const destination = destinations.find((one) => isSameTab(one.tab, tab));
  return destination?.open(target) ?? false;
}
