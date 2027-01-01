import type {
  ExperimentalComposerCommandRegistration,
  PluginAppBuilder,
  PluginCommandRegistration,
} from "../../app-contract.js";
import {
  collectComposerCustomization,
  requireComponent,
  requireEnvironmentProviderId,
  requireMessageDirectiveId,
  requireNonEmptyString,
  requireOptionalString,
  requireProviderId,
  requireSlotId,
  requireTimelineRendererKind,
  requireUniqueId,
} from "../composer-customization-validation.js";
import { registerNavPanel } from "./nav-panel.js";
import { adaptSidebarFooterAction } from "./sidebar-footer.js";
import { commandShortcutSchema, type AppCollectorState } from "./state.js";

const FENCE_LANGUAGE_PATTERN = /^[a-z0-9][a-z0-9+#._-]*$/;
const FILE_EXTENSION_PATTERN = /^[a-z0-9]+$/;

function parseTitledComponent<C>(
  scope: string,
  seen: Set<string>,
  registration: {
    id: string;
    title: string;
    description?: string;
    component: C;
  },
): { id: string; title: string; description?: string; component: C } {
  const id = requireSlotId(scope, registration?.id);
  requireUniqueId(scope, seen, id);
  const description = requireOptionalString(
    scope,
    "description",
    registration.description,
  );
  return {
    id,
    title: requireNonEmptyString(scope, "title", registration.title),
    ...(description !== undefined ? { description } : {}),
    component: requireComponent<C>(scope, registration.component),
  };
}

function parsePanelAction<C, Run>(
  scope: string,
  seen: Set<string>,
  registration: {
    id: string;
    title: string;
    icon?: string;
    component: C;
    layout?: "padded" | "flush";
    run?: Run;
  },
): {
  id: string;
  title: string;
  icon?: string;
  component: C;
  layout?: "padded" | "flush";
  run?: Run;
} {
  const id = requireSlotId(scope, registration?.id);
  requireUniqueId(scope, seen, id);
  if (
    registration.run !== undefined &&
    typeof registration.run !== "function"
  ) {
    throw new Error(`${scope}: "run" must be a function when set`);
  }
  if (
    registration.layout !== undefined &&
    registration.layout !== "padded" &&
    registration.layout !== "flush"
  ) {
    throw new Error(`${scope}: "layout" must be "padded" or "flush"`);
  }
  return {
    id,
    title: requireNonEmptyString(scope, "title", registration.title),
    ...(registration.icon !== undefined
      ? { icon: requireNonEmptyString(scope, "icon", registration.icon) }
      : {}),
    component: requireComponent<C>(scope, registration.component),
    ...(registration.layout !== undefined
      ? { layout: registration.layout }
      : {}),
    ...(registration.run !== undefined ? { run: registration.run } : {}),
  };
}

function parseCommandBase(
  state: AppCollectorState,
  scope: string,
  registration:
    | PluginCommandRegistration
    | ExperimentalComposerCommandRegistration,
) {
  const id = requireSlotId(scope, registration?.id);
  requireUniqueId(scope, state.seenIds.command, id);
  if (typeof registration.run !== "function") {
    throw new Error(`${scope}: "run" must be a function`);
  }
  const title = requireNonEmptyString(scope, "title", registration.title);
  if (registration.defaultShortcut === undefined) {
    return { id, defaultShortcut: null, title };
  }
  const parsed = commandShortcutSchema.safeParse(registration.defaultShortcut);
  if (parsed.success) {
    return { id, defaultShortcut: parsed.data, title };
  }
  const messages = parsed.error.issues.map(({ message }) => `${message}.`);
  state.onDefaultShortcutRejected(
    `"${title}" has no default shortcut. ${messages.join(" ")} It is still in the command palette.`,
  );
  return { id, defaultShortcut: null, title };
}

export function buildCommandRegistrar(state: AppCollectorState) {
  function registerAppCommand(registration: PluginCommandRegistration): void {
    const scope = "commands.register";
    const base = parseCommandBase(state, scope, registration);
    if (
      registration.isAvailable !== undefined &&
      typeof registration.isAvailable !== "function"
    ) {
      throw new Error(`${scope}: "isAvailable" must be a function`);
    }
    state.collected.commandPaletteActions.push({
      target: "app",
      ...base,
      ...(registration.isAvailable !== undefined
        ? { isAvailable: registration.isAvailable }
        : {}),
      run: registration.run,
    });
  }

  function registerComposerCommand(
    registration: ExperimentalComposerCommandRegistration,
  ): void {
    state.collected.commandPaletteActions.push({
      target: "composer",
      ...parseCommandBase(
        state,
        "composer.experimental_registerCommand",
        registration,
      ),
      run: registration.run,
    });
  }

  return { registerAppCommand, registerComposerCommand };
}

function registerSimpleIdTitleComponent<C>(
  scope: string,
  seen: Set<string>,
  target: Array<{ id: string; title: string; component: C }>,
  registration: { id: string; title: string; component: C },
): void {
  const id = requireSlotId(scope, registration?.id);
  requireUniqueId(scope, seen, id);
  target.push({
    id,
    title: requireNonEmptyString(scope, "title", registration.title),
    component: requireComponent(scope, registration.component),
  });
}

function buildCoreSlots(
  state: AppCollectorState,
): Pick<
  PluginAppBuilder["slots"],
  | "homepageSection"
  | "settingsSection"
  | "experimental_appOverlay"
  | "navPanel"
  | "threadPanelAction"
  | "experimental_newThreadPanelAction"
  | "pendingInteraction"
  | "sidebarFooterAction"
  | "experimental_sidebarNavigation"
  | "experimental_threadList"
> {
  return {
    homepageSection(registration) {
      registerSimpleIdTitleComponent(
        "slots.homepageSection",
        state.seenIds.homepageSection,
        state.collected.homepageSections,
        registration,
      );
    },
    settingsSection(registration) {
      const scope = "slots.settingsSection";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.settingsSection, id);
      const title = requireOptionalString(scope, "title", registration.title);
      const description = requireOptionalString(
        scope,
        "description",
        registration.description,
      );
      const page = registration.experimental_page;
      if (page !== undefined && page !== "mobile") {
        throw new Error(`${scope}: experimental_page must be "mobile"`);
      }
      state.collected.settingsSections.push({
        ...(page !== undefined ? { experimental_page: page } : {}),
        id,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_appOverlay(registration) {
      const scope = "slots.experimental_appOverlay";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.appOverlay, id);
      state.collected.appOverlays.push({
        id,
        component: requireComponent(scope, registration.component),
      });
    },
    navPanel(registration) {
      registerNavPanel(state, registration);
    },
    threadPanelAction(registration) {
      state.collected.threadPanelActions.push(
        parsePanelAction(
          "slots.threadPanelAction",
          state.seenIds.threadPanelAction,
          registration,
        ),
      );
    },
    experimental_newThreadPanelAction(registration) {
      state.collected.newThreadPanelActions.push(
        parsePanelAction(
          "slots.experimental_newThreadPanelAction",
          state.seenIds.newThreadPanelAction,
          registration,
        ),
      );
    },
    pendingInteraction(registration) {
      const scope = "slots.pendingInteraction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.pendingInteraction, id);
      state.collected.pendingInteractions.push({
        id,
        component: requireComponent(scope, registration.component),
      });
    },
    sidebarFooterAction(registration) {
      const scope = "slots.sidebarFooterAction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.sidebarFooterItem, id);
      if (typeof registration.run !== "function") {
        throw new Error(`${scope}: "run" must be a function`);
      }
      const entry = {
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        icon: requireNonEmptyString(scope, "icon", registration.icon),
        run: registration.run,
      };
      state.collected.sidebarFooterActions.push(entry);
      state.sidebarFooterItems.push(adaptSidebarFooterAction(entry));
    },
    experimental_sidebarNavigation(registration) {
      state.collected.experimentalSidebarNavigations.push(
        parseTitledComponent(
          "slots.experimental_sidebarNavigation",
          state.seenIds.sidebarNavigation,
          registration,
        ),
      );
    },
    experimental_threadList(registration) {
      state.collected.threadLists.push(
        parseTitledComponent(
          "slots.experimental_threadList",
          state.seenIds.threadList,
          registration,
        ),
      );
    },
  };
}

function buildActionSlots(
  state: AppCollectorState,
  registerAppCommand: (registration: PluginCommandRegistration) => void,
): Pick<
  PluginAppBuilder["slots"],
  | "experimental_threadHeaderAction"
  | "experimental_projectAction"
  | "experimental_threadAction"
  | "experimental_browserToolbarAction"
  | "messageAction"
  | "commandPaletteAction"
> {
  return {
    experimental_threadHeaderAction(registration) {
      const scope = "slots.experimental_threadHeaderAction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.threadHeaderAction, id);
      const { placement } = registration;
      if (placement !== undefined && placement !== "share") {
        throw new Error(`${scope}: placement must be "share"`);
      }
      state.collected.threadHeaderActions.push({
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        ...(placement !== undefined ? { placement } : {}),
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_projectAction(registration) {
      const scope = "slots.experimental_projectAction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.projectAction, id);
      const badge = requireOptionalString(scope, "badge", registration.badge);
      state.collected.projectActions.push({
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        icon: requireNonEmptyString(scope, "icon", registration.icon),
        ...(badge !== undefined ? { badge } : {}),
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_threadAction(registration) {
      const scope = "slots.experimental_threadAction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.threadAction, id);
      if (typeof registration.item !== "function") {
        throw new Error(`${scope}: "item" must be a function`);
      }
      if (
        registration.useData !== undefined &&
        typeof registration.useData !== "function"
      ) {
        throw new Error(`${scope}: "useData" must be a function`);
      }
      if (
        registration.order !== undefined &&
        !Number.isFinite(registration.order)
      ) {
        throw new Error(`${scope}: "order" must be a finite number`);
      }
      state.collected.threadActions.push({
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        icon: requireNonEmptyString(scope, "icon", registration.icon),
        group: requireNonEmptyString(scope, "group", registration.group),
        ...(registration.order !== undefined
          ? { order: registration.order }
          : {}),
        ...(registration.useData !== undefined
          ? { useData: registration.useData }
          : {}),
        item: registration.item,
      });
    },
    experimental_browserToolbarAction(registration) {
      registerSimpleIdTitleComponent(
        "slots.experimental_browserToolbarAction",
        state.seenIds.browserToolbarAction,
        state.collected.browserToolbarActions,
        registration,
      );
    },
    messageAction(registration) {
      const scope = "slots.messageAction";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.messageAction, id);
      if (typeof registration.run !== "function") {
        throw new Error(`${scope}: "run" must be a function`);
      }
      state.collected.messageActions.push({
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        ...(registration.icon !== undefined
          ? { icon: requireNonEmptyString(scope, "icon", registration.icon) }
          : {}),
        run: registration.run,
      });
    },
    commandPaletteAction(registration) {
      registerAppCommand(registration);
    },
  };
}

function buildRendererSlots(
  state: AppCollectorState,
): Pick<
  PluginAppBuilder["slots"],
  | "fileOpener"
  | "experimental_sourceCodeRenderer"
  | "experimental_diffRenderer"
  | "messageDirective"
  | "experimental_codeFenceRenderer"
> {
  return {
    fileOpener(registration) {
      const scope = "slots.fileOpener";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.fileOpener, id);
      const raw = registration?.extensions;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(
          `${scope}: "extensions" must be a non-empty array of lowercase extensions without the dot`,
        );
      }
      const extensions = raw.map((ext) => {
        if (typeof ext !== "string" || !FILE_EXTENSION_PATTERN.test(ext)) {
          throw new Error(
            `${scope}: extensions must be lowercase alphanumerics without the dot, got ${JSON.stringify(ext)}`,
          );
        }
        return ext;
      });
      state.collected.fileOpeners.push({
        id,
        title: requireNonEmptyString(scope, "title", registration.title),
        extensions,
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_sourceCodeRenderer(registration) {
      state.collected.sourceCodeRenderers.push(
        parseTitledComponent(
          "slots.experimental_sourceCodeRenderer",
          state.seenIds.sourceCodeRenderer,
          registration,
        ),
      );
    },
    experimental_diffRenderer(registration) {
      state.collected.diffRenderers.push(
        parseTitledComponent(
          "slots.experimental_diffRenderer",
          state.seenIds.diffRenderer,
          registration,
        ),
      );
    },
    messageDirective(registration) {
      const scope = "slots.messageDirective";
      const id = requireMessageDirectiveId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.messageDirective, id);
      state.collected.messageDirectives.push({
        id,
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_codeFenceRenderer(registration) {
      const scope = "slots.experimental_codeFenceRenderer";
      const id = requireSlotId(scope, registration?.id);
      requireUniqueId(scope, state.seenIds.codeFenceRenderer, id);
      const raw: unknown = registration.languages;
      if (!Array.isArray(raw) || raw.length === 0) {
        throw new Error(
          `${scope}: "languages" must be a non-empty array of lowercase info-string languages`,
        );
      }
      const languages = raw.map((lang: unknown) => {
        if (typeof lang !== "string" || !FENCE_LANGUAGE_PATTERN.test(lang)) {
          throw new Error(
            `${scope}: languages must match ${FENCE_LANGUAGE_PATTERN}, got ${JSON.stringify(lang)}`,
          );
        }
        if (state.seenIds.codeFenceLanguage.has(lang)) {
          throw new Error(`${scope}: duplicate language "${lang}"`);
        }
        state.seenIds.codeFenceLanguage.add(lang);
        return lang;
      });
      state.collected.codeFenceRenderers.push({
        id,
        languages,
        component: requireComponent(scope, registration.component),
      });
    },
  };
}

function buildProviderAndTimelineSlots(
  state: AppCollectorState,
): Pick<
  PluginAppBuilder["slots"],
  | "experimental_providerIcon"
  | "experimental_timelineRenderer"
  | "experimental_environmentProviderInputs"
  | "experimental_machineProviderInputs"
> {
  return {
    experimental_providerIcon(registration) {
      const scope = "slots.experimental_providerIcon";
      const providerId = requireProviderId(scope, registration?.providerId);
      const kind = registration.providerKind;
      if (
        kind !== undefined &&
        kind !== "agent" &&
        kind !== "machine" &&
        kind !== "environment"
      ) {
        throw new Error(`${scope}: invalid providerKind`);
      }
      const providerKind = kind ?? "all";
      requireUniqueId(
        scope,
        state.seenIds.providerIcon,
        `${providerKind}:${providerId}`,
      );
      state.collected.providerIcons.push({
        providerKind,
        providerId,
        icon: requireComponent(scope, registration.icon),
      });
    },
    experimental_timelineRenderer(registration) {
      const scope = "slots.experimental_timelineRenderer";
      const itemKind = requireTimelineRendererKind(scope, registration?.kind);
      requireUniqueId(scope, state.seenIds.timelineRenderer, itemKind);
      state.collected.timelineRenderers.push({
        kind: itemKind,
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_environmentProviderInputs(registration) {
      const scope = "slots.experimental_environmentProviderInputs";
      const environmentProviderId = requireEnvironmentProviderId(
        scope,
        registration?.environmentProviderId,
      );
      requireUniqueId(
        scope,
        state.seenIds.environmentProviderInputs,
        environmentProviderId,
      );
      state.collected.environmentProviderInputs.push({
        environmentProviderId,
        component: requireComponent(scope, registration.component),
      });
    },
    experimental_machineProviderInputs(registration) {
      const scope = "slots.experimental_machineProviderInputs";
      const machineProviderId = requireProviderId(
        scope,
        registration?.machineProviderId,
      );
      requireUniqueId(
        scope,
        state.seenIds.machineProviderInputs,
        machineProviderId,
      );
      state.collected.machineProviderInputs.push({
        machineProviderId,
        component: requireComponent(scope, registration.component),
      });
    },
  };
}

export function buildSlotsArea(
  state: AppCollectorState,
  registerAppCommand: (registration: PluginCommandRegistration) => void,
): PluginAppBuilder["slots"] {
  return {
    ...buildCoreSlots(state),
    ...buildActionSlots(state, registerAppCommand),
    ...buildRendererSlots(state),
    ...buildProviderAndTimelineSlots(state),
  };
}

export function buildAuxAppAreas(
  state: AppCollectorState,
  registerComposerCommand: (
    registration: ExperimentalComposerCommandRegistration,
  ) => void,
): Pick<
  PluginAppBuilder,
  "composer" | "experimental_icons" | "contentScripts"
> {
  return {
    composer: {
      customize(registration) {
        const entry = collectComposerCustomization(
          registration,
          state.seenIds.composerCustomization,
          state.onComposerCustomizationRejected,
          state.seenIds.composerPopup,
        );
        if (entry !== null) {
          state.collected.composerCustomizations.push(entry);
        }
      },
      experimental_registerCommand: registerComposerCommand,
    },
    experimental_icons: {
      register(registration) {
        const scope = "experimental_icons.register";
        const name = requireNonEmptyString(
          scope,
          "name",
          registration?.name,
        ).trim();
        if (name.length === 0) {
          throw new Error(`${scope}: "name" must not be blank`);
        }
        if (state.collected.icons.some((entry) => entry.name === name)) {
          throw new Error(`${scope}: duplicate icon name "${name}"`);
        }
        state.collected.icons.push({
          name,
          component: requireComponent(scope, registration.component),
        });
      },
    },
    contentScripts: {
      register(registration) {
        const scope = "contentScripts.register";
        const id = requireSlotId(scope, registration?.id);
        requireUniqueId(scope, state.seenIds.contentScript, id);
        if (typeof registration.mount !== "function") {
          throw new Error(`${scope}: "mount" must be a function`);
        }
        state.collected.contentScripts.push({ id, mount: registration.mount });
      },
    },
  };
}
