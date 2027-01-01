// Blocks retired BB prefixes and identifiers from sneaking back into gui/, core/, or web/ after the Room rename.
// Only the explicit compat shims below (third-party BB plugins, older remote servers/daemons, legacy upgrade cleanup) are allowed.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../..", import.meta.url)));

// Enforced across all tracked files (code, tests, docs).
const BANNED_ALL =
  /bb-browser-automation-|bb-desktop:|bb:log-viewer:|\b(?:bbDesktop|bbLogViewer|BbDesktopApi)\b|--bb-[a-z0-9-]+|\bbb-zoom\b|data-bb-[a-z0-9-]+|bb-(?:provider-bridge-worker|plugin-host-worker|parcel-watcher-child|pi-extension)|bb:(?:font-preload|tailwind|bundle-stats|shared-ui-env-seam|dump-module-graph)|bbGuide|bb-guide-/g;

// Enforced across all non-test, non-doc source files in gui/, core/, and web/.
const BANNED_PROD = new RegExp(
  [
    // Wave 1: MCP & tools, UI/CSS/DOM/scopes, SDK
    "\\bbb-bridge\\b",
    "\\bbb_workflow_(?:run|result)\\b",
    "\\bbb-(?:app-shell|app-toast|app-theme|search-flash|teleport-|hero-|beam|code-highlight|thread-title|sidebar-hover-actions|prompt-mention|thread-mention|message-directive|startup-retry|local-view-window-drag-region)\\b",
    "__bb_markdown_file_root__",
    "\\bbb-(?:builtin|user|project|data-dir)\\b",
    "\\b(?:BbSdk|BbHttpError|BbRequestTimeoutError|BbPluginApi|useBbNavigate)\\b",
    // Wave 2: Storage, DB, SQLite, runtime files, browser partition
    "persist:bb-browser",
    "\\bbb_host_path_(?:key|contains)\\b",
    "\\brollback_bb_version\\b",
    "\\blinked_bb_project_id\\b",
    "__bbPluginRuntime",
    "\\bbb-app-runtime\\.json\\b",
    "\\bbb\\.(?:promptbox\\.|theme\\b|appThemeCss\\b|faviconColor\\b|settings\\.)",
    "\\bbb-tasks:",
    // Wave 3: HTTP headers, env vars, joined-machine daemons
    "\\bx-bb-[a-z0-9-]+\\b",
    "\\bX-BB-[A-Z0-9-]+\\b",
    "\\bBB_[A-Z0-9_]+\\b",
    "app\\.getbb\\.host-daemon",
    "\\bbb-host-daemon-",
    "\\.bb-machines\\b",
    "\\.bb-machine-install",
    // Waves 4 & 5: Packages, manifests & runtime binary
    "@get-bb/plugin-sdk",
    "(?<!data-)\\bbb-plugin-[a-z0-9-]+\\b",
    "\\bbb-environment-provider-host\\b",
    "\\bbb-script-[a-z0-9-]+\\b",
    "\\bbb-app\\b",
  ].join("|"),
  "g",
);

