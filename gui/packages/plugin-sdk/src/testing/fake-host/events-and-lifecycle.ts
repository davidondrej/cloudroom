import { rmSync } from "node:fs";
import type {
  PluginEvents,
  PluginHooks,
  PluginServerApi,
  PluginStatusApi,
  PluginThreadEventName,
  PluginThreadEventPayloads,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import {
  pluginHookAlreadyRegisteredMessage,
  storePluginHook,
} from "../../internal/host-policy.js";
import { formatError, type FakeHostState } from "./state.js";
import type { FakePluginRegistrations } from "./types.js";

export function buildEventsAndCoreApis(state: FakeHostState): {
  events: PluginEvents;
  experimental_hooks: PluginHooks;
  status: PluginStatusApi;
  server: PluginServerApi;
  experimental_telemetry: RoomPluginApi["experimental_telemetry"];
} {
  const appUrl = state.options.appUrl ?? null;
  const loopbackBaseUrl =
    state.options.loopbackBaseUrl ?? "http://127.0.0.1:38886";
  const dataDir = state.options.dataDir ?? "/tmp/bb-fake-data-dir";

  return {
    events: {
      on(event, handler) {
        state.assertLive();
        const bucket = state.threadEventHandlers[event];
        if (bucket === undefined) {
          throw new Error(
            `unknown event "${String(event)}" — supported events: ${Object.keys(
              state.threadEventHandlers,
            ).join(", ")}`,
          );
        }
        bucket.push(handler);
      },
    },
    experimental_hooks: {
      on(hook, handler) {
        if (state.hooks[hook] !== null) {
          throw new Error(pluginHookAlreadyRegisteredMessage(hook));
        }
        storePluginHook(state.hooks, hook, handler);
      },
      async recheck(_hook) {
        state.assertLive();
        state.requestedDrains += 1;
      },
    },
    status: {
      needsConfiguration(message) {
        state.assertLive();
        state.needsConfigurationMessages.push(
          typeof message === "string" && message.length > 0
            ? message
            : "needs configuration",
        );
      },
    },
    server: {
      get experimental_appUrl(): string | null {
        state.assertLive();
        return appUrl;
      },
      get loopbackBaseUrl(): string {
        state.assertLive();
        return loopbackBaseUrl;
      },
      get experimental_loopbackHeaders(): Readonly<Record<string, string>> {
        state.assertLive();
        return {};
      },
      get experimental_dataDir(): string {
        state.assertLive();
        return dataDir;
      },
    },
    experimental_telemetry: {
      capture() {
        state.assertLive();
      },
    },
  };
}

export async function emitFakeThreadEvent<E extends PluginThreadEventName>(
  state: FakeHostState,
  event: E,
  payload: PluginThreadEventPayloads[E],
): Promise<{ errors: unknown[] }> {
  const errors: unknown[] = [];
  for (const handler of [...state.threadEventHandlers[event]]) {
    try {
      await handler(payload);
    } catch (error) {
      errors.push(error);
      state.emitLog("warn", `${event} handler failed: ${formatError(error)}`);
    }
  }
  return { errors };
}

export async function runInstallHandlers(state: FakeHostState): Promise<void> {
  state.assertLive();
  for (const handler of [...state.installHandlers]) {
    try {
      await handler();
    } catch (error) {
      state.emitLog("warn", `install handler failed: ${formatError(error)}`);
    }
  }
}

export async function disposeFakeHost(
  state: FakeHostState,
  cleanupStorage: boolean,
): Promise<void> {
  if (state.disposed) return;
  state.disposed = true;

  for (const [id, pending] of state.pendingInteractions) {
    clearTimeout(pending.timer);
    state.pendingInteractions.delete(id);
    pending.resolve({ outcome: "cancelled", reason: "plugin-disposed" });
  }
  for (const session of [...state.websocketSessions]) {
    await session.closeForReload();
  }
  for (const controller of state.serviceControllers) {
    controller.abort();
  }
  for (const hook of [...state.disposeHooks].reverse()) {
    try {
      await hook();
    } catch (error) {
      state.emitLog("warn", `dispose hook failed: ${formatError(error)}`);
    }
  }
  if (state.databaseHandle !== undefined) {
    try {
      state.databaseHandle.close();
    } catch (error) {
      state.emitLog("warn", `database close failed: ${formatError(error)}`);
    }
  }
  if (cleanupStorage) {
    rmSync(state.persistent.storageRoot, { recursive: true, force: true });
  }
  state.hostWorkerExitSubscriptions.splice(0);
  state.hostSignalSubscriptions.splice(0);
  state.invalidated = true;
}

export function buildRegistrationsView(
  state: FakeHostState,
): FakePluginRegistrations {
  return {
    settingsDescriptors: state.settingsDescriptors,
    httpRoutes: state.httpRoutes,
    websocketRoutes: state.websocketRoutes,
    get experimental_publishedRpcMethods() {
      const published: FakePluginRegistrations["experimental_publishedRpcMethods"] =
        [];
      for (const record of state.rpcHandlers.values()) {
        if (record.publication !== null) published.push(record.publication);
      }
      return published;
    },
    get rpcMethods() {
      return [...state.rpcHandlers.keys()];
    },
    services: state.services,
    schedules: state.schedules,
    get cli() {
      return state.cliRegistration;
    },
    agentTools: state.agentTools,
    get agentConfigurationProvider() {
      return state.agentConfigurationProvider;
    },
    get instructionProvider() {
      return state.instructionProvider;
    },
    get threadEventHandlers() {
      const counts = {} as Record<PluginThreadEventName, number>;
      for (const name of Object.keys(
        state.threadEventHandlers,
      ) as PluginThreadEventName[]) {
        counts[name] = state.threadEventHandlers[name].length;
      }
      return counts;
    },
    get hooks() {
      return { ...state.hooks };
    },
    get environmentCompositions() {
      return new Map(state.environmentCompositions);
    },
    get environmentProviders() {
      return new Map(state.environmentProviders);
    },
    get serverAccessProviders() {
      return new Map(state.serverAccessProviders);
    },
    get machineProviders() {
      return new Map(state.machineProviders);
    },
    mentionProviders: state.mentionProviders,
    providerRegistrations: state.providerRegistrations,
    providerEnvResolvers: state.providerEnvResolvers,
    providerEnvHealthResolvers: state.providerEnvHealthResolvers,
    aiServiceRegistrations: state.aiServiceRegistrations,
  };
}
