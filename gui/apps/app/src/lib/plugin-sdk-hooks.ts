import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useStore } from "jotai";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { matchPath, useLocation, useNavigate } from "react-router";
import type {
  PromptMentionResource,
  PromptTextMention,
} from "@cloudroom/domain";
import type { ThreadResponse } from "@cloudroom/server-contract";
import type {
  RoomContext,
  RoomNavigate,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerMention,
  ComposerView,
  PluginComposerApi,
  PluginComposerMention,
  PluginRealtimeConnectionState,
  PluginRpcContract,
  PluginRpcClient,
  PluginBrowserRoomSdk,
  PluginProvidersState,
  PluginSettingsState,
  ExperimentalAppPanel,
  ExperimentalComposerSubmitOptions,
  ExperimentalFixedTabTargetState,
  ExperimentalPluginFixedTabReference,
  JsonValue,
} from "@cloudroom/plugin-sdk";
import { jsonValueSchema } from "@cloudroom/domain";
import { createComposerDraftActions } from "@cloudroom/plugin-sdk/internal/composer-handle";
import {
  PluginSlotOwnershipContext,
  usePluginId,
} from "@/components/plugin/plugin-context";
import { usePluginThreadPanelOpenHandler } from "@/components/plugin/plugin-thread-panel-navigation";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import {
  PluginComposerViewContext,
  usePluginComposerHost,
  usePluginComposerHostDraft,
  type ListedPluginComposer,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { sdk } from "@/lib/sdk";
import { getPluginBoundSdk } from "@/lib/plugin-bound-sdk";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { requestComposerFocus } from "@/lib/composer-focus-requests";
import { setComposerTextEffect } from "@/lib/composer-text-effects";
import { createKeyedListeners } from "@/lib/keyed-listeners";
import {
  usePromptDraftStorage,
  type PromptDraftScope,
} from "@/hooks/usePromptDraftStorage";
import {
  appendQuoteAndAttachmentsToDraft,
  isPromptDraftEmpty,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  AUTOMATIONS_PLUGIN_ID,
  getPluginPanelRoutePath,
  getProjectComposeRoutePath,
  getRootComposeRoutePath,
  getThreadRoutePath,
  AUTOMATION_EDIT_ROUTE_PATH,
} from "@/lib/route-paths";
import {
  pluginComposeRouteState,
  useSetRootComposeProjectId,
} from "@/lib/root-compose-selection";
import { useRouteState } from "@/hooks/useRouteState";
import { useServerConnectionState } from "@/hooks/useServerConnectionState";
import { wsManager } from "@/lib/ws";
import {
  pluginSdkSettingsQueryKey,
  threadQueryKey,
} from "@/hooks/queries/query-keys";
import {
  findSidebarNavigationThreadPlaceholder,
  getCachedThreadListPlaceholder,
} from "@/hooks/cache-owners/query-cache";
import { useAppNavigationHost } from "@/lib/app-navigation-host";
import { openThreadInSplit } from "@/lib/split-layout/openThreadInSplit";
import { useOptionalQuickCreateProject } from "@/hooks/useQuickCreateProject";
import { normalizeExperimentalFileOpenOptions } from "@/lib/live-file-navigation";
import { deprecatedAlias } from "@/lib/plugin-sdk-deprecated-aliases";
import {
  getPluginFixedTabOwnerId,
  useAppFixedTabTarget,
} from "@/lib/app-fixed-tab-navigation";

type FetchLike = (
  input: string,
  init?: RequestInit,
) => Promise<Pick<Response, "ok" | "status" | "json">>;

const legacySetThreadRowStatus = (_status: unknown): void => {};
export function isAutomationEditRoutePath(pathname: string): boolean {
  return (
    matchPath({ path: AUTOMATION_EDIT_ROUTE_PATH, end: true }, pathname) !==
    null
  );
}

function serializePluginRpcInput(value: unknown): string {
  const ancestors = new Set<object>();
  function assertJson(current: unknown, path: string): void {
    if (
      current === null ||
      typeof current === "string" ||
      typeof current === "boolean"
    ) {
      return;
    }
    if (typeof current === "number") {
      if (!Number.isFinite(current)) {
        throw new Error(`rpc input at ${path} contains a non-finite number`);
      }
      return;
    }
    if (typeof current !== "object") {
      throw new Error(`rpc input at ${path} is not a JSON value`);
    }
    if (ancestors.has(current)) {
      throw new Error(`rpc input at ${path} is cyclic`);
    }
    ancestors.add(current);
    try {
      if (Array.isArray(current)) {
        current.forEach((item, index) => assertJson(item, `${path}[${index}]`));
        return;
      }
      const prototype = Object.getPrototypeOf(current) as object | null;
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error(`rpc input at ${path} must be a plain JSON object`);
      }
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key === "symbol") {
          throw new Error(`rpc input at ${path} contains a symbol key`);
        }
      }
      for (const [key, child] of Object.entries(current)) {
        // An optional field set to undefined is omitted, like JSON.stringify does.
        if (child !== undefined) assertJson(child, `${path}.${key}`);
      }
    } finally {
      ancestors.delete(current);
    }
  }
  assertJson(value, "$input");
  return JSON.stringify(value);
}

