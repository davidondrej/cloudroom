import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as jsxRuntime from "react/jsx-runtime";
import * as jsxDevRuntime from "react/jsx-dev-runtime";
import * as pierreDiffs from "@pierre/diffs";
import * as radixContextMenu from "@radix-ui/react-context-menu";
import * as radixDialog from "@radix-ui/react-dialog";
import * as radixDropdownMenu from "@radix-ui/react-dropdown-menu";
import * as radixHoverCard from "@radix-ui/react-hover-card";
import * as radixMenubar from "@radix-ui/react-menubar";
import * as radixNavigationMenu from "@radix-ui/react-navigation-menu";
import * as radixPopover from "@radix-ui/react-popover";
import * as radixSelect from "@radix-ui/react-select";
import { CancelledError, type QueryClient } from "@tanstack/react-query";
import type { InstalledPlugin } from "@cloudroom/server-contract";
import type {
  PluginContentScriptContext,
  PluginContentScriptRegistration,
} from "@cloudroom/plugin-sdk";
import { normalizePluginThreadRowStatus } from "@cloudroom/plugin-sdk/internal/composer-customization-validation";
import * as sharedUiIcon from "@cloudroom/shared-ui/icon";
import * as radixAlertDialog from "@cloudroom/shared-ui/lib/alert-dialog-primitive";
import * as clsx from "@cloudroom/shared-ui/lib/clsx";
import * as classVarianceAuthority from "@cloudroom/shared-ui/lib/cva";
import * as sonner from "@cloudroom/shared-ui/lib/sonner";
import * as tailwindMerge from "@cloudroom/shared-ui/lib/tailwind-merge";
import * as radixTooltip from "@cloudroom/shared-ui/lib/tooltip-primitive";
import * as vaul from "@cloudroom/shared-ui/lib/vaul";
import * as questionFormHost from "@cloudroom/shared-ui/question-form-host";
import { resetCrashedPluginSlots } from "@/components/plugin/PluginSlotMount";
import { markEnabledPluginListStale } from "@/hooks/cache-owners/plugin-cache-owner";
import { pluginListQueryOptions } from "@/hooks/queries/plugin-settings-queries";
import * as browserDimming from "@/hooks/useBrowserDimmingModal";
import { getPluginPanelRoutePluginId } from "@/lib/links/routes";
import { appQueryClient } from "@/lib/net/app-query";
import { createRecordingToast } from "@/lib/shell/notifications";
import {
  setPluginFrontendReconcilePending,
  setServerPluginsStarting,
} from "./boot-state";
import { setPluginLogoUrls } from "./branding";
import {
  collectPluginAppRegistrations,
  isPluginAppDefinition,
} from "./definition";
import { runWithPluginDomIsolationAsync } from "./dom-guard";
import { createGatedPierreDiffsReact } from "./gated-diffs";
import {
  clearPluginThreadRowStatusesByOwner,
  setPluginThreadRowStatus,
} from "./row-status";
import { pluginSdkAppImplementation } from "./sdk-app";
import {
  beginPluginSlotBatch,
  removePluginSlotRegistrations,
  setPluginSlotRegistrations,
  type PluginRegistrationSet,
} from "./slots";
import { applyPluginCss, retainPluginCss } from "./styles";

const LOAD_CONCURRENCY = 3;
/** For a content script's mount and for its cleanup. */
const SCRIPT_TIMEOUT_MS = 10_000;
const SLOT_BATCH_MAX_HOLD_MS = 150;
/** Waits for quiet, but not longer than the second one. */
const REFRESH_QUIET_MS = 250;
const REFRESH_LATEST_MS = 1_000;

/**
 * What plugin bundles get instead of their own copy. The keys are fixed by `RUNTIME_SLOT_BY_SPECIFIER` in plugin-build.
 * Plugins built for BB read it under BB's name (ADR 0183).
 */
