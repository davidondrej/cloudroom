import { z } from "zod";
import type {
  ComposerCustomization,
  ExperimentalAppOverlayRegistration,
  ExperimentalCodeFenceRendererRegistration,
  ExperimentalComposerCommandRegistration,
  ExperimentalIconRegistration,
  ExperimentalPluginBrowserToolbarActionRegistration,
  ExperimentalProjectActionRegistration,
  ExperimentalSidebarFooterActionContext,
  ExperimentalSidebarFooterItemRegistration,
  ExperimentalSidebarNavigationRegistration,
  PluginCommandRegistration,
  PluginContentScriptRegistration,
  PluginDiffRendererRegistration,
  PluginEnvironmentProviderInputsRegistration,
  PluginFileOpenerRegistration,
  PluginHomepageSectionRegistration,
  PluginMachineProviderInputsRegistration,
  PluginMessageActionRegistration,
  PluginMessageDirectiveRegistration,
  PluginNavPanelRegistration,
  PluginNewThreadPanelActionRegistration,
  PluginPendingInteractionRegistration,
  PluginProviderIconRegistration,
  PluginSettingsSectionRegistration,
  PluginSidebarFooterActionRegistration,
  PluginSourceCodeRendererRegistration,
  PluginThreadActionRegistration,
  PluginThreadHeaderActionRegistration,
  PluginThreadListRegistration,
  PluginThreadPanelActionRegistration,
  PluginTimelineRendererRegistration,
} from "@cloudroom/plugin-sdk";

export type ExperimentalSidebarFooterCommandKind = "open" | "close" | "toggle";

export interface ExperimentalSidebarFooterRuntimeSnapshot {
  command: {
    sequence: number;
    kind: ExperimentalSidebarFooterCommandKind;
  } | null;
  alert: string | null;
}

export interface ExperimentalSidebarFooterItemRuntime {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ExperimentalSidebarFooterRuntimeSnapshot;
  acknowledgeCommand(sequence: number): void;
}

export type CollectedExperimentalSidebarFooterItem =
  ExperimentalSidebarFooterItemRegistration & {
    runtime: ExperimentalSidebarFooterItemRuntime;
  };

export type CollectedManagedSidebarFooterItem =
  CollectedExperimentalSidebarFooterItem & {
    source: "experimental_sidebarFooter";
  };

export interface CollectedCompatibilitySidebarFooterItem {
  source: "sidebarFooterAction";
  id: string;
  label: string;
  icon: string;
  kind: "action";
  onActivate(
    context: ExperimentalSidebarFooterActionContext,
  ): void | Promise<void>;
  runtime: ExperimentalSidebarFooterItemRuntime;
}

export type CollectedSidebarFooterItem =
  | CollectedCompatibilitySidebarFooterItem
  | CollectedManagedSidebarFooterItem;

export type CollectedPluginProviderIconRegistration = Omit<
  PluginProviderIconRegistration,
  "providerKind"
> & {
  providerKind: PluginProviderIconRegistration["providerKind"] | "all";
};

const MODIFIER_KEYS = new Set([
  "Alt",
  "Control",
  "Meta",
  "OS",
  "Shift",
  "Dead",
  "Unidentified",
]);

const FUNCTION_KEY_PATTERN = /^F(?:[1-9]|1[0-9]|2[0-4])$/u;

export const commandShortcutSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(32)
      .refine(
        (key) => !MODIFIER_KEYS.has(key),
        "Use a key that is not a modifier",
      ),
    mod: z.boolean().default(false),
    meta: z.boolean().default(false),
    control: z.boolean().default(false),
    alt: z.boolean().default(false),
    shift: z.boolean().default(false),
  })
  .strict()
  .refine(
    (s) =>
      s.mod || s.meta || s.control || s.alt || FUNCTION_KEY_PATTERN.test(s.key),
    "Use Command, Control, or Alt with a key, or a function key",
  );

type CollectedCommandShortcut = z.infer<typeof commandShortcutSchema> | null;

export type CollectedPluginCommandRegistration =
  | (Omit<PluginCommandRegistration, "defaultShortcut"> & {
      target: "app";
      defaultShortcut: CollectedCommandShortcut;
    })
  | (Omit<ExperimentalComposerCommandRegistration, "defaultShortcut"> & {
      target: "composer";
      defaultShortcut: CollectedCommandShortcut;
    });

export interface CollectedPluginAppRegistrations {
  homepageSections: PluginHomepageSectionRegistration[];
  settingsSections: PluginSettingsSectionRegistration[];
  appOverlays: ExperimentalAppOverlayRegistration[];
  navPanels: PluginNavPanelRegistration[];
  threadPanelActions: PluginThreadPanelActionRegistration[];
  newThreadPanelActions: PluginNewThreadPanelActionRegistration[];
  composerCustomizations: ComposerCustomization[];
  pendingInteractions: PluginPendingInteractionRegistration[];
  sidebarFooterActions: PluginSidebarFooterActionRegistration[];
  experimentalSidebarFooterItems: CollectedExperimentalSidebarFooterItem[];
  experimentalSidebarNavigations: ExperimentalSidebarNavigationRegistration[];
  threadLists: PluginThreadListRegistration[];
  threadHeaderActions: PluginThreadHeaderActionRegistration[];
  threadActions: PluginThreadActionRegistration<unknown>[];
  projectActions: ExperimentalProjectActionRegistration[];
  browserToolbarActions: ExperimentalPluginBrowserToolbarActionRegistration[];
  fileOpeners: PluginFileOpenerRegistration[];
  sourceCodeRenderers: PluginSourceCodeRendererRegistration[];
  diffRenderers: PluginDiffRendererRegistration[];
  messageDirectives: PluginMessageDirectiveRegistration[];
  codeFenceRenderers: ExperimentalCodeFenceRendererRegistration[];
  messageActions: PluginMessageActionRegistration[];
  commandPaletteActions: CollectedPluginCommandRegistration[];
  providerIcons: CollectedPluginProviderIconRegistration[];
  icons: ExperimentalIconRegistration[];
  timelineRenderers: PluginTimelineRendererRegistration[];
  environmentProviderInputs: PluginEnvironmentProviderInputsRegistration[];
  machineProviderInputs: PluginMachineProviderInputsRegistration[];
  contentScripts: PluginContentScriptRegistration[];
}