export async function callPluginRpc(
  fetchImpl: FetchLike,
  pluginId: string,
  method: string,
  input?: unknown,
): Promise<unknown> {
  const serializedInput = serializePluginRpcInput(input ?? null);
  const response = await fetchImpl(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/rpc/${encodeURIComponent(method)}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: serializedInput,
    },
  );
  const body = (await response.json().catch(() => null)) as {
    ok?: unknown;
    result?: unknown;
    error?: unknown;
  } | null;
  if (!response.ok || body?.ok !== true) {
    const structured =
      typeof body?.error === "object" && body.error !== null
        ? body.error
        : null;
    const message =
      structured !== null &&
      typeof Reflect.get(structured, "message") === "string"
        ? String(Reflect.get(structured, "message"))
        : typeof body?.error === "string"
          ? body.error
          : `rpc "${method}" failed (HTTP ${response.status})`;
    const error = new Error(message);
    if (structured !== null) {
      const code = Reflect.get(structured, "code");
      const issues = Reflect.get(structured, "issues");
      if (typeof code === "string") Reflect.set(error, "code", code);
      if (Array.isArray(issues)) Reflect.set(error, "issues", issues);
    }
    throw error;
  }
  return body.result;
}

export async function fetchPluginSdkSettings(
  fetchImpl: FetchLike,
  pluginId: string,
): Promise<Record<string, string | number | boolean> | null> {
  const response = await fetchImpl(
    `/api/v1/plugins/${encodeURIComponent(pluginId)}/settings`,
  );
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as {
    ok?: unknown;
    values?: unknown;
  } | null;
  if (
    body?.ok !== true ||
    typeof body.values !== "object" ||
    body.values === null
  ) {
    return null;
  }
  const values: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(body.values)) {
    if (
      typeof value === "string" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      typeof value === "boolean"
    ) {
      values[key] = value;
    }
  }
  return values;
}

export function useRpc<
  Contract extends PluginRpcContract = PluginRpcContract,
>(): PluginRpcClient<Contract> {
  const pluginId = usePluginId();
  const client = useMemo(
    () => ({
      call: (method: string, input?: unknown) =>
        callPluginRpc(fetch, pluginId, method, input),
    }),
    [pluginId],
  );
  return client as PluginRpcClient<Contract>;
}

export function useRealtime(
  channel: string,
  handler: (payload: unknown) => void,
): void {
  const pluginId = usePluginId();
  const handlerRef = useRef(handler);
  useEffect(() => {
    handlerRef.current = handler;
  });
  useEffect(
    () =>
      wsManager.onPluginSignal((signal) => {
        if (signal.pluginId !== pluginId || signal.channel !== channel) return;
        handlerRef.current(signal.payload);
      }),
    [pluginId, channel],
  );
}

export function useRealtimeConnectionState(): PluginRealtimeConnectionState {
  return useServerConnectionState();
}

export function useSettings(): PluginSettingsState {
  const pluginId = usePluginId();
  const query = useQuery({
    queryKey: pluginSdkSettingsQueryKey(pluginId),
    queryFn: () => fetchPluginSdkSettings(fetch, pluginId),
    staleTime: 30_000,
  });
  return {
    values: query.data ?? undefined,
    isLoading: query.isLoading,
  };
}

const EMPTY_PROVIDERS: readonly never[] = [];

export function useSdk(): PluginBrowserRoomSdk {
  const pluginId = usePluginId();
  return getPluginBoundSdk(sdk, pluginId);
}

export function useProviders(): PluginProvidersState {
  const query = useSystemProviders();
  const providers = query.data;
  return useMemo<PluginProvidersState>(
    () =>
      providers === undefined
        ? {
            status: query.isError ? "error" : "loading",
            providers: EMPTY_PROVIDERS,
          }
        : { status: "ready", providers },
    [providers, query.isError],
  );
}

export function useRoomContext(): RoomContext {
  const { projectId, threadId } = useRouteState();
  return useMemo(
    () => ({ projectId: projectId ?? null, threadId: threadId ?? null }),
    [projectId, threadId],
  );
}

interface RoomNavigateWithDeprecatedAliases extends RoomNavigate {
  experimental_openUrl: RoomNavigate["openUrl"];
}