export function installPluginRuntime(): void {
  if (Reflect.get(globalThis, "__roomPluginRuntime") !== undefined) return;
  const runtime = {
    react: React,
    reactDom: ReactDOM,
    reactDomClient: ReactDOMClient,
    jsxRuntime,
    jsxDevRuntime,
    pluginSdkApp: pluginSdkAppImplementation,
    radixAlertDialog,
    radixContextMenu,
    radixDialog,
    radixDropdownMenu,
    radixHoverCard,
    radixMenubar,
    radixNavigationMenu,
    radixPopover,
    radixSelect,
    radixTooltip,
    sonner: { ...sonner, toast: createRecordingToast(sonner.toast) },
    vaul,
    pierreDiffs,
    pierreDiffsReact: createGatedPierreDiffsReact(),
    clsx,
    tailwindMerge,
    classVarianceAuthority,
    sharedUiIcon,
    questionFormHost,
    browserDimming,
  };
  Object.assign(globalThis, {
    __roomPluginRuntime: runtime,
    __bbPluginRuntime: runtime,
  });
}

const messageOf = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

// ---- Which plugins have a frontend

interface PluginFrontendCandidate {
  pluginId: string;
  bundle: NonNullable<InstalledPlugin["app"]["bundle"]>;
}

const RUNNING = new Set<InstalledPlugin["status"]>([
  "running",
  "degraded",
  "needs-configuration",
]);

async function readPluginList(
  queryClient: QueryClient,
): Promise<InstalledPlugin[]> {
  try {
    return await queryClient.fetchQuery(
      pluginListQueryOptions({ enabled: true }),
    );
  } catch (error) {
    // Leaving the page cancels reads. Every plugin waits for this one, so ask again.
    if (error instanceof CancelledError) return readPluginList(queryClient);
    setServerPluginsStarting(false);
    const status =
      error instanceof Error && "status" in error ? error.status : null;
    if (status === 401 || status === 403) return []; // Signed out.
    throw error;
  }
}

export async function fetchFrontendCandidates(
  queryClient: QueryClient = appQueryClient,
): Promise<PluginFrontendCandidate[]> {
  const plugins = await readPluginList(queryClient);
  setServerPluginsStarting(plugins.some(({ status }) => status === "starting"));
  setPluginLogoUrls(
    new Map(
      plugins.map((plugin) => [
        plugin.id,
        {
          displayName: plugin.name,
          icon: plugin.icon,
          compactIconUrl: plugin.iconUrl,
          logoUrl: plugin.logoUrl,
          logoDarkUrl: plugin.logoDarkUrl,
          icons: new Map(Object.entries(plugin.icons ?? {})),
        },
      ]),
    ),
  );
  return plugins.flatMap(({ id, status, app }) =>
    RUNNING.has(status) && app.bundle
      ? [{ pluginId: id, bundle: app.bundle }]
      : [],
  );
}

/** The plugin of the open page first, then the small ones. */
function inLoadOrder(
  candidates: readonly PluginFrontendCandidate[],
  routePluginId: string | null,
): PluginFrontendCandidate[] {
  return [...candidates].sort((a, b) => {
    if (a.pluginId === routePluginId) return -1;
    if (b.pluginId === routePluginId) return 1;
    return a.bundle.jsBytes - b.bundle.jsBytes;
  });
}

// ---- Plugins on the page

interface PluginFrontendFailure {
  phase: "load" | "setup" | "mount" | "dispose";
  message: string;
  scriptId: string | null;
}

interface ActiveGenerationDiagnostic {
  generation: number;
  hash: string;
  contentScriptIds: readonly string[];
}

export type PluginFrontendDiagnostic = { pluginId: string } & (
  | {
      status: "active";
      active: ActiveGenerationDiagnostic;
      lastFailure: PluginFrontendFailure | null;
      shortcutWarnings: readonly string[];
    }
  | {
      status: "failed";
      active: ActiveGenerationDiagnostic | null;
      lastFailure: PluginFrontendFailure;
    }
  | {
      status: "needs-update";
      active: ActiveGenerationDiagnostic | null;
      sdkMajor: number;
      sdkVersion: string;
      lastFailure: null;
    }
);

type Cleanup = () => void | Promise<void>;

