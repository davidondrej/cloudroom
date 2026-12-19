import type { PluginAppDefinition } from "@cloudroom/plugin-sdk";
import {
  adaptSidebarFooterAction,
  buildSidebarFooterArea,
} from "./plugin-app-collector/sidebar-footer.js";
import {
  buildAuxAppAreas,
  buildCommandRegistrar,
  buildSlotsArea,
} from "./plugin-app-collector/slots.js";
import {
  createAppCollectorState,
  getCollectedSidebarFooterItems,
  type CollectedCompatibilitySidebarFooterItem,
  type CollectedExperimentalSidebarFooterItem,
  type CollectedManagedSidebarFooterItem,
  type CollectedPluginAppRegistrations,
  type CollectedPluginCommandRegistration,
  type CollectedPluginProviderIconRegistration,
  type CollectedSidebarFooterItem,
  type ExperimentalSidebarFooterCommandKind,
  type ExperimentalSidebarFooterItemRuntime,
  type ExperimentalSidebarFooterRuntimeSnapshot,
} from "./plugin-app-collector/state.js";

export { adaptSidebarFooterAction, getCollectedSidebarFooterItems };
export type {
  CollectedCompatibilitySidebarFooterItem,
  CollectedExperimentalSidebarFooterItem,
  CollectedManagedSidebarFooterItem,
  CollectedPluginAppRegistrations,
  CollectedPluginCommandRegistration,
  CollectedPluginProviderIconRegistration,
  CollectedSidebarFooterItem,
  ExperimentalSidebarFooterCommandKind,
  ExperimentalSidebarFooterItemRuntime,
  ExperimentalSidebarFooterRuntimeSnapshot,
};

export function collectPluginAppRegistrations(
  definition: PluginAppDefinition,
  onComposerCustomizationRejected: (reason: string) => void = (reason) =>
    console.warn(reason),
  onDefaultShortcutRejected: (reason: string) => void = (reason) =>
    console.warn(reason),
): CollectedPluginAppRegistrations {
  const state = createAppCollectorState(
    onComposerCustomizationRejected,
    onDefaultShortcutRejected,
  );
  const { registerAppCommand, registerComposerCommand } =
    buildCommandRegistrar(state);

  definition.setup({
    commands: { register: registerAppCommand },
    slots: buildSlotsArea(state, registerAppCommand),
    experimental_sidebarFooter: buildSidebarFooterArea(state),
    ...buildAuxAppAreas(state, registerComposerCommand),
  });

  return state.collected;
}
