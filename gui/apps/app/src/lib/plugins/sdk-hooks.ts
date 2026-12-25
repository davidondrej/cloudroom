// The hooks plugins call. Plugins put what these return in their effect deps, so it
// is memoized by hand: the dev app runs without the React Compiler, and the compiler
// skips a function without a word.
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  useQuery,
  QueryClientContext,
  type QueryClient,
} from "@tanstack/react-query";
import { useStore } from "jotai";
import { matchPath, useLocation, useNavigate } from "react-router";
import { z } from "zod";
import {
  AUTOMATION_EDIT_ROUTE_PATH,
  AUTOMATIONS_PLUGIN_ID,
  getPluginPanelRoutePath,
  getProjectComposeRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
} from "@cloudroom/client-core";
import {
  jsonValueSchema,
  type JsonValue,
  type ThreadWithRuntime,
} from "@cloudroom/domain";
import type {
  ExperimentalAppPanel,
  ExperimentalFileOpenOptions,
  ExperimentalFixedTabTargetState,
  ExperimentalPluginFixedTabReference,
  PluginBrowserRoomSdk,
  PluginProvidersState,
  PluginRealtimeConnectionState,
  PluginRpcClient,
  PluginRpcContract,
  PluginSettingsState,
  RoomContext,
  RoomNavigate,
} from "@cloudroom/plugin-sdk";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePluginId } from "@/components/plugin/plugin-context";
import { usePluginThreadPanelOpenHandler } from "@/components/plugin/plugin-thread-panel-navigation";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { findSidebarNavigationThreadPlaceholder } from "@/hooks/cache-owners/query-cache";
import { getCachedThreadListPlaceholder } from "@/hooks/cache-owners/thread-list-query-keys";
import {
  pluginSdkSettingsQueryKey,
  threadQueryKey,
} from "@/hooks/queries/query-keys";
import { useSystemProviders } from "@/hooks/queries/system-provider-queries";
import { useOptionalQuickCreateProject } from "@/hooks/useQuickCreateProject";
import { useRouteState } from "@/hooks/useRouteState";
import {
  pluginComposeRouteState,
  useSetRootComposeProjectId,
} from "@/lib/composer/new-thread";
import { sdk } from "@/lib/net/sdk";
import { wsManager } from "@/lib/net/socket";
import { getPluginBoundSdk } from "@/lib/plugin-bound-sdk";
import {
  getPluginFixedTabOwnerId,
  useAppFixedTabTarget,
  useAppNavigationHost,
} from "@/lib/shell/navigation";
import { openThreadInSplit } from "@/lib/split/open";
import { deprecatedAlias } from "./old-names";

type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "json">>;

/** Names the exact spot, since JSON.stringify would drop or change the value without a word. */
function assertPlainJson(
  value: unknown,
  path: string,
  parents: readonly unknown[],
): void {
  const refuse = (problem: string): never => {
    throw new Error(`rpc input at ${path} ${problem}`);
  };
  switch (typeof value) {
    case "string":
    case "boolean":
      return;
    case "number":
      if (!Number.isFinite(value)) refuse("contains a non-finite number");
      return;
    case "object":
      break;
    default:
      return refuse("is not a JSON value");
  }
  if (value === null) return;
  if (parents.includes(value)) refuse("is cyclic");
  const inside = [...parents, value];
  if (Array.isArray(value)) {
    // Skips holes, which JSON turns into null.
    value.forEach((item, index) =>
      assertPlainJson(item, `${path}[${index}]`, inside),
    );
    return;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    refuse("must be a plain JSON object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    refuse("contains a symbol key");
  }
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) assertPlainJson(field, `${path}.${key}`, inside);
  }
}

const rpcSuccessSchema = z.object({
  ok: z.literal(true),
  result: z.unknown().optional(),
});
const NO_DETAILS = { message: undefined, code: undefined, issues: undefined };
const rpcFailureSchema = z.object({
  error: z.union([
    z.string().transform((message) => ({ message })),
    z.object({
      message: z.string().optional().catch(undefined),
      code: z.string().optional().catch(undefined),
      issues: z.array(z.unknown()).optional().catch(undefined),
    }),
  ]),
});