export function useRoomNavigate(): RoomNavigate {
  const pluginId = usePluginId();
  const location = useLocation();
  const openThreadPanelHandler = usePluginThreadPanelOpenHandler();
  const navigate = useNavigate();
  const queryClient = useContext(QueryClientContext);
  const appNavigation = useAppNavigationHost();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  const store = useStore();
  const isCompact = useIsCompactViewport();
  // A ref: the controller is a new object on every provider render, and navigate must keep its identity.
  const quickCreateProject = useOptionalQuickCreateProject();
  const quickCreateProjectRef = useRef(quickCreateProject);
  useEffect(() => {
    quickCreateProjectRef.current = quickCreateProject;
  });
  const toThread = useCallback(
    (threadId: string, options?: { split?: boolean; replace?: boolean }) => {
      const collapsedAtom = getThreadConversationCollapsedAtom(threadId);
      if (store.get(collapsedAtom)) {
        store.set(collapsedAtom, false);
      }
      const navOptions = options?.replace ? { replace: true } : undefined;
      const open = (projectId: string) => {
        if (!options?.split) {
          return navigate(
            getThreadRoutePath({ projectId, threadId }),
            navOptions,
          );
        }
        openThreadInSplit({
          store,
          navigate: (route, splitOptions) =>
            void navigate(route, navOptions ?? splitOptions),
          projectId,
          threadId,
          isCompact,
        });
      };
      const cached =
        queryClient?.getQueryData<ThreadResponse>(threadQueryKey(threadId)) ??
        (queryClient
          ? (getCachedThreadListPlaceholder(queryClient, threadId) ??
            findSidebarNavigationThreadPlaceholder(queryClient, threadId))
          : undefined);
      if (cached) {
        void open(cached.projectId);
        return;
      }
      void sdk.threads
        .get({ threadId })
        .then((thread) => {
          queryClient?.setQueryData<ThreadResponse>(
            threadQueryKey(thread.id),
            (previous) => previous ?? thread,
          );
          return open(thread.projectId);
        })
        .catch(() => navigate(`/threads/${threadId}`, navOptions));
    },
    [isCompact, navigate, queryClient, store],
  );
  const toProject = useCallback(
    (projectId: string) => {
      void navigate(getProjectComposeRoutePath(projectId));
    },
    [navigate],
  );
  const toPluginPanel = useCallback(
    (path: string, options?: { subPath?: string; replace?: boolean }) => {
      const route = getPluginPanelRoutePath({
        pluginId,
        path,
        ...(options?.subPath !== undefined ? { subPath: options.subPath } : {}),
      });
      void navigate(route, options?.replace ? { replace: true } : undefined);
    },
    [navigate, pluginId],
  );
  const toCompose = useCallback<RoomNavigate["toCompose"]>(
    (options) => {
      const replacesAutomationEditRoute =
        pluginId === AUTOMATIONS_PLUGIN_ID &&
        isAutomationEditRoutePath(location.pathname);
      if (options?.projectId !== undefined) {
        setRootComposeProjectId(options.projectId);
      }
      void navigate(getRootComposeRoutePath(), {
        ...(replacesAutomationEditRoute ? { replace: true } : {}),
        state: {
          focusPrompt: options?.focusPrompt ?? false,
          initialPrompt: options?.initialPrompt ?? "",
          ...pluginComposeRouteState(pluginId, "toCompose", {
            sectionId: options?.placement?.sectionId,
            pinned: options?.placement?.pinned,
            environmentId: options?.environmentId,
            hostId: options?.hostId,
          }),
          ...(replacesAutomationEditRoute
            ? { replaceInitialPrompt: true }
            : {}),
        },
      });
    },
    [location.pathname, navigate, pluginId, setRootComposeProjectId],
  );
  const openThreadPanel = useCallback<RoomNavigate["openThreadPanel"]>(
    (options) => openThreadPanelHandler?.({ ...options, pluginId }) ?? false,
    [openThreadPanelHandler, pluginId],
  );
  const openUrl = useCallback<RoomNavigate["openUrl"]>(
    (url) => appNavigation.openUrl({ url }),
    [appNavigation],
  );
  const experimental_openAddProject = useCallback(() => {
    const controller = quickCreateProjectRef.current;
    if (!controller?.isAvailable) return false;
    controller.openCreateDialog();
    return true;
  }, []);
  const experimental_openFilePreview = useCallback<
    RoomNavigate["experimental_openFilePreview"]
  >(
    (options) => {
      const normalized = normalizeExperimentalFileOpenOptions(options);
      return normalized !== null && appNavigation.openFilePreview(normalized);
    },
    [appNavigation],
  );
  const experimental_openFileExternally = useCallback<
    RoomNavigate["experimental_openFileExternally"]
  >(
    (options) => {
      const normalized = normalizeExperimentalFileOpenOptions(options);
      return (
        normalized !== null && appNavigation.openFileExternally(normalized)
      );
    },
    [appNavigation],
  );
  return useMemo<RoomNavigateWithDeprecatedAliases>(
    () => ({
      toThread,
      toProject,
      toPluginPanel,
      toCompose,
      openThreadPanel,
      experimental_openAddProject,
      experimental_openFileExternally,
      experimental_openFilePreview,
      experimental_openTerminal: async () => false,
      openUrl,
      experimental_openUrl: deprecatedAlias(
        "experimental_openUrl",
        "openUrl",
        openUrl,
      ),
    }),
    [
      toThread,
      toProject,
      toPluginPanel,
      toCompose,
      openThreadPanel,
      experimental_openAddProject,
      experimental_openFileExternally,
      experimental_openFilePreview,
      openUrl,
    ],
  );
}