/** One loaded version of one plugin. */
interface Generation {
  hash: string;
  /** Aborted as soon as its cleanup starts. */
  controller: AbortController;
  scripts: { id: string; cleanup: Cleanup | null }[];
  releaseCss: (() => void) | null;
  /** Owns the thread row statuses this generation sets. */
  statusOwner: symbol;
}

interface PluginFrontendReconcileState {
  /** Aborted when the page goes away for good. Nothing new starts after that. */
  page: AbortController;
  /**
   * The newest update per plugin. An update that comes back from an `await` and is no longer listed here was replaced,
   * or its plugin or page is gone: it must not show anything.
   */
  updates: Map<string, symbol>;
  /** Includes a generation that is still mounting. */
  activeGenerations: Map<string, Generation>;
  /** Only goes up, also after a plugin was removed. */
  lastGeneration: Map<string, number>;
  /** Replaced on every change, for React. */
  diagnostics: ReadonlyMap<string, PluginFrontendDiagnostic>;
}

export interface PluginFrontendReconcileDeps {
  fetchCandidates: () => Promise<PluginFrontendCandidate[]>;
  importModule: (url: string) => Promise<unknown>;
  warn: (message: string) => void;
  applyCss: (pluginId: string, url: string | null) => void | Promise<void>;
  /** Switches the plugin's CSS on until the returned function is called. */
  retainCss: (pluginId: string) => () => void;
  resetCrashedSlots: (pluginId: string) => void;
  setRegistrations: (
    pluginId: string,
    registrations: PluginRegistrationSet,
  ) => void;
  removeRegistrations: (pluginId: string) => void;
  beginSlotBatch: () => () => void;
  routePluginId: () => string | null;
  diagnosticsChanged?: (() => void) | undefined;
  mountTimeoutMs?: number | undefined;
}

export function createPluginFrontendReconcileState(): PluginFrontendReconcileState {
  return {
    page: new AbortController(),
    updates: new Map(),
    activeGenerations: new Map(),
    lastGeneration: new Map(),
    diagnostics: new Map(),
  };
}

