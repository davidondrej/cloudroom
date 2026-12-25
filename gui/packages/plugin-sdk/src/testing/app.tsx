import * as React from "react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { act, render } from "@testing-library/react";
import type {
  PluginAppDefinition,
  PluginComposerScope,
  PluginRealtimeConnectionState,
  PluginRpcContract,
  PluginSdkApp,
  PluginSidebarThreadActions,
  RoomNavigate,
} from "@cloudroom/plugin-sdk";
import { collectPluginAppRegistrations } from "../internal/plugin-app-collector.js";
import { strictJsonRoundTrip } from "./app/json-and-clipboard.js";
import { createTestPluginSdkAppBase } from "./app/runtime-hooks.js";
import { createTestSlotEnv } from "./app/slot-builders.js";
import {
  SlotEnvContext,
  SlotLifecycleGuard,
  useSlotEnv,
} from "./app/slot-env-context.js";
import type {
  CapturedPluginApp,
  PluginAppModule,
  PluginAppSource,
  RenderSlotOptions,
  RenderedSlot,
} from "./app/types.js";

export { mountPluginContentScripts } from "./app/content-scripts.js";
export type {
  CapturedPluginApp,
  ComposerLog,
  ContentScriptTestMountOptions,
  ContentScriptThreadRowStatusCall,
  ExperimentalFixedTabOpenCall,
  MountedPluginContentScripts,
  NavigateCall,
  PluginAppSource,
  PluginRpcTestHandlers,
  PluginSdkTestFakes,
  RenderSlotOptions,
  RenderedSlot,
  RenderedSlotBehaviorDrivers,
  RenderedSlotInspectionState,
  RenderedSlotLifecycleControls,
  RpcCall,
  SdkCall,
  TestThreadActionsResolver,
} from "./app/types.js";

/** @internal One recorded `experimental_useSidebarThreadActions()` call; kept for plugins built against older SDKs. */
export interface SidebarActionCall {
  method: keyof PluginSidebarThreadActions;
  threadId?: string;
  environmentId?: string;
  options?: Record<string, unknown>;
  title?: string;
  pinned?: boolean;
  read?: boolean;
}

interface PluginRuntimeHost {
  __roomPluginRuntime?: { pluginSdkApp?: unknown; react?: unknown };
  __bbPluginRuntime?: { pluginSdkApp?: unknown; react?: unknown };
}

const testPluginSdkApp: PluginSdkApp = {
  ...createTestPluginSdkAppBase(),
  useBbNavigate(): RoomNavigate {
    return useSlotEnv("useBbNavigate").navigate;
  },
};

function isPluginAppDefinition(value: unknown): value is PluginAppDefinition {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as {
    __roomPluginApp?: unknown;
    __bbPluginApp?: unknown;
    setup?: unknown;
  };
  return (
    (candidate.__roomPluginApp === true || candidate.__bbPluginApp === true) &&
    typeof candidate.setup === "function"
  );
}

/**
 * Install the test plugin app runtime onto `globalThis.__roomPluginRuntime`
 * (mirrored onto `globalThis.__bbPluginRuntime` for compatibility).
 */
export function installTestPluginRuntime(): void {
  const host = globalThis as PluginRuntimeHost;
  const runtime = {
    ...host.__roomPluginRuntime,
    react:
      host.__roomPluginRuntime?.react ?? host.__bbPluginRuntime?.react ?? React,
    pluginSdkApp: testPluginSdkApp,
  };
  host.__roomPluginRuntime = runtime;
  host.__bbPluginRuntime = runtime;
}

/**
 * Install the test runtime, resolve a plugin app export or lazy loader, and
 * collect its validated slot registrations.
 */
export async function loadPluginApp(
  source: PluginAppSource,
): Promise<CapturedPluginApp> {
  installTestPluginRuntime();
  const loaded = typeof source === "function" ? await source() : source;
  const definition = isPluginAppDefinition(loaded)
    ? loaded
    : (loaded as PluginAppModule).default;
  if (!isPluginAppDefinition(definition)) {
    throw new Error(
      "the bundle's default export is not definePluginApp(...) from @cloudroom/plugin-sdk/app",
    );
  }
  return collectPluginAppRegistrations(definition);
}

/**
 * Mount one plugin slot component under mocked host hooks and return Testing
 * Library utilities alongside behavior drivers, inspection logs, and lifecycle
 * controls.
 */
export function renderSlot<
  Props extends object,
  Contract extends PluginRpcContract = PluginRpcContract,
>(
  registration: { component: ComponentType<Props> },
  props: Props,
  options: RenderSlotOptions<Contract> = {},
): RenderedSlot {
  installTestPluginRuntime();
  const { env, composer, clipboardWrites } = createTestSlotEnv(
    options as RenderSlotOptions<never>,
  );

  const wrapTree = (ui: ReactNode): ReactElement => (
    <SlotEnvContext.Provider value={env}>
      <SlotLifecycleGuard onUnmount={composer.releaseOwnership}>
        {ui}
      </SlotLifecycleGuard>
    </SlotEnvContext.Provider>
  );

  const Component = registration.component;
  const rendered = render(wrapTree(<Component {...props} />));

  const rerenderSlot = (ui: ReactNode): void => {
    rendered.rerender(wrapTree(ui));
  };
  const unmountSlot = (): void => {
    if (!composer.isActive()) return;
    rendered.unmount();
  };
  const emitRealtime = async (
    channel: string,
    payload: unknown,
  ): Promise<void> => {
    const wirePayload =
      payload === undefined
        ? null
        : strictJsonRoundTrip(payload, `realtime "${channel}" payload`);
    const listeners = env.realtimeHandlers.get(channel);
    await act(async () => {
      for (const listener of [...(listeners ?? [])]) {
        listener(wirePayload);
      }
    });
  };
  const setRealtimeConnectionState = async (
    state: PluginRealtimeConnectionState,
  ): Promise<void> => {
    await act(async () => env.realtimeConnection.setState(state));
  };
  const setComposerText = async (text: string): Promise<void> => {
    await act(async () => composer.setText(text));
  };
  const setComposerScope = async (
    scope: PluginComposerScope,
  ): Promise<void> => {
    await act(async () => composer.setScope(scope));
  };

  const behavior = {
    emitRealtime,
    setRealtimeConnectionState,
    setComposerText,
    setComposerScope,
  };
  const inspection = {
    rpcCalls: env.rpcCalls,
    navigateCalls: env.navigateCalls,
    experimental_fixedTabOpenCalls: env.experimental_fixedTabOpenCalls,
    sidebarActionCalls: env.sidebarActionCalls,
    experimental_environmentArchiveCalls: env.environmentArchiveCalls,
    sdkCalls: env.sdkCalls,
    experimental_clipboardWrites: clipboardWrites,
    composer: env.composerLog,
  };

  return {
    ...rendered,
    rerender: rerenderSlot,
    unmount: unmountSlot,
    ...behavior,
    ...inspection,
    behavior,
    inspection,
    lifecycle: { rerender: rerenderSlot, unmount: unmountSlot },
  };
}