function useExperimentalAppPanel(): ExperimentalAppPanel {
  const pluginId = usePluginId();
  const appNavigation = useAppNavigationHost();
  const openFixedTab = useCallback<ExperimentalAppPanel["openFixedTab"]>(
    (options) => {
      const targetResult =
        options.target === undefined
          ? null
          : jsonValueSchema.safeParse(options.target);
      if (targetResult !== null && !targetResult.success) return false;
      return appNavigation.openFixedTab({
        surface: options.surface,
        tab: {
          ownerId: getPluginFixedTabOwnerId(pluginId, options.tab.panelId),
          tabId: options.tab.id,
        },
        ...(targetResult?.success === true
          ? { target: targetResult.data }
          : {}),
      });
    },
    [appNavigation, pluginId],
  );
  return useMemo(() => ({ openFixedTab }), [openFixedTab]);
}

function useExperimentalFixedTabTarget<Target extends JsonValue>(
  tab: ExperimentalPluginFixedTabReference<Target>,
): ExperimentalFixedTabTargetState<Target> | null {
  const pluginId = usePluginId();
  const state = useAppFixedTabTarget(
    getPluginFixedTabOwnerId(pluginId, tab.panelId),
    tab.id,
  );
  if (state === null || tab.experimental_target === undefined) return null;
  try {
    if (!tab.experimental_target.validate(state.target)) return null;
  } catch {
    return null;
  }
  return {
    clear: state.clear,
    sequence: state.sequence,
    target: state.target,
  };
}

export {
  useExperimentalAppPanel as experimental_useAppPanel,
  useExperimentalFixedTabTarget as experimental_useFixedTabTarget,
};

export function reconcileComposerMentions(
  currentText: string,
  nextText: string,
  mentions: readonly PromptTextMention[],
): PromptTextMention[] {
  if (currentText === nextText) return [...mentions];

  let unchangedPrefixLength = 0;
  const maximumPrefixLength = Math.min(currentText.length, nextText.length);
  while (
    unchangedPrefixLength < maximumPrefixLength &&
    currentText[unchangedPrefixLength] === nextText[unchangedPrefixLength]
  ) {
    unchangedPrefixLength += 1;
  }

  let unchangedSuffixLength = 0;
  while (
    unchangedSuffixLength < currentText.length - unchangedPrefixLength &&
    unchangedSuffixLength < nextText.length - unchangedPrefixLength &&
    currentText[currentText.length - unchangedSuffixLength - 1] ===
      nextText[nextText.length - unchangedSuffixLength - 1]
  ) {
    unchangedSuffixLength += 1;
  }

  const replacedCurrentEnd = currentText.length - unchangedSuffixLength;
  const replacementDelta = nextText.length - currentText.length;
  return mentions.flatMap((mention) => {
    if (mention.end <= unchangedPrefixLength) return [mention];
    if (mention.start >= replacedCurrentEnd) {
      return [
        {
          ...mention,
          start: mention.start + replacementDelta,
          end: mention.end + replacementDelta,
        },
      ];
    }
    return [];
  });
}

function createComposerScopeOwnership(scopeKey: string) {
  let active = true;
  return {
    scopeKey,
    activate() {
      active = true;
    },
    invalidate() {
      active = false;
    },
    isActive() {
      return active;
    },
  };
}

let composerVisualOwnerSequence = 0;

type ComposerInputLockListener = () => void;
type ComposerInputLockOwner = string | symbol;

const inputLocksByStorageKey = new Map<
  string,
  Map<ComposerInputLockOwner, string>
>();
const inputLockListeners = createKeyedListeners<string>();

export function getComposerInputLock(storageKey: string | null): boolean {
  if (storageKey === null) return false;
  return (inputLocksByStorageKey.get(storageKey)?.size ?? 0) > 0;
}

