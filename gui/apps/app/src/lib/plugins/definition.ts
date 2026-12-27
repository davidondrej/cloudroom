import type {
  PluginAppDefinition,
  PluginAppSetup,
} from "@cloudroom/plugin-sdk";

export { collectPluginAppRegistrations } from "@cloudroom/plugin-sdk/internal/plugin-app-collector";

/** Plugins built for BB carry BB's marker (ADR 0183). */
const MARKERS = ["__roomPluginApp", "__bbPluginApp"];

export const isPluginAppDefinition = (
  app: unknown,
): app is PluginAppDefinition =>
  typeof app === "object" &&
  app !== null &&
  MARKERS.some((marker) => Reflect.get(app, marker) === true) &&
  typeof Reflect.get(app, "setup") === "function";

export function definePluginApp(setup: PluginAppSetup): PluginAppDefinition {
  if (typeof setup === "function") {
    return Object.freeze({ __roomPluginApp: true, setup });
  }
  throw new Error("definePluginApp expects a setup function");
}
