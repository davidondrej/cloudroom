// Single source of truth for modules shimmed to globalThis.__roomPluginRuntime (#2072).
// Kept as plain ESM so generate-runtime-export-manifest.mjs and generate-plugin-scaffold.mjs
// can load it under bare Node before TypeScript builds — keeping runtime shims and scaffold
// devDependency types impossible to drift apart.
//
// Admission rule: only shim packages that must share a single host instance (React, Radix
// portals, Sonner toaster, shared-ui icons/browser-dimming, plugin SDK) or tiny style helpers
// already on the host. Everything else bundles into the plugin so plugins stay self-contained.

export const CLOUDROOM_PLUGIN_SDK_APP_SPECIFIER = "@cloudroom-dev/plugin-sdk/app";
export const PLUGIN_SDK_APP_SPECIFIER = "@cloudroom/plugin-sdk/app";
export const LEGACY_GET_BB_PLUGIN_SDK_APP_SPECIFIER = "@get-bb/plugin-sdk/app";
export const LEGACY_PLUGIN_SDK_APP_SPECIFIER = "@bb/plugin-sdk/app";
export const SHARED_UI_ICON_SPECIFIER = "@cloudroom/shared-ui/icon";
export const SHARED_UI_BROWSER_DIMMING_SPECIFIER =
  "@cloudroom/shared-ui/browser-dimming";

export const LEGACY_SHIM_SPECIFIERS = Object.freeze({
  "@bb/shared-ui/icon": SHARED_UI_ICON_SPECIFIER,
  "@bb/shared-ui/question-form-host": "@cloudroom/shared-ui/question-form-host",
});

export const RUNTIME_SLOT_BY_SPECIFIER = Object.freeze({
  react: "react",
  "react-dom": "reactDom",
  "react-dom/client": "reactDomClient",
  "react/jsx-runtime": "jsxRuntime",
  "react/jsx-dev-runtime": "jsxDevRuntime",
  [CLOUDROOM_PLUGIN_SDK_APP_SPECIFIER]: "pluginSdkApp",
  [PLUGIN_SDK_APP_SPECIFIER]: "pluginSdkApp",
  [LEGACY_GET_BB_PLUGIN_SDK_APP_SPECIFIER]: "pluginSdkApp",
  [LEGACY_PLUGIN_SDK_APP_SPECIFIER]: "pluginSdkApp",
  "@pierre/diffs": "pierreDiffs",
  "@pierre/diffs/react": "pierreDiffsReact",
  "@radix-ui/react-alert-dialog": "radixAlertDialog",
  "@radix-ui/react-context-menu": "radixContextMenu",
  "@radix-ui/react-dialog": "radixDialog",
  "@radix-ui/react-dropdown-menu": "radixDropdownMenu",
  "@radix-ui/react-hover-card": "radixHoverCard",
  "@radix-ui/react-menubar": "radixMenubar",
  "@radix-ui/react-navigation-menu": "radixNavigationMenu",
  "@radix-ui/react-popover": "radixPopover",
  "@radix-ui/react-select": "radixSelect",
  "@radix-ui/react-tooltip": "radixTooltip",
  sonner: "sonner",
  vaul: "vaul",
  clsx: "clsx",
  "tailwind-merge": "tailwindMerge",
  "class-variance-authority": "classVarianceAuthority",
  [SHARED_UI_ICON_SPECIFIER]: "sharedUiIcon",
  "@cloudroom/shared-ui/question-form-host": "questionFormHost",
  [SHARED_UI_BROWSER_DIMMING_SPECIFIER]: "browserDimming",
});

const rootPkg = (spec) => {
  const parts = spec.split("/");
  return spec.startsWith("@") ? `${parts[0]}/${parts[1]}` : parts[0];
};

const WORKSPACE_SCOPES = new Set([
  rootPkg(CLOUDROOM_PLUGIN_SDK_APP_SPECIFIER),
  rootPkg(PLUGIN_SDK_APP_SPECIFIER),
  rootPkg(LEGACY_GET_BB_PLUGIN_SDK_APP_SPECIFIER),
  rootPkg(LEGACY_PLUGIN_SDK_APP_SPECIFIER),
  rootPkg(SHARED_UI_ICON_SPECIFIER),
]);

// Runtime-shimmed npm specifiers now implemented locally in the host workspace.
// Kept in RUNTIME_SLOT_BY_SPECIFIER and SHIMMED_TYPE_PACKAGES (pinned to the
// exact upstream API version our host port implements) so prebuilt plugins,
// fresh scaffolds importing them, and `room-cli plugin types` all keep working
// without Cloudroom depending on the npm packages.
export const LOCAL_SHIM_VERSIONS = Object.freeze({
  "@radix-ui/react-alert-dialog": "1.1.19",
  "@radix-ui/react-tooltip": "1.2.12",
  "class-variance-authority": "0.7.1",
  clsx: "2.1.1",
  sonner: "1.7.4",
  "tailwind-merge": "3.4.0",
  vaul: "1.1.2",
});

export const RUNTIME_SHIM_NPM_SPECIFIERS = Object.freeze(
  Object.keys(RUNTIME_SLOT_BY_SPECIFIER).filter(
    (s) => !WORKSPACE_SCOPES.has(rootPkg(s)) && !(s in LOCAL_SHIM_VERSIONS),
  ),
);

export const SHIMMED_TYPE_PACKAGES = Object.freeze(
  [
    ...new Set(
      Object.keys(RUNTIME_SLOT_BY_SPECIFIER)
        .map(rootPkg)
        .filter(
          (pkg) =>
            !WORKSPACE_SCOPES.has(pkg) && pkg !== "react" && pkg !== "react-dom",
        ),
    ),
  ].sort(),
);