// Enforced on frontend source files so no active `bb.*` storage key can slip past index.html's migration.
const BANNED_FRONTEND_STORAGE = /(?<=["'`])bb\.[a-zA-Z0-9._:${}-]+/g;
const IS_FRONTEND_STORAGE_FILE =
  /^(?:gui\/apps\/app\/|gui\/packages\/client-core\/|gui\/plugins\/)/;

// Per-file allowlist of intentional compatibility tokens (keep this list shrinking, never growing).
const ALLOWED = new Map([
  // Read-only sandbox credential hiding (core), relay header fallback, and older packaged app binary lookup
  ["core/integrations/client/client.ts", new Set(["x-bb-tunnel-offline"])],
  [
    "core/src/helper/jobs.rs",
    new Set([".bb-machines", "BB_DATA_DIR", "app.getbb.host-daemon", "bb-app"]),
  ],
  ["core/src/mac/mod.rs", new Set(["bb-app"])],
  [
    "core/src/preview/client.py",
    new Set([".bb-machines", "BB_DATA_DIR", "app.getbb.host-daemon", "bb-app"]),
  ],

  // One-time localStorage key migration (bb.* -> room.*, bb-tasks:* -> room-tasks:*)
  ["gui/apps/app/index.html", new Set(["bb-tasks:"])],
  [
    "gui/apps/app/src/components/right-panel/store/panel-atoms.ts",
    new Set(["bb.thread.recentItems"]),
  ],
  [
    "gui/apps/app/src/components/right-panel/store/panel-prefs.ts",
    new Set([
      "bb.thread.secondaryPanel.widthPercent",
      "bb.thread.conversation.collapsed-${encoded}",
      "bb.newTab.actionOrder",
    ]),
  ],
  [
    "gui/apps/app/src/components/right-panel/store/split-state.ts",
    new Set(["bb.thread.secondaryPanelSplitLayout"]),
  ],
  [
    "gui/apps/app/src/components/right-panel/store/tab-model.ts",
    new Set(["bb.thread.fixedPanelTabsState"]),
  ],
  [
    "gui/apps/app/src/lib/settings/synced.ts",
    new Set([
      "bb.sidebar.folderSectionOrder",
      "bb.sidebar.collapsedFolders",
      "bb.sidebar.hiddenPluginPanels",
      "bb.${key}",
    ]),
  ],

  // Dual-check legacy relay offline header
  ["gui/apps/app/public/sw.js", new Set(["x-bb-tunnel-offline"])],
  ["gui/apps/app/src/cloud/cloud-mode.ts", new Set(["x-bb-tunnel-offline"])],
  [
    "gui/apps/app/src/cloud/mac-connection.ts",
    new Set(["x-bb-tunnel-offline"]),
  ],

  // Third-party BB plugin CSS/DOM, runtime global, and desktop preload bridge compat
  [
    "gui/apps/app/src/components/plugin/PluginPanelHeader.tsx",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/apps/app/src/components/plugin/PluginSlotMount.tsx",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/apps/app/src/components/ui/menus-and-popover.test.tsx",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/apps/app/src/components/ui/overlays-select-sheet-tabs.test.tsx",
    new Set([
      "data-bb-plugin-root",
      "data-bb-plugin",
      "data-bb-portaled-overlay",
    ]),
  ],
  [
    "gui/apps/app/src/components/ui/theme.css",
    new Set([
      "--bb-sidebar-row-height",
      "--bb-sidebar-row-height-coarse",
      "data-bb-portaled-overlay",
    ]),
  ],
  [
    "gui/apps/app/src/components/ui/theme.test.ts",
    new Set(["data-bb-portaled-overlay"]),
  ],
  ["gui/apps/app/src/lib/shell/surface.ts", new Set(["bbDesktop"])],
  ["gui/apps/app/src/lib/plugins/loader.ts", new Set(["__bbPluginRuntime"])],
  ["gui/apps/app/src/lib/plugins/sdk-app.tsx", new Set(["useBbNavigate"])],
  [
    "gui/apps/app/src/lib/shell/overlay-scope.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  ["gui/apps/app/src/lib/room-desktop.ts", new Set(["bbDesktop"])],
  ["gui/apps/app/src/types/room-desktop.d.ts", new Set(["bbDesktop"])],
  ["gui/apps/desktop/src/preload.ts", new Set(["bbDesktop"])],
  ["gui/apps/desktop/test/preload-browser-api.test.ts", new Set(["bbDesktop"])],
  ["gui/plugins/push-notifications/client.ts", new Set(["bbDesktop"])],

  // Legacy desktop browser temp dir cleanup, Windows upgrade shim, and joined-machine lookup
  ["gui/apps/desktop/build/installer.nsh", new Set(["bb-app"])],
  [
    "gui/apps/desktop/scripts/cloudroom-version.mjs",
    new Set(["BB_CLOUDROOM_STAMP"]),
  ],
  [
    "gui/apps/desktop/scripts/desktop-release-channel.mjs",
    new Set(["BB_DESKTOP_RELEASE_CHANNEL"]),
  ],
  [
    "gui/apps/desktop/src/desktop-browser-broker-client.ts",
    new Set([".bb-machines"]),
  ],
  [
    "gui/apps/desktop/src/desktop-browser-view.ts",
    new Set(["bb-browser-automation-"]),
  ],
  [
    "gui/apps/desktop/test/desktop-browser-view-manager.test.ts",
    new Set(["bb-browser-automation-"]),
  ],
  ["gui/apps/desktop/src/desktop-crash-report.ts", new Set(["BB_TELEMETRY"])],
  ["gui/apps/desktop/src/room-cli-shim.ts", new Set(["bb-app"])],

  // CLI legacy enrollment inspection and version package name fallback
  [
    "gui/apps/cli/src/commands/machine-enrollment.ts",
    new Set([".bb-machines", "BB_ALLOW_INSECURE_SERVER_URL", "bb-app"]),
  ],
  ["gui/apps/cli/src/version.ts", new Set(["BB_APP_VERSION", "bb-app"])],
  [
    "gui/apps/cli/src/__tests__/plugin-build.test.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],

  // Dual-accept legacy headers and /install/bb-app.tgz alias across connect, host-daemon, server, sdk, tunnel-client
  [
    "gui/apps/connect/src/protocol-headers.ts",
    new Set([
      "x-bb-connect-machine",
      "x-bb-gate-auth",
      "x-bb-gate-machine-id",
      "x-bb-tunnel-session",
      "x-bb-tunnel-target",
    ]),
  ],
  ["gui/apps/connect/src/tunnel-do.ts", new Set(["x-bb-tunnel-offline"])],
  [
    "gui/apps/connect/src/worker.ts",
    new Set(["bb-app", "x-bb-artifact-sha256"]),
  ],
  ["gui/apps/host-daemon/src/app.ts", new Set(["x-bb-connect-machine"])],
  [
    "gui/apps/host-daemon/src/command-handlers/teleport.ts",
    new Set(["BB_PI_BRIDGE_SESSION_DIR"]),
  ],
  [
    "gui/apps/host-daemon/src/connect-tunnel/index.ts",
    new Set(["x-bb-connect-machine"]),
  ],
  [
    "gui/apps/host-daemon/src/protocol-self-update.ts",
    new Set(["BB_APP_NPM_PREFIX", "bb-app", "x-bb-artifact-sha256"]),
  ],
  [
    "gui/apps/host-daemon/src/server-client.ts",
    new Set(["x-bb-connect-machine"]),
  ],
  [
    "gui/apps/server/src/assets/install-machine.sh",
    new Set([
      ".bb-machines",
      "BB_DATA_DIR",
      "BB_INSTALL_SKIP_SERVICE",
      "app.getbb.host-daemon",
      "bb-app",
      "bb-host-daemon-",
    ]),
  ],
  [
    "gui/apps/server/src/request-context.ts",
    new Set(["x-bb-gate-auth", "x-bb-gate-machine-id"]),
  ],
  [
    "gui/apps/server/src/routes/plugins/wire-auth.ts",
    new Set(["x-bb-plugin-token"]),
  ],
  [
    "gui/apps/server/src/routes/projects/workspace-routes.ts",
    new Set(["x-bb-content-encoding"]),
  ],
  [
    "gui/apps/server/src/server.ts",
    new Set(["bb-app", "x-bb-artifact-sha256"]),
  ],
  [
    "gui/apps/server/src/services/hosts/local-file-stream.ts",
    new Set(["x-bb-content-encoding"]),
  ],
  [
    "gui/apps/server/src/services/install/host-artifact.ts",
    new Set(["bb-app"]),
  ],
  [
    "gui/apps/server/src/services/cloudroom/session-import-more.ts",
    new Set(["BB_PI_BRIDGE_SESSION_DIR"]),
  ],
  [
    "gui/apps/server/src/services/cloudroom/teleport-local.ts",
    new Set(["BB_PI_BRIDGE_SESSION_DIR"]),
  ],
  [
    "gui/apps/server/src/services/machines/server-access.ts",
    new Set(["BB_ALLOW_INSECURE_SERVER_URL"]),
  ],
  [
    "gui/apps/server/src/services/plugins/plugin-rpc-caller.ts",
    new Set(["x-bb-plugin-caller"]),
  ],
  [
    "gui/apps/server/src/services/plugins/plugin-runtime.ts",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/apps/server/test/services/plugins/plugin-app-bundle.test.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],

  // Config legacy BB_* env fallbacks and runtime file read fallback
  [
    "gui/packages/config/src/app-managed-config.ts",
    new Set([
      "BB_APP_URL",
      "BB_INFERENCE",
      "BB_INFERENCE_FALLBACK",
      "BB_LOG_LEVEL",
      "BB_TRANSCRIPTION",
      "x-bb-connect-machine",
    ]),
  ],
  [
    "gui/packages/config/src/app-runtime-file.ts",
    new Set(["bb-app-runtime.json"]),
  ],
  [
    "gui/packages/config/src/app-surface.ts",
    new Set(["BB_APP_SURFACE", "x-bb-app-surface"]),
  ],
  [
    "gui/packages/config/src/env-vars.ts",
    new Set([
      "BB_APP_URL",
      "BB_APP_VERSION",
      "BB_BRIDGE_DIR",
      "BB_CLI_DIR",
      "BB_DEV_APP_HOST",
      "BB_DEV_APP_PORT",
      "BB_EXTERNAL_URL",
      "BB_FF_PLACEHOLDER",
      "BB_FF_TIMELINE_WINDOW_EVENT_BUDGET",
      "BB_HOST_DAEMON_AUTO_UPDATE",
      "BB_HOST_DAEMON_PORT",
      "BB_HOST_ENROLL_KEY",
      "BB_HOST_ID",
      "BB_HOST_NAME",
      "BB_INFERENCE",
      "BB_INFERENCE_FALLBACK",
      "BB_INHERITED_SKILLS_ROOTS",
      "BB_LOG_LEVEL",
      "BB_MARKETPLACE_URL",
      "BB_SERVER_BIND_HOST",
      "BB_SERVER_LAUNCH_ID",
      "BB_SERVER_PORT",
      "BB_SERVER_URL",
      "BB_TELEMETRY",
      "BB_TRANSCRIPTION",
    ]),
  ],
  [
    "gui/packages/config/src/runtime.ts",
    new Set([
      "BB_APP_URL",
      "BB_BRIDGE_DIR",
      "BB_CLI_DIR",
      "BB_DATA_DIR",
      "BB_DEV_APP_PORT",
      "BB_ENVIRONMENT_ID",
      "BB_EXTERNAL_URL",
      "BB_HOST_DAEMON_PORT",
      "BB_HOST_ENROLL_KEY",
      "BB_HOST_ID",
      "BB_HOST_NAME",
      "BB_PROJECT_ID",
      "BB_SERVER_BIND_HOST",
      "BB_SERVER_HEADERS",
      "BB_SERVER_PORT",
      "BB_SERVER_URL",
      "BB_THREAD_ID",
      "BB_THREAD_STORAGE",
    ]),
  ],

  // Plugin SDK, plugin-build, plugin-registry, shared-ui, templates compat shims
  // Sandboxed agents can't read legacy machine installs' keys (privateDataPaths), as Read-only hides them (client.py)
  [
    "gui/packages/process-utils/src/plugin-process-paths.ts",
    new Set([".bb-machines"]),
  ],
  [
    "gui/packages/plugin-build/scripts/generate-runtime-export-manifest.mjs",
    new Set(["__bbPluginRuntime"]),
  ],
  [
    "gui/packages/plugin-build/src/build-plugin-app.ts",
    new Set(["__bbPluginRuntime"]),
  ],
  [
    "gui/packages/plugin-build/src/build-plugin-app.test.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  // Legacy `@get-bb/plugin-sdk` npm package for third-party BB plugins, and the internal workspace name the packer rewrites
  ["gui/apps/cli/src/commands/plugin.ts", new Set(["@get-bb/plugin-sdk"])],
  [
    "gui/packages/domain/src/plugin-sdk-version.ts",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/packages/plugin-sdk/scripts/pack-cloudroom-sdk.mjs",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/packages/plugin-build/src/plugin-sdk-install.ts",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/packages/plugin-build/src/runtime-shims.d.mts",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/packages/plugin-build/src/runtime-shims.mjs",
    new Set(["@get-bb/plugin-sdk"]),
  ],
  [
    "gui/packages/plugin-build/src/scope-plugin-utilities.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/packages/plugin-registry/r/portal-scope.json",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/packages/plugin-registry/r/responsive-overlay.json",
    new Set(["data-bb-portaled-overlay"]),
  ],
  [
    "gui/packages/plugin-registry/src/__tests__/vendor-all-items.test.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  [
    "gui/packages/plugin-sdk/src/app-contract.ts",
    new Set(["__bbPluginRuntime", "useBbNavigate"]),
  ],
  [
    "gui/packages/plugin-sdk/src/app.ts",
    new Set(["__bbPluginRuntime", "useBbNavigate"]),
  ],
  ["gui/packages/plugin-sdk/src/backend-contract.ts", new Set(["BbPluginApi"])],
  [
    "gui/packages/plugin-sdk/src/testing/app.tsx",
    new Set(["__bbPluginRuntime", "useBbNavigate"]),
  ],
  // Hide Cloudroom's old bridge in saved MCP configs.
  [
    "gui/packages/process-utils/src/local-mcp-servers.ts",
    new Set(["bb-bridge"]),
  ],
  [
    "gui/packages/process-utils/src/local-mcp-servers.ts",
    new Set(["bb-bridge"]),
  ],
  [
    "gui/packages/room-runtime/src/context.ts",
    new Set(["BB_HOST_DAEMON_PORT", "BB_SERVER_PORT"]),
  ],
  ["gui/packages/room-runtime/src/host.ts", new Set(["bb-app"])],
  [
    "gui/packages/sdk/src/areas/workspace.ts",
    new Set(["x-bb-content-encoding"]),
  ],
  [
    "gui/packages/shared-ui/src/components/ui/responsive-overlay.tsx",
    new Set(["data-bb-portaled-overlay"]),
  ],
  [
    "gui/packages/shared-ui/src/lib/portal-scope.ts",
    new Set(["data-bb-plugin-root", "data-bb-plugin"]),
  ],
  ["gui/packages/domain/src/plugins.ts", new Set(["bb-plugin-linear"])],
  [
    "gui/packages/host-daemon-contract/src/commands.ts",
    new Set(["bb-builtin", "bb-data-dir", "bb-project", "bb-user"]),
  ],
  [
    "gui/packages/templates/src/plugin-layout.ts",
    new Set(["@get-bb/plugin-sdk", "bb-plugin-sdk", "bb-plugin-sdk-app"]),
  ],
  ["gui/packages/tunnel-client/src/headers.ts", new Set(["x-bb-gate-auth"])],

  // Bundled plugin compat shims (legacy env fallbacks, historical transcripts, CLI alias, DB migration)
  [
    "gui/plugins/connect/src/server-access.ts",
    new Set(["x-bb-connect-machine"]),
  ],
  [
    "gui/plugins/monaco-editor/src/monaco.ts",
    new Set(["bb-plugin-monaco-editor"]),
  ],
  [
    "gui/plugins/provider-claude-code/server.ts",
    new Set(["BB_CLAUDE_CODE_EXECUTABLE"]),
  ],
  [
    "gui/plugins/provider-claude-code/src/bridge/sdk-session.ts",
    new Set(["BB_CLAUDE_CODE_EXECUTABLE"]),
  ],
  [
    "gui/plugins/provider-claude-code/src/tool-classification.ts",
    new Set(["bb-bridge"]),
  ],
  [
    "gui/plugins/provider-pi/src/bridge/session-paths.ts",
    new Set(["BB_PI_BRIDGE_SESSION_DIR"]),
  ],
  [
    "gui/plugins/provider-pi/src/declaration.ts",
    new Set(["BB_PI_BRIDGE_ARGS", "BB_PI_BRIDGE_COMMAND"]),
  ],
  // Older installs the guides still explain
  [
    "gui/packages/templates/src/templates/room-guide-machines.md",
    new Set([".bb-machines"]),
  ],
  [
    "gui/plugins/cloudroom-guide/skills/room-cli/references/thread-creation.md",
    new Set([".bb-machines"]),
  ],
  [
    "gui/plugins/cloudroom-guide/skills/room-cli/references/thread-operation.md",
    new Set(["bb-host-daemon-"]),
  ],
  ["gui/plugins/tasks/src/cli.ts", new Set(["bb-project"])],
  ["gui/plugins/tasks/src/schema.ts", new Set(["linked_bb_project_id"])],
]);

const SKIP =
  /(^|\/)(dist|node_modules|__fixtures__|recordings|drizzle)\/|\/fixtures\/|scripts\/check-no-legacy-bb-names\.mjs$|pnpm-lock\.yaml$/;
// Agents and users read the plugin skills and `room-cli guide` text, so those count as product files.
const IS_TEST_OR_DOC =
  /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\.|\/tests\.rs$|^(?!gui\/plugins\/[^/]+\/skills\/|gui\/packages\/templates\/src\/).*\.md$/;
const EXT = /\.(?:[cm]?[jt]sx?|css|json|md|html|ya?ml|sh|ps1|rs|py|nsh)$/;

const files = execFileSync(
  "git",
  [
    "ls-files",
    "-z",
    "gui/apps",
    "gui/packages",
    "gui/plugins",
    "gui/scripts",
    "gui/docs",
    "gui/turbo.json",
    "gui/.gitignore",
    "gui/package.json",
    "core/src",
    "core/integrations",
    "web/lib",
    "web/app",
  ],
  {
    encoding: "utf8",
  },
)
  .split("\0")
  .filter(
    (f) =>
      f &&
      existsSync(f) &&
      !SKIP.test(f) &&
      (EXT.test(f) || f.endsWith(".gitignore")),
  );

const violations = [];
for (const file of files) {
  const allowed = ALLOWED.get(file);
  const patterns = IS_TEST_OR_DOC.test(file)
    ? [BANNED_ALL]
    : IS_FRONTEND_STORAGE_FILE.test(file)
      ? [BANNED_ALL, BANNED_PROD, BANNED_FRONTEND_STORAGE]
      : [BANNED_ALL, BANNED_PROD];
  const lines = readFileSync(file, "utf8").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    for (const pattern of patterns) {
      for (const [token] of lines[i].matchAll(pattern)) {
        if (!allowed?.has(token)) {
          violations.push(`${file}:${i + 1}: retired BB name "${token}"`);
        }
      }
    }
  }
}

for (const v of violations) console.error(v);
if (violations.length > 0) process.exit(1);
console.log(
  `legacy BB name check: ${files.length} files clean (${ALLOWED.size} compat allowlist entries)`,
);