/** Everything done to one plugin in one run. */
function createPluginUpdate(
  pluginId: string,
  state: PluginFrontendReconcileState,
  deps: PluginFrontendReconcileDeps,
) {
  const update = Symbol(pluginId);
  const isCurrent = () => state.updates.get(pluginId) === update;

  function report(diagnostic: PluginFrontendDiagnostic | null): void {
    const next = new Map(state.diagnostics);
    if (diagnostic === null) next.delete(pluginId);
    else next.set(pluginId, diagnostic);
    state.diagnostics = next;
    deps.diagnosticsChanged?.();
  }

  /**
   * Runs a content script's code with the DOM guarded, but not longer than the limit: one that hangs must not block the
   * plugin's updates or keep the whole app guarded. What it answers after that goes to `onLate`.
   */
  async function runLimited<T>(
    what: "mount" | "cleanup",
    code: () => T | Promise<T>,
    controller = new AbortController(),
    onLate: (result: T) => void = () => {},
  ): Promise<T> {
    const { mountTimeoutMs: limitMs = SCRIPT_TIMEOUT_MS } = deps;
    const running = runWithPluginDomIsolationAsync(
      code,
      pluginId,
      controller.signal,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error(`${what} timed out after ${limitMs}ms`));
        running.then(onLate, () => {});
      }, limitMs);
    });
    try {
      return await Promise.race([running, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function runCleanup(
    scriptId: string,
    cleanup: Cleanup,
  ): Promise<PluginFrontendFailure | null> {
    try {
      await runLimited("cleanup", cleanup);
      return null;
    } catch (error) {
      const message = messageOf(error);
      deps.warn(
        `[plugin:${pluginId}] content script "${scriptId}" cleanup failed: ${message}`,
      );
      return { phase: "dispose", message, scriptId };
    }
  }

  /** Every cleanup runs, the newest script first. Returns the first failure. */
  async function dispose(
    generation: Generation,
  ): Promise<PluginFrontendFailure | null> {
    generation.controller.abort();
    clearPluginThreadRowStatusesByOwner(generation.statusOwner);
    let failure: PluginFrontendFailure | null = null;
    for (const { id, cleanup } of generation.scripts.splice(0).reverse()) {
      const failed = cleanup && (await runCleanup(id, cleanup));
      failure ??= failed;
    }
    generation.releaseCss?.();
    generation.releaseCss = null;
    return failure;
  }

  async function removeUi(): Promise<void> {
    const generation = state.activeGenerations.get(pluginId);
    if (generation === undefined) return;
    state.activeGenerations.delete(pluginId);
    await dispose(generation);
    // The page may have come back, with a new generation, during a slow cleanup.
    if (state.activeGenerations.has(pluginId)) return;
    deps.removeRegistrations(pluginId);
    await deps.applyCss(pluginId, null);
  }

  async function fail(failure: PluginFrontendFailure): Promise<void> {
    await removeUi();
    if (!isCurrent()) return;
    report({ pluginId, status: "failed", active: null, lastFailure: failure });
  }

  /** The bundle's default export. */
  async function importBundle(url: string): Promise<unknown> {
    const module = await deps.importModule(url);
    if (typeof module === "object" && module !== null) {
      return "default" in module ? module.default : undefined;
    }
    throw new Error("bundle did not evaluate to a module namespace");
  }

  function createScriptContext(
    { controller: { signal }, statusOwner }: Generation,
    generation: number,
  ): PluginContentScriptContext {
    const reject = (reason: string) =>
      deps.warn(`Cloudroom plugin "${pluginId}": ${reason}`);
    return {
      pluginId,
      generation,
      signal,
      experimental_setThreadRowStatus(threadId: unknown, value: unknown) {
        if (signal.aborted) return;
        const id = typeof threadId === "string" ? threadId.trim() : "";
        if (id === "") {
          reject(
            'contentScript.experimental_setThreadRowStatus: "threadId" must be a non-empty string',
          );
          return;
        }
        const status = normalizePluginThreadRowStatus(value, reject);
        if (status === undefined) return;
        setPluginThreadRowStatus(id, pluginId, status, statusOwner);
      },
    };
  }

  /** Throws when the script fails or takes too long. A cleanup that arrives after that still runs. */
  function mount(
    script: PluginContentScriptRegistration,
    context: PluginContentScriptContext,
    controller: AbortController,
  ): Promise<Cleanup | null> {
    const run = async () => {
      const cleanup: unknown = await script.mount(context);
      if (cleanup === undefined) return null;
      if (typeof cleanup === "function") return cleanup as Cleanup;
      throw new Error(
        "mount must return a cleanup function, a promise of one, or nothing",
      );
    };
    return runLimited("mount", run, controller, (cleanup) => {
      if (cleanup) void runCleanup(script.id, cleanup);
    });
  }

  async function activate(
    bundle: PluginFrontendCandidate["bundle"],
    app: unknown,
  ): Promise<void> {
    const shortcutWarnings: string[] = [];
    let registrations;
    try {
      // In here, because a getter of the plugin can throw too.
      if (!isPluginAppDefinition(app)) {
        throw new Error(
          "the bundle's default export is not definePluginApp(...) from @cloudroom/plugin-sdk/app",
        );
      }
      registrations = collectPluginAppRegistrations(
        app,
        (reason) =>
          deps.warn(
            `[plugin:${pluginId}] composer customization rejected: ${reason}`,
          ),
        (reason) => {
          deps.warn(`[plugin:${pluginId}] ${reason}`);
          shortcutWarnings.push(reason);
        },
      );
    } catch (error) {
      const message = messageOf(error);
      deps.warn(
        `[plugin:${pluginId}] frontend registration failed: ${message}`,
      );
      return fail({ phase: "setup", message, scriptId: null });
    }
    const { contentScripts } = registrations;
    const number = (state.lastGeneration.get(pluginId) ?? 0) + 1;
    state.lastGeneration.set(pluginId, number);
    const next: Generation = {
      hash: bundle.hash,
      controller: new AbortController(),
      scripts: [],
      releaseCss: null,
      statusOwner: Symbol(`${pluginId}:content-script-generation:${number}`),
    };
    const previous = state.activeGenerations.get(pluginId);
    state.activeGenerations.set(pluginId, next);
    await deps.applyCss(pluginId, bundle.cssUrl);
    if (contentScripts.length > 0 && isCurrent()) {
      next.releaseCss = deps.retainCss(pluginId);
    }
    const lastFailure = previous ? await dispose(previous) : null;
    const context = createScriptContext(next, number);
    for (const script of contentScripts) {
      if (!isCurrent()) return;
      const { id } = script;
      try {
        const cleanup = await mount(script, context, next.controller);
        if (isCurrent()) next.scripts.push({ id, cleanup });
        else if (cleanup) await runCleanup(id, cleanup);
      } catch (error) {
        await dispose(next);
        if (!isCurrent()) return;
        const message = messageOf(error);
        deps.warn(
          `[plugin:${pluginId}] content script "${id}" mount failed: ${message}`,
        );
        return fail({ phase: "mount", message, scriptId: id });
      }
    }
    if (!isCurrent()) return;
    deps.setRegistrations(pluginId, registrations);
    report({
      pluginId,
      status: "active",
      active: {
        generation: number,
        hash: bundle.hash,
        contentScriptIds: contentScripts.map(({ id }) => id),
      },
      lastFailure,
      shortcutWarnings,
    });
  }

  return {
    removeUi,
    async load(bundle: PluginFrontendCandidate["bundle"]): Promise<void> {
      const shown = state.diagnostics.get(pluginId);
      if (shown?.status === "active" && shown.active.hash === bundle.hash) {
        // Does nothing, unless the stylesheet failed to load.
        await deps.applyCss(pluginId, bundle.cssUrl);
        return;
      }
      state.updates.set(pluginId, update);
      deps.resetCrashedSlots(pluginId);
      if (!bundle.compatible) {
        const { sdkMajor, sdkVersion } = bundle;
        deps.warn(
          `[plugin:${pluginId}] frontend bundle was built against plugin SDK ${sdkVersion} (incompatible major) — skipping until the plugin is updated`,
        );
        await removeUi();
        if (!isCurrent()) return;
        return report({
          pluginId,
          status: "needs-update",
          active: null,
          sdkMajor,
          sdkVersion,
          lastFailure: null,
        });
      }
      let app;
      try {
        app = await importBundle(bundle.jsUrl);
      } catch (error) {
        const message = messageOf(error);
        deps.warn(
          `[plugin:${pluginId}] frontend bundle failed to load: ${message}`,
        );
        if (!isCurrent()) return;
        return fail({ phase: "load", message, scriptId: null });
      }
      if (isCurrent()) await activate(bundle, app);
    },
    /** Also stops an update that is still running. */
    async remove(): Promise<void> {
      state.updates.set(pluginId, update);
      await removeUi();
      if (!isCurrent()) return;
      state.updates.delete(pluginId);
      report(null);
    },
  };
}

/** Brings the page in line with the plugin list. A failing plugin never touches another one. */
export async function reconcilePluginFrontends(
  state: PluginFrontendReconcileState,
  deps: PluginFrontendReconcileDeps,
): Promise<void> {
  const { signal } = state.page;
  if (signal.aborted) return;
  const candidates = await deps.fetchCandidates();
  const listed = new Set(candidates.map(({ pluginId }) => pluginId));
  for (const pluginId of state.diagnostics.keys()) {
    if (signal.aborted) return;
    if (!listed.has(pluginId)) {
      await createPluginUpdate(pluginId, state, deps).remove();
    }
  }
  if (signal.aborted) return;
  const waiting = inLoadOrder(candidates, deps.routePluginId()).values();
  // The workers share one iterator, so each takes the next plugin when it is done.
  const work = async () => {
    for (const { pluginId, bundle } of waiting) {
      if (signal.aborted) return;
      await createPluginUpdate(pluginId, state, deps).load(bundle);
    }
  };
  const endBatch = deps.beginSlotBatch();
  try {
    await Promise.all(Array.from({ length: LOAD_CONCURRENCY }, work));
  } finally {
    endBatch();
  }
}

async function disposePluginFrontends(
  state: PluginFrontendReconcileState,
  deps: PluginFrontendReconcileDeps,
): Promise<void> {
  state.page.abort();
  // What is still running is cleaned up when it comes back.
  state.updates.clear();
  state.diagnostics = new Map();
  deps.diagnosticsChanged?.();
  await Promise.all(
    [...state.activeGenerations.keys()].map((pluginId) =>
      createPluginUpdate(pluginId, state, deps).removeUi(),
    ),
  );
}

// ---- The app's own plugins

const appState = createPluginFrontendReconcileState();
const diagnosticsListeners = new Set<() => void>();
const appDeps: PluginFrontendReconcileDeps = {
  fetchCandidates: () => fetchFrontendCandidates(),
  importModule: (url) => import(/* @vite-ignore */ url),
  warn: (message) => console.warn(message),
  applyCss: applyPluginCss,
  retainCss: retainPluginCss,
  resetCrashedSlots: resetCrashedPluginSlots,
  setRegistrations: setPluginSlotRegistrations,
  removeRegistrations: removePluginSlotRegistrations,
  beginSlotBatch: () =>
    beginPluginSlotBatch({ maxHoldMs: SLOT_BATCH_MAX_HOLD_MS }),
  routePluginId: () => getPluginPanelRoutePluginId(window.location.pathname),
  diagnosticsChanged: () => {
    for (const listener of [...diagnosticsListeners]) listener();
  },
};

export const getPluginFrontendDiagnostics = () => appState.diagnostics;

export function subscribePluginFrontendDiagnostics(
  listener: () => void,
): () => void {
  diagnosticsListeners.add(listener);
  return () => {
    diagnosticsListeners.delete(listener);
  };
}

async function refreshNow(): Promise<void> {
  setPluginFrontendReconcilePending(true);
  if (appState.page.signal.aborted) appState.page = new AbortController();
  try {
    await markEnabledPluginListStale({ queryClient: appQueryClient });
    await reconcilePluginFrontends(appState, appDeps);
  } catch (error) {
    console.warn(`plugin frontend reconcile failed: ${messageOf(error)}`);
  }
  setPluginFrontendReconcilePending(false);
}

type Timer = ReturnType<typeof setTimeout>;
let quietTimer: Timer | undefined;
let latestTimer: Timer | undefined;
let refreshing = false;
let refreshAgain = false;

/** One run at a time, plus one when something changed during it. */
async function runRefreshes(): Promise<void> {
  clearTimeout(quietTimer);
  clearTimeout(latestTimer);
  latestTimer = undefined;
  refreshAgain = true;
  if (refreshing) return;
  refreshing = true;
  while (refreshAgain) {
    refreshAgain = false;
    await refreshNow();
  }
  refreshing = false;
}

function scheduleRefresh(): void {
  const run = () => void runRefreshes();
  clearTimeout(quietTimer);
  quietTimer = setTimeout(run, REFRESH_QUIET_MS);
  latestTimer ??= setTimeout(run, REFRESH_LATEST_MS);
}

let booted: Promise<void> | null = null;

/** The first load of all plugins. Never throws. */
export function startPluginFrontends(): Promise<void> {
  booted ??= (async () => {
    installPluginRuntime();
    // A page in the back/forward cache keeps its plugins, so only a real unload tears them down.
    window.addEventListener("pagehide", ({ persisted }) => {
      if (persisted) return;
      // The plugins are gone until the page comes back.
      setPluginFrontendReconcilePending(true);
      void disposePluginFrontends(appState, appDeps);
    });
    window.addEventListener("pageshow", ({ persisted }) => {
      if (persisted) void refreshPluginFrontends();
    });
    try {
      await reconcilePluginFrontends(appState, appDeps);
    } catch (error) {
      console.warn(`plugin frontend boot failed: ${messageOf(error)}`);
    }
  })();
  return booted;
}

/**
 * Something about the plugins changed: read the list again soon. All changes during the first load wait for its end and
 * share one run. At app start the server sends many, and a run next to the first load would load plugins twice.
 */
export function refreshPluginFrontends(): Promise<void> {
  return booted === null
    ? startPluginFrontends()
    : booted.then(scheduleRefresh);
}