function setComposerInputLock(
  storageKey: string | null,
  pluginId: string,
  locked: boolean,
  owner: ComposerInputLockOwner,
): void {
  if (storageKey === null) return;
  const wasLocked = getComposerInputLock(storageKey);
  let owners = inputLocksByStorageKey.get(storageKey);
  if (locked) {
    if (!owners) {
      owners = new Map();
      inputLocksByStorageKey.set(storageKey, owners);
    }
    owners.set(owner, pluginId);
  } else {
    owners?.delete(owner);
    if (owners?.size === 0) inputLocksByStorageKey.delete(storageKey);
  }
  if (getComposerInputLock(storageKey) !== wasLocked) {
    inputLockListeners.notify(storageKey);
  }
}

function subscribeComposerInputLock(
  storageKey: string | null,
  listener: ComposerInputLockListener,
): () => void {
  if (storageKey === null) return () => {};
  return inputLockListeners.subscribe(storageKey, listener);
}

export function useComposerInputLock(storageKey: string | null): boolean {
  const subscribe = useCallback(
    (listener: ComposerInputLockListener) =>
      subscribeComposerInputLock(storageKey, listener),
    [storageKey],
  );
  const getSnapshot = useCallback(
    () => getComposerInputLock(storageKey),
    [storageKey],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useComposerView(): ComposerView {
  const providedView = useContext(PluginComposerViewContext);
  const composerHost = usePluginComposerHost();
  const { projectId, threadId } = useRouteState();
  const routeScope: PromptDraftScope = useMemo(
    () =>
      threadId !== undefined && projectId !== undefined
        ? { kind: "thread", projectId, threadId }
        : { kind: "new-thread" },
    [projectId, threadId],
  );
  const routeDraft = usePromptDraftStorage(routeScope);
  const hostDraft = usePluginComposerHostDraft(composerHost);
  const draft = hostDraft ?? routeDraft;
  const fallback = useMemo<ComposerView>(
    () => ({
      scope:
        composerHost?.scope ??
        (threadId !== undefined
          ? { kind: "thread", threadId }
          : { kind: "new-thread", projectId: projectId ?? null }),
      layout: "expanded",
      draft: {
        text: draft.text,
        isEmpty: isPromptDraftEmpty(draft),
        attachmentCount: draft.attachments.length,
      },
      run: { isRunning: false, isSubmitting: false },
    }),
    [composerHost?.scope, draft, projectId, threadId],
  );
  return providedView ?? fallback;
}

export function useComposer(): PluginComposerApi {
  const pluginId = usePluginId();
  const slotOwnershipRegistry = useContext(PluginSlotOwnershipContext);
  const composerHost = usePluginComposerHost();
  const composerHostDraft = usePluginComposerHostDraft(composerHost);
  const { projectId, threadId } = useRouteState();
  const routeScope: PromptDraftScope = useMemo(
    () =>
      threadId !== undefined && projectId !== undefined
        ? { kind: "thread", projectId, threadId }
        : { kind: "new-thread" },
    [projectId, threadId],
  );
  const routeDraft = usePromptDraftStorage(routeScope);
  const getCurrent = composerHost?.getCurrent ?? routeDraft.getCurrent;
  const setDraft = composerHost?.setDraft ?? routeDraft.setDraft;
  const textEffectKey = composerHost?.textEffectKey ?? routeDraft.storageKey;
  const hostFocus = composerHost?.focus;
  const focusActiveComposer = useCallback(() => {
    if (hostFocus) {
      hostFocus();
      return;
    }
    requestComposerFocus(routeDraft.storageKey);
  }, [hostFocus, routeDraft.storageKey]);

  const { setText, updateText, clear, replace, addQuote, insertMention } =
    useMemo(
      () =>
        createComposerDraftWrites(pluginId, () => ({
          getCurrent,
          setDraft,
          focus: focusActiveComposer,
        })),
      [focusActiveComposer, getCurrent, pluginId, setDraft],
    );

  const composerScope = composerHost?.scope;
  const composerOwnershipScopeKey =
    composerScope?.kind === "queued-message"
      ? `queued-message:${composerScope.threadId}:${composerScope.queuedMessageId}`
      : composerScope?.kind === "side-chat"
        ? `side-chat:${composerScope.projectId}:${composerScope.parentThreadId}:${composerScope.tabId}:${composerScope.childThreadId ?? ""}`
        : composerScope?.kind === "thread"
          ? `thread:${composerScope.threadId}`
          : composerScope?.kind === "new-thread"
            ? `new-thread:${composerScope.projectId ?? "null"}`
            : threadId !== undefined
              ? `thread:${threadId}`
              : `new-thread:${projectId ?? "null"}`;
  const scopeOwnershipKey = [
    pluginId,
    composerOwnershipScopeKey,
    textEffectKey ?? "null",
  ].join("\u0000");
  const scopeOwnership = useMemo(
    () => createComposerScopeOwnership(scopeOwnershipKey),
    [scopeOwnershipKey],
  );
  const { visualStateOwner, visualStateOwnerOrder } = useMemo(
    () => ({
      visualStateOwner: Symbol(`${pluginId}:${scopeOwnershipKey}`),
      visualStateOwnerOrder: composerVisualOwnerSequence++,
    }),
    [pluginId, scopeOwnershipKey],
  );
  const releaseVisualState = useCallback(() => {
    scopeOwnership.invalidate();
    setComposerTextEffect(textEffectKey, pluginId, null, visualStateOwner);
    setComposerInputLock(textEffectKey, pluginId, false, visualStateOwner);
  }, [pluginId, scopeOwnership, textEffectKey, visualStateOwner]);
  const registerVisualStateOwner = useCallback(() => {
    slotOwnershipRegistry?.register(visualStateOwner, releaseVisualState);
  }, [releaseVisualState, slotOwnershipRegistry, visualStateOwner]);
  const setTextEffect = useCallback(
    (effect: Parameters<PluginComposerApi["setTextEffect"]>[0]) => {
      if (!scopeOwnership.isActive()) return;
      if (effect !== null) registerVisualStateOwner();
      setComposerTextEffect(
        textEffectKey,
        pluginId,
        effect,
        visualStateOwner,
        visualStateOwnerOrder,
      );
    },
    [
      pluginId,
      registerVisualStateOwner,
      scopeOwnership,
      textEffectKey,
      visualStateOwner,
      visualStateOwnerOrder,
    ],
  );
  const setInputLock = useCallback(
    (locked: boolean) => {
      if (!scopeOwnership.isActive()) return;
      if (locked) registerVisualStateOwner();
      setComposerInputLock(textEffectKey, pluginId, locked, visualStateOwner);
    },
    [
      pluginId,
      registerVisualStateOwner,
      scopeOwnership,
      textEffectKey,
      visualStateOwner,
    ],
  );
  useEffect(() => {
    scopeOwnership.activate();
    return () => {
      releaseVisualState();
      slotOwnershipRegistry?.unregister(visualStateOwner);
    };
  }, [
    releaseVisualState,
    scopeOwnership,
    slotOwnershipRegistry,
    visualStateOwner,
  ]);

  const focus = focusActiveComposer;
  const composerText = composerHostDraft?.text ?? routeDraft.text;

  const hostSubmit = composerHost?.submit;
  const experimental_submit = useCallback(
    (options: ExperimentalComposerSubmitOptions) =>
      submitComposer(pluginId, scopeOwnership.isActive(), hostSubmit, options),
    [hostSubmit, pluginId, scopeOwnership],
  );

  const view = useComposerView();
  return useMemo(
    (): CloudroomComposerApi => ({
      scope:
        composerScope ??
        (threadId !== undefined
          ? { kind: "thread", threadId }
          : { kind: "new-thread", projectId: projectId ?? null }),
      get text() {
        return getCurrent().text;
      },
      setText,
      updateText,
      clear,
      replace,
      setTextEffect,
      setInputLock,
      setThreadRowStatus: legacySetThreadRowStatus,
      addQuote,
      insertMention,
      focus,
      experimental_submit,
      key: textEffectKey ?? "",
      layout: view.layout === "compact" ? "compact" : "expanded",
      isRunning: view.run.isRunning,
      isSubmitting: view.run.isSubmitting,
      isSubmittingBlocked: false,
      submittingBlockedReason: null,
      isEmpty: view.draft.isEmpty,
      attachmentCount: view.draft.attachmentCount,
      get draft() {
        return composerDraftSnapshot(getCurrent());
      },
      selection: null,
      submit: experimental_submit,
      experimental_openPopup: () => false,
      experimental_closePopup: () => false,
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- composerText makes plugins see each draft change
    [
      addQuote,
      clear,
      composerScope,
      composerText,
      experimental_submit,
      focus,
      getCurrent,
      insertMention,
      projectId,
      replace,
      setText,
      setTextEffect,
      setInputLock,
      textEffectKey,
      threadId,
      updateText,
      view,
    ],
  ) as PluginComposerApi;
}

type ComposerDraftTarget = Pick<
  PluginComposerHost,
  "getCurrent" | "setDraft" | "focus"
>;

/** The draft writes `useComposer()` and `useComposers()` handles share. */
function createComposerDraftWrites(
  pluginId: string,
  target: () => ComposerDraftTarget,
) {
  const replaceText = (nextText: string) => {
    const { getCurrent, setDraft } = target();
    const current = getCurrent();
    if (nextText === current.text) return;
    setDraft({
      ...current,
      text: nextText,
      mentions: reconcileComposerMentions(
        current.text,
        nextText,
        current.mentions,
      ),
    });
  };
  const { replace } = createComposerDraftActions(() => {
    const { getCurrent, setDraft, focus } = target();
    return {
      getDraft: () => composerDraftSnapshot(getCurrent()),
      setDraft: (next) => setDraft(replacedPromptDraft(getCurrent(), next)),
      isAvailable: () => true,
      focus,
    };
  });
  return {
    setText: replaceText,
    updateText: (updater: (current: string) => string) =>
      replaceText(updater(target().getCurrent().text)),
    clear: () => replaceText(""),
    replace,
    addQuote: (text: string) => {
      const { getCurrent, setDraft, focus } = target();
      const current = getCurrent();
      const next = appendQuoteAndAttachmentsToDraft(current, text, []);
      if (next !== current) setDraft(next);
      focus();
    },
    insertMention: (mention: PluginComposerMention) => {
      const provider = mention.provider.trim();
      const label = mention.label.trim() || mention.id;
      if (provider.length === 0 || provider.includes(":")) {
        console.warn(
          `[plugin:${pluginId}] useComposer().insertMention: invalid provider id "${mention.provider}"`,
        );
        return;
      }
      const { getCurrent, setDraft, focus } = target();
      const current = getCurrent();
      const separator =
        current.text.length === 0 || /\s$/u.test(current.text) ? "" : " ";
      const start = current.text.length + separator.length;
      setDraft({
        ...current,
        text: `${current.text}${separator}${label} `,
        mentions: [
          ...current.mentions,
          {
            start,
            end: start + label.length,
            resource: {
              kind: "plugin",
              pluginId,
              icon: null,
              itemId: `${provider}:${mention.id}`,
              label,
            },
          },
        ],
      });
      focus();
    },
  };
}

async function submitComposer(
  pluginId: string,
  isActive: boolean,
  hostSubmit: PluginComposerHost["submit"],
  options: ExperimentalComposerSubmitOptions,
): Promise<void> {
  if (!isActive) throw new Error("This composer is no longer active.");
  if (hostSubmit === undefined) {
    throw new Error("This composer cannot submit programmatically.");
  }
  if (
    options.sendAt !== undefined &&
    (!Number.isFinite(options.sendAt) || options.sendAt <= Date.now())
  ) {
    throw new Error("Pick a time in the future.");
  }
  await hostSubmit(
    options,
    options.experimental_data === undefined
      ? undefined
      : { pluginId, data: options.experimental_data },
  );
}

const listedComposerHandles = new WeakMap<
  ListedPluginComposer,
  Map<string, PluginComposerApi>
>();

/**
 * One `useComposers()` handle: stable per listed composer and plugin, reading
 * the composer's live host and view. Text writes land in the draft like
 * `useComposer()`; submit needs the composer still on screen.
 */
export function listedComposerHandle(
  entry: ListedPluginComposer,
  pluginId: string,
): PluginComposerApi {
  let handles = listedComposerHandles.get(entry);
  if (handles === undefined) {
    handles = new Map();
    listedComposerHandles.set(entry, handles);
  }
  const existing = handles.get(pluginId);
  if (existing !== undefined) return existing;
  const current = () => entry.host.getCurrent();
  const submit = (options: ExperimentalComposerSubmitOptions) =>
    submitComposer(pluginId, entry.mounted, entry.host.submit, options);
  const handle: CloudroomComposerApi = {
    get scope() {
      return entry.host.scope;
    },
    get key() {
      return entry.host.textEffectKey;
    },
    get text() {
      return current().text;
    },
    get draft() {
      return composerDraftSnapshot(current());
    },
    get layout() {
      return entry.view.layout === "compact" ? "compact" : "expanded";
    },
    get isRunning() {
      return entry.view.run.isRunning;
    },
    get isSubmitting() {
      return entry.view.run.isSubmitting;
    },
    get isEmpty() {
      return isPromptDraftEmpty(current());
    },
    get attachmentCount() {
      return current().attachments.length;
    },
    isSubmittingBlocked: false,
    submittingBlockedReason: null,
    selection: null,
    ...createComposerDraftWrites(pluginId, () => entry.host),
    focus: () => entry.host.focus(),
    setTextEffect: () => {},
    setInputLock: () => {},
    setThreadRowStatus: legacySetThreadRowStatus,
    submit,
    experimental_submit: submit,
    experimental_openPopup: () => false,
    experimental_closePopup: () => false,
  };
  handles.set(pluginId, handle as PluginComposerApi);
  return handle as PluginComposerApi;
}

/**
 * Applies a validated `replace()` result. Mentions and attachments the draft
 * already has keep their full host records; new attachments are refused
 * because `replace` does not upload or copy files.
 */
function replacedPromptDraft(
  current: PromptDraftState,
  next: ComposerDraftReplacement,
): PromptDraftState {
  const resources = new Map(
    current.mentions.map((mention) => [
      composerMentionIdentity(composerMention(mention)),
      mention.resource,
    ]),
  );
  return {
    ...current,
    text: next.text,
    mentions: next.mentions.map((mention) => ({
      start: mention.from,
      end: mention.to,
      resource:
        resources.get(composerMentionIdentity(mention)) ??
        promptMentionResource(mention),
    })),
    attachments:
      next.attachments === undefined
        ? current.attachments
        : next.attachments.map((attachment) => {
            const kept = current.attachments.find(
              (item) => item.path === attachment.path,
            );
            if (
              kept === undefined ||
              attachment.hostId !== undefined ||
              attachment.sourceProjectId !== undefined
            ) {
              throw new Error(
                "Cloudroom can only keep or remove attachments already in this draft.",
              );
            }
            return kept;
          }),
  };
}

function composerMentionIdentity(mention: ComposerMention): string {
  return JSON.stringify(
    Object.entries(mention)
      .filter(
        ([key, value]) => key !== "from" && key !== "to" && value !== undefined,
      )
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

function promptMentionResource(
  mention: ComposerMention,
): PromptMentionResource {
  const { label } = mention;
  switch (mention.kind) {
    case "thread":
      return {
        kind: "thread",
        threadId: mention.threadId,
        ...(mention.projectId === undefined
          ? {}
          : { projectId: mention.projectId }),
        label,
      };
    case "project":
      return { kind: "project", projectId: mention.projectId, label };
    case "section":
      return { kind: "section", sectionId: mention.sectionId, label };
    case "path":
      return {
        kind: "path",
        source: mention.source,
        entryKind: mention.entryKind,
        path: mention.path,
        label,
      };
    case "command":
      if (mention.trigger !== "/") break;
      return {
        kind: "command",
        trigger: mention.trigger,
        name: mention.name,
        source: mention.source,
        origin: mention.origin,
        label,
        argumentHint: mention.argumentHint,
      };
    case "plugin":
      return {
        kind: "plugin",
        pluginId: mention.pluginId,
        icon: mention.icon ?? null,
        itemId: `${mention.provider}:${mention.id}`,
        label,
      };
  }
  throw new Error(
    "Attachment mentions and $ commands are not supported in Cloudroom yet.",
  );
}

type LegacyComposerDraftSnapshot = ComposerDraftSnapshot & {
  isEmpty: boolean;
  attachmentCount: number;
};

const composerDraftSnapshots = new WeakMap<
  PromptDraftState,
  LegacyComposerDraftSnapshot
>();

function composerDraftSnapshot(
  draft: PromptDraftState,
): LegacyComposerDraftSnapshot {
  let snapshot = composerDraftSnapshots.get(draft);
  if (snapshot === undefined) {
    snapshot = {
      text: draft.text,
      isEmpty: isPromptDraftEmpty(draft),
      attachmentCount: draft.attachments.length,
      mentions: draft.mentions.map(composerMention),
      attachments: draft.attachments.map((attachment) => ({
        type: attachment.type,
        path: attachment.path,
        name: attachment.name,
        ...(attachment.mimeType === undefined
          ? {}
          : { mimeType: attachment.mimeType }),
        ...(attachment.sizeBytes > 0 ? { sizeBytes: attachment.sizeBytes } : {}),
      })),
    };
    composerDraftSnapshots.set(draft, snapshot);
  }
  return snapshot;
}

function composerMention({
  start,
  end,
  resource,
}: PromptTextMention): ComposerMention {
  const range = { from: start, to: end, label: resource.label };
  switch (resource.kind) {
    case "thread":
      return {
        ...range,
        kind: "thread",
        threadId: resource.threadId,
        ...(resource.projectId === undefined
          ? {}
          : { projectId: resource.projectId }),
      };
    case "project":
      return { ...range, kind: "project", projectId: resource.projectId };
    case "section":
      return { ...range, kind: "section", sectionId: resource.sectionId };
    case "path":
      return {
        ...range,
        kind: "path",
        path: resource.path,
        source: resource.source,
        entryKind: resource.entryKind,
      };
    case "command":
      return {
        ...range,
        kind: "command",
        trigger: resource.trigger,
        name: resource.name,
        source: resource.source,
        origin: resource.origin,
        argumentHint: resource.argumentHint,
      };
    case "plugin": {
      const separator = resource.itemId.indexOf(":");
      return {
        ...range,
        kind: "plugin",
        pluginId: resource.pluginId,
        provider:
          separator === -1
            ? resource.pluginId
            : resource.itemId.slice(0, separator),
        id:
          separator === -1
            ? resource.itemId
            : resource.itemId.slice(separator + 1),
        icon: resource.icon ?? null,
      };
    }
  }
}

type UnsupportedComposerMember =
  | "insert"
  | "removeMention"
  | "experimental_removeMention"
  | "onSubmitted"
  | "experimental_onSubmitted"
  | "setSelection"
  | "experimental_setSelection";

type CloudroomComposerApi = Omit<
  PluginComposerApi,
  UnsupportedComposerMember
> & {
  setThreadRowStatus?(status: unknown): void;
};