const readJson = (response: Pick<Response, "json">): Promise<unknown> =>
  response.json().catch(() => null);

export async function callPluginRpc(
  fetchImpl: FetchLike,
  pluginId: string,
  method: string,
  input: unknown = null,
): Promise<unknown> {
  assertPlainJson(input, "$input", []);
  const response = await fetchImpl(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/${encodeURIComponent(method)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  const body = await readJson(response);
  const success = rpcSuccessSchema.safeParse(body);
  if (response.ok && success.success) return success.data.result;
  const { message, code, issues } = {
    ...NO_DETAILS,
    ...rpcFailureSchema.safeParse(body).data?.error,
  };
  throw Object.assign(
    new Error(message ?? `rpc "${method}" failed (HTTP ${response.status})`),
    code !== undefined && { code },
    issues !== undefined && { issues },
  );
}

const settingsSchema = z.object({
  ok: z.literal(true),
  values: z.custom<object>(
    (value) => typeof value === "object" && value !== null,
  ),
});
const settingValueSchema = z.union([z.string(), z.number(), z.boolean()]);

/** Secrets come as markers, not as plain values, so they drop out here. */
async function fetchSettings(
  pluginId: string,
): Promise<Record<string, string | number | boolean> | null> {
  const response = await fetch(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/settings`,
  );
  if (!response.ok) return null;
  const { data } = settingsSchema.safeParse(await readJson(response));
  if (data === undefined) return null;
  return Object.fromEntries(
    Object.entries(data.values).flatMap(([key, value]) => {
      const setting = settingValueSchema.safeParse(value);
      return setting.success ? [[key, setting.data]] : [];
    }),
  );
}

export function useSettings(): PluginSettingsState {
  const pluginId = usePluginId();
  const { data, isLoading } = useQuery({
    queryKey: pluginSdkSettingsQueryKey(pluginId),
    queryFn: () => fetchSettings(pluginId),
    staleTime: 30_000,
  });
  return useMemo(
    () => ({ values: data ?? undefined, isLoading }),
    [data, isLoading],
  );
}

export function useRpc<
  Contract extends PluginRpcContract = PluginRpcContract,
>(): PluginRpcClient<Contract> {
  const pluginId = usePluginId();
  return useMemo(() => {
    const call = (method: string, input?: unknown) =>
      callPluginRpc(fetch, pluginId, method, input);
    // Only the plugin's own contract knows the result types.
    return { call } as PluginRpcClient<Contract>;
  }, [pluginId]);
}

export const useSdk = (): PluginBrowserRoomSdk =>
  getPluginBoundSdk(sdk, usePluginId());

export function useRealtime(
  channel: string,
  handler: (payload: unknown) => void,
): void {
  const pluginId = usePluginId();
  // Plugins pass a new handler on every render: that must not subscribe again.
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  }, [handler]);
  useEffect(
    () =>
      wsManager.onPluginSignal((signal) => {
        if (signal.pluginId === pluginId && signal.channel === channel) {
          latest.current(signal.payload);
        }
      }),
    [pluginId, channel],
  );
}

const getConnectionState = () => wsManager.getConnectionState();

export const useRealtimeConnectionState = (): PluginRealtimeConnectionState =>
  useSyncExternalStore(
    wsManager.onConnectionStateChange,
    getConnectionState,
    getConnectionState,
  );

export function useProviders(): PluginProvidersState {
  const { data, isError } = useSystemProviders();
  return useMemo(() => {
    if (data) return { status: "ready", providers: data };
    return { status: isError ? "error" : "loading", providers: [] };
  }, [data, isError]);
}

export function useRoomContext(): RoomContext {
  const { projectId = null, threadId = null } = useRouteState();
  return useMemo(() => ({ projectId, threadId }), [projectId, threadId]);
}

const findCachedThread = (queryClient: QueryClient, threadId: string) =>
  queryClient.getQueryData<ThreadWithRuntime>(threadQueryKey(threadId)) ??
  getCachedThreadListPlaceholder(queryClient, threadId) ??
  findSidebarNavigationThreadPlaceholder(queryClient, threadId);

/** A new page changes it, a replace doesn't. */
const getPagePosition = (): unknown => window.history.state?.idx;

/** The newest toThread without split, of any plugin, and the page it was asked on. */
let latestRequest: { page: unknown } | undefined;

/** Cloudroom can't show a terminal from here yet. */
const openTerminal = async () => false;

export function useRoomNavigate(): RoomNavigate {
  const pluginId = usePluginId();
  const store = useStore();
  // Not useQueryClient: a plugin can also be drawn without one around it.
  const queryClient = useContext(QueryClientContext);
  const navigate = useNavigate();
  const isCompact = useIsCompactViewport();
  const setComposeProjectId = useSetRootComposeProjectId();
  const panelOpener = usePluginThreadPanelOpenHandler();
  const host = useAppNavigationHost();
  const { pathname } = useLocation();
  // The automations plugin opens the new-thread page as the next step of its edit page.
  const isAutomationEdit =
    pluginId === AUTOMATIONS_PLUGIN_ID &&
    matchPath(AUTOMATION_EDIT_ROUTE_PATH, pathname) !== null;
  // Its provider makes a new controller on every render.
  const quickCreate = useOptionalQuickCreateProject();
  const latestQuickCreate = useRef(quickCreate);
  useLayoutEffect(() => {
    latestQuickCreate.current = quickCreate;
  }, [quickCreate]);

  const toThread = useCallback<RoomNavigate["toThread"]>(
    (threadId, { split = false, replace = false } = {}) => {
      const request = { page: getPagePosition() };
      // Splits open side by side, so they don't replace each other.
      if (!split) latestRequest = request;
      const isStillWanted = () =>
        split ||
        (latestRequest === request && request.page === getPagePosition());
      store.set(getThreadConversationCollapsedAtom(threadId), false);
      const open = ({ projectId }: { projectId: string }) => {
        if (split) {
          openThreadInSplit({
            store,
            navigate: (route, options) =>
              navigate(route, { replace, ...options }),
            projectId,
            threadId,
            isCompact,
          });
          // A split is no other page for an earlier call that still waits.
          if (latestRequest) latestRequest.page = getPagePosition();
        } else {
          const route = getThreadRoutePath({ projectId, threadId });
          void navigate(route, { replace });
        }
      };
      const known = queryClient && findCachedThread(queryClient, threadId);
      if (known) return open(known);
      sdk.threads.get({ threadId }).then(
        (thread) => {
          // A newer one may have come in meanwhile.
          queryClient?.setQueryData<ThreadWithRuntime>(
            threadQueryKey(thread.id),
            (current) => current ?? thread,
          );
          if (isStillWanted()) open(thread);
        },
        () => {
          if (!isStillWanted()) return;
          // The thread page itself says what is wrong.
          void navigate(`/threads/${threadId}`, { replace });
        },
      );
    },
    [store, queryClient, navigate, isCompact],
  );
  const toProject = useCallback<RoomNavigate["toProject"]>(
    (projectId) => void navigate(getProjectComposeRoutePath(projectId)),
    [navigate],
  );
  const toPluginPanel = useCallback<RoomNavigate["toPluginPanel"]>(
    (path, { subPath, replace = false } = {}) => {
      const route = getPluginPanelRoutePath({ pluginId, path, subPath });
      void navigate(route, { replace });
    },
    [pluginId, navigate],
  );
  const toCompose = useCallback<RoomNavigate["toCompose"]>(
    (options = {}) => {
      const { projectId, placement, environmentId, hostId } = options;
      if (projectId !== undefined) setComposeProjectId(projectId);
      const state = {
        focusPrompt: options.focusPrompt ?? false,
        initialPrompt: options.initialPrompt ?? "",
        ...(isAutomationEdit ? { replaceInitialPrompt: true } : {}),
        ...pluginComposeRouteState(pluginId, "toCompose", {
          sectionId: placement?.sectionId,
          pinned: placement?.pinned,
          environmentId,
          hostId,
        }),
      };
      const replace = isAutomationEdit;
      void navigate(getRootComposeRoutePath(), { replace, state });
    },
    [pluginId, navigate, setComposeProjectId, isAutomationEdit],
  );
  const openThreadPanel = useCallback<RoomNavigate["openThreadPanel"]>(
    (options) => panelOpener?.({ ...options, pluginId }) ?? false,
    [pluginId, panelOpener],
  );
  const openAddProject = useCallback(() => {
    const controller = latestQuickCreate.current;
    if (!controller?.isAvailable) return false;
    controller.openCreateDialog();
    return true;
  }, []);
  const { openFileExternally, openFilePreview, openUrl } = useMemo(() => {
    const checked =
      (open: (options: ExperimentalFileOpenOptions) => boolean) =>
      (options: ExperimentalFileOpenOptions) => {
        const intent = normalizeExperimentalFileOpenOptions(options);
        return intent !== null && open(intent);
      };
    return {
      openFileExternally: checked(host.openFileExternally),
      openFilePreview: checked(host.openFilePreview),
      openUrl: (url: string) => host.openUrl({ url }),
    };
  }, [host]);

  return useMemo(
    () => ({
      toThread,
      toProject,
      toPluginPanel,
      toCompose,
      openThreadPanel,
      experimental_openAddProject: openAddProject,
      experimental_openFileExternally: openFileExternally,
      experimental_openFilePreview: openFilePreview,
      experimental_openTerminal: openTerminal,
      openUrl,
      // BB's old name. The SDK types no longer list it.
      ...{
        experimental_openUrl: deprecatedAlias(
          "experimental_openUrl",
          "openUrl",
          openUrl,
        ),
      },
    }),
    [
      toThread,
      toProject,
      toPluginPanel,
      toCompose,
      openThreadPanel,
      openAddProject,
      openFileExternally,
      openFilePreview,
      openUrl,
    ],
  );
}

// Defined under names the lint and the compiler know as hooks.
export {
  useAppPanel as experimental_useAppPanel,
  useFixedTabTarget as experimental_useFixedTabTarget,
};

function useAppPanel(): ExperimentalAppPanel {
  const pluginId = usePluginId();
  const { openFixedTab } = useAppNavigationHost();
  return useMemo(
    () => ({
      openFixedTab({ surface, tab, target }) {
        const ownerId = getPluginFixedTabOwnerId(pluginId, tab.panelId);
        const intent = { surface, tab: { ownerId, tabId: tab.id } };
        if (target === undefined) return openFixedTab(intent);
        const json = jsonValueSchema.safeParse(target);
        return json.success && openFixedTab({ ...intent, target: json.data });
      },
    }),
    [pluginId, openFixedTab],
  );
}

/** Undefined when the plugin's own check says no or crashes. */
function getValidTarget<Target extends JsonValue>(
  {
    experimental_target: contract,
  }: ExperimentalPluginFixedTabReference<Target>,
  target: JsonValue | undefined,
): Target | undefined {
  try {
    if (target !== undefined && contract?.validate(target)) return target;
  } catch {
    // The same as no.
  }
  return undefined;
}

function useFixedTabTarget<Target extends JsonValue>(
  tab: ExperimentalPluginFixedTabReference<Target>,
): ExperimentalFixedTabTargetState<Target> | null {
  const ownerId = getPluginFixedTabOwnerId(usePluginId(), tab.panelId);
  const { clear, sequence, target } =
    useAppFixedTabTarget(ownerId, tab.id) ?? {};
  const valid = getValidTarget(tab, target);
  return useMemo(
    () =>
      clear === undefined || sequence === undefined || valid === undefined
        ? null
        : { clear, sequence, target: valid },
    [clear, sequence, valid],
  );
}
