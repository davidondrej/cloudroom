import type {
  ExperimentalSidebarFooter,
  ExperimentalSidebarFooterActionRegistration,
  ExperimentalSidebarFooterDisclosureController,
  ExperimentalSidebarFooterDisclosureRegistration,
  ExperimentalSidebarFooterItemRegistration,
  PluginSidebarFooterActionRegistration,
} from "@cloudroom/plugin-sdk";
import {
  requireComponent,
  requireNonEmptyString,
  requireSlotId,
  requireUniqueId,
} from "../composer-customization-validation.js";
import type {
  AppCollectorState,
  CollectedCompatibilitySidebarFooterItem,
  CollectedManagedSidebarFooterItem,
  ExperimentalSidebarFooterCommandKind,
  ExperimentalSidebarFooterItemRuntime,
  ExperimentalSidebarFooterRuntimeSnapshot,
} from "./state.js";

let nextFooterCommandSeq = 0;

const ALLOWED_ACTION_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "label",
  "icon",
  "kind",
  "onActivate",
]);

const ALLOWED_DISCLOSURE_FIELDS: ReadonlySet<string> = new Set([
  "id",
  "label",
  "icon",
  "kind",
  "component",
]);

interface ManagedFooterRuntime extends ExperimentalSidebarFooterItemRuntime {
  createDisclosureController(): ExperimentalSidebarFooterDisclosureController;
}

function createFooterItemRuntime(): ManagedFooterRuntime {
  const subscribers = new Set<() => void>();
  let snapshot: ExperimentalSidebarFooterRuntimeSnapshot = {
    command: null,
    alert: null,
  };

  function notify(): void {
    for (const fn of subscribers) fn();
  }

  function dispatchCommand(kind: ExperimentalSidebarFooterCommandKind): void {
    nextFooterCommandSeq += 1;
    snapshot = {
      ...snapshot,
      command: { sequence: nextFooterCommandSeq, kind },
    };
    notify();
  }

  return {
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    getSnapshot() {
      return snapshot;
    },
    acknowledgeCommand(sequence) {
      if (snapshot.command?.sequence !== sequence) return;
      snapshot = { ...snapshot, command: null };
      notify();
    },
    createDisclosureController() {
      return Object.freeze({
        open: () => dispatchCommand("open"),
        close: () => dispatchCommand("close"),
        toggle: () => dispatchCommand("toggle"),
        setAlert: (message: string | null) => {
          const normalized = message?.trim() || null;
          if (normalized === snapshot.alert) return;
          snapshot = { ...snapshot, alert: normalized };
          notify();
        },
      });
    },
  };
}

function assertAllowedFields(
  scope: string,
  registration: object,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(registration)) {
    if (!allowed.has(key)) {
      throw new Error(`${scope}: unknown field "${key}"`);
    }
  }
}

export function adaptSidebarFooterAction(
  registration: PluginSidebarFooterActionRegistration,
): CollectedCompatibilitySidebarFooterItem {
  return {
    source: "sidebarFooterAction",
    id: registration.id,
    label: registration.title,
    icon: registration.icon,
    kind: "action",
    onActivate: ({ openPluginDetails }) =>
      registration.run({ openSettings: openPluginDetails }),
    runtime: createFooterItemRuntime(),
  };
}

export function buildSidebarFooterArea(
  state: AppCollectorState,
): ExperimentalSidebarFooter {
  function register(
    registration: ExperimentalSidebarFooterActionRegistration,
  ): void;
  function register(
    registration: ExperimentalSidebarFooterDisclosureRegistration,
  ): ExperimentalSidebarFooterDisclosureController;
  function register(
    registration: ExperimentalSidebarFooterItemRegistration,
  ): void | ExperimentalSidebarFooterDisclosureController {
    const scope = "experimental_sidebarFooter.register";
    const id = requireSlotId(scope, registration?.id);
    requireUniqueId(scope, state.seenIds.sidebarFooterItem, id);
    const label = requireNonEmptyString(scope, "label", registration.label);
    const icon = requireNonEmptyString(scope, "icon", registration.icon);
    const runtime = createFooterItemRuntime();

    if (registration.kind === "action") {
      assertAllowedFields(scope, registration, ALLOWED_ACTION_FIELDS);
      if (typeof registration.onActivate !== "function") {
        throw new Error(`${scope}: "onActivate" must be a function`);
      }
      const entry: CollectedManagedSidebarFooterItem = {
        id,
        label,
        icon,
        kind: "action",
        onActivate: registration.onActivate,
        source: "experimental_sidebarFooter",
        runtime,
      };
      state.collected.experimentalSidebarFooterItems.push(entry);
      state.sidebarFooterItems.push(entry);
      return;
    }

    if (registration.kind === "disclosure") {
      assertAllowedFields(scope, registration, ALLOWED_DISCLOSURE_FIELDS);
      const entry: CollectedManagedSidebarFooterItem = {
        id,
        label,
        icon,
        kind: "disclosure",
        component: requireComponent(scope, registration.component),
        source: "experimental_sidebarFooter",
        runtime,
      };
      state.collected.experimentalSidebarFooterItems.push(entry);
      state.sidebarFooterItems.push(entry);
      return runtime.createDisclosureController();
    }

    throw new Error(`${scope}: "kind" must be "action" or "disclosure"`);
  }

  return { register };
}
