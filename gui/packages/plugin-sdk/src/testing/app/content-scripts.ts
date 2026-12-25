import type {
  ExperimentalClipboardContent,
  PluginComposerThreadRowStatus,
  PluginContentScriptDisposer,
} from "@cloudroom/plugin-sdk";
import { normalizePluginThreadRowStatus } from "../../internal/composer-customization-validation.js";
import { captureClipboardWrites } from "./json-and-clipboard.js";
import type {
  CapturedPluginApp,
  ContentScriptTestMountOptions,
  ContentScriptThreadRowStatusCall,
  MountedPluginContentScripts,
} from "./types.js";

interface ActiveContentScript {
  readonly id: string;
  readonly cleanup: PluginContentScriptDisposer | null;
}

interface ContentScriptRuntimeState {
  readonly pluginId: string;
  readonly abort: AbortController;
  readonly mounted: ActiveContentScript[];
  readonly statusByThread: Map<string, PluginComposerThreadRowStatus>;
  readonly statusLog: ContentScriptThreadRowStatusCall[];
  readonly clipboardWrites: ExperimentalClipboardContent[];
  tornDown: boolean;
}

function recordRowStatusUpdate(
  state: ContentScriptRuntimeState,
  rawThreadId: unknown,
  rawStatus: unknown,
): void {
  if (state.abort.signal.aborted) return;
  if (typeof rawThreadId !== "string" || rawThreadId.trim() === "") {
    console.warn(
      `bb plugin "${state.pluginId}": contentScript.experimental_setThreadRowStatus: "threadId" must be a non-empty string`,
    );
    return;
  }
  const threadId = rawThreadId.trim();
  const validated = normalizePluginThreadRowStatus(rawStatus, (msg) => {
    console.warn(`bb plugin "${state.pluginId}": ${msg}`);
  });
  if (validated === undefined) return;

  const cloned = validated ? { ...validated } : null;
  state.statusLog.push({ threadId, status: cloned });
  if (cloned) {
    state.statusByThread.set(threadId, cloned);
  } else {
    state.statusByThread.delete(threadId);
  }
}

async function teardownContentScripts(
  state: ContentScriptRuntimeState,
): Promise<void> {
  if (state.tornDown) return;
  state.tornDown = true;
  state.abort.abort();

  for (let i = state.mounted.length - 1; i >= 0; i -= 1) {
    const item = state.mounted[i]!;
    if (!item.cleanup) continue;
    try {
      await item.cleanup();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[plugin:${state.pluginId}] content script "${item.id}" cleanup failed: ${reason}`,
      );
    }
  }
  state.statusByThread.clear();
}

function createInspectionView(
  state: ContentScriptRuntimeState,
): MountedPluginContentScripts["inspection"] {
  return {
    get mountedIds() {
      return state.mounted.map((item) => item.id);
    },
    signal: state.abort.signal,
    get disposed() {
      return state.tornDown;
    },
    get threadRowStatusCalls() {
      return state.statusLog.map((record) => ({
        threadId: record.threadId,
        status: record.status ? { ...record.status } : null,
      }));
    },
    getThreadRowStatus(threadId) {
      const current = state.statusByThread.get(threadId);
      return current ? { ...current } : null;
    },
    experimental_clipboardWrites: state.clipboardWrites,
  };
}

/**
 * Mount all content scripts registered by a captured plugin app, rolling back
 * already-mounted scripts if any mount call throws or returns a non-function.
 */
export async function mountPluginContentScripts(
  app: CapturedPluginApp,
  options: ContentScriptTestMountOptions,
): Promise<MountedPluginContentScripts> {
  const state: ContentScriptRuntimeState = {
    pluginId: options.pluginId,
    abort: new AbortController(),
    mounted: [],
    statusByThread: new Map(),
    statusLog: [],
    clipboardWrites: captureClipboardWrites(
      options.experimental_copyToClipboard,
    ),
    tornDown: false,
  };

  const baseContext = {
    pluginId: options.pluginId,
    generation: options.generation ?? 1,
    signal: state.abort.signal,
    ...(options.omitExperimentalThreadRowStatus
      ? {}
      : {
          experimental_setThreadRowStatus: (
            threadId: unknown,
            status: unknown,
          ) => recordRowStatusUpdate(state, threadId, status),
        }),
  };

  try {
    for (const script of app.contentScripts) {
      const result = await script.mount(baseContext);
      if (result !== undefined && typeof result !== "function") {
        throw new Error(
          `content script "${script.id}" mount must return a cleanup function, a promise of one, or nothing`,
        );
      }
      state.mounted.push({ id: script.id, cleanup: result ?? null });
    }
  } catch (err) {
    await teardownContentScripts(state);
    throw err;
  }

  return {
    inspection: createInspectionView(state),
    lifecycle: { dispose: () => teardownContentScripts(state) },
  };
}