export interface CollectorIdSets {
  readonly homepageSection: Set<string>;
  readonly settingsSection: Set<string>;
  readonly appOverlay: Set<string>;
  readonly navPanel: Set<string>;
  readonly threadPanelAction: Set<string>;
  readonly newThreadPanelAction: Set<string>;
  readonly composerCustomization: Set<string>;
  readonly composerPopup: Set<string>;
  readonly pendingInteraction: Set<string>;
  readonly sidebarFooterItem: Set<string>;
  readonly sidebarNavigation: Set<string>;
  readonly threadList: Set<string>;
  readonly threadHeaderAction: Set<string>;
  readonly threadAction: Set<string>;
  readonly projectAction: Set<string>;
  readonly browserToolbarAction: Set<string>;
  readonly fileOpener: Set<string>;
  readonly sourceCodeRenderer: Set<string>;
  readonly diffRenderer: Set<string>;
  readonly messageDirective: Set<string>;
  readonly codeFenceRenderer: Set<string>;
  readonly codeFenceLanguage: Set<string>;
  readonly messageAction: Set<string>;
  readonly command: Set<string>;
  readonly providerIcon: Set<string>;
  readonly timelineRenderer: Set<string>;
  readonly environmentProviderInputs: Set<string>;
  readonly machineProviderInputs: Set<string>;
  readonly contentScript: Set<string>;
}

export interface AppCollectorState {
  readonly collected: CollectedPluginAppRegistrations;
  readonly sidebarFooterItems: CollectedSidebarFooterItem[];
  readonly seenIds: CollectorIdSets;
  readonly onComposerCustomizationRejected: (reason: string) => void;
  readonly onDefaultShortcutRejected: (reason: string) => void;
}

const footerItemsRegistry = new WeakMap<
  object,
  readonly CollectedSidebarFooterItem[]
>();

export function getCollectedSidebarFooterItems(
  registrations: object,
): readonly CollectedSidebarFooterItem[] | null {
  return footerItemsRegistry.get(registrations) ?? null;
}

export function createAppCollectorState(
  onComposerCustomizationRejected: (reason: string) => void,
  onDefaultShortcutRejected: (reason: string) => void,
): AppCollectorState {
  const sidebarFooterItems: CollectedSidebarFooterItem[] = [];
  const collected: CollectedPluginAppRegistrations = {
    homepageSections: [],
    settingsSections: [],
    appOverlays: [],
    navPanels: [],
    threadPanelActions: [],
    newThreadPanelActions: [],
    composerCustomizations: [],
    pendingInteractions: [],
    sidebarFooterActions: [],
    experimentalSidebarFooterItems: [],
    experimentalSidebarNavigations: [],
    threadLists: [],
    threadHeaderActions: [],
    threadActions: [],
    projectActions: [],
    browserToolbarActions: [],
    fileOpeners: [],
    sourceCodeRenderers: [],
    diffRenderers: [],
    messageDirectives: [],
    codeFenceRenderers: [],
    messageActions: [],
    commandPaletteActions: [],
    providerIcons: [],
    icons: [],
    timelineRenderers: [],
    environmentProviderInputs: [],
    machineProviderInputs: [],
    contentScripts: [],
  };
  footerItemsRegistry.set(collected, sidebarFooterItems);

  const seenIds: CollectorIdSets = {
    homepageSection: new Set(),
    settingsSection: new Set(),
    appOverlay: new Set(),
    navPanel: new Set(),
    threadPanelAction: new Set(),
    newThreadPanelAction: new Set(),
    composerCustomization: new Set(),
    composerPopup: new Set(),
    pendingInteraction: new Set(),
    sidebarFooterItem: new Set(),
    sidebarNavigation: new Set(),
    threadList: new Set(),
    threadHeaderAction: new Set(),
    threadAction: new Set(),
    projectAction: new Set(),
    browserToolbarAction: new Set(),
    fileOpener: new Set(),
    sourceCodeRenderer: new Set(),
    diffRenderer: new Set(),
    messageDirective: new Set(),
    codeFenceRenderer: new Set(),
    codeFenceLanguage: new Set(),
    messageAction: new Set(),
    command: new Set(),
    providerIcon: new Set(),
    timelineRenderer: new Set(),
    environmentProviderInputs: new Set(),
    machineProviderInputs: new Set(),
    contentScript: new Set(),
  };

  return {
    collected,
    sidebarFooterItems,
    seenIds,
    onComposerCustomizationRejected,
    onDefaultShortcutRejected,
  };
}
