import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { PromptDraftState } from "@cloudroom/client-core";
import type {
  ComposerView,
  ExperimentalComposerSubmitOptions,
  JsonValue,
  PluginComposerScope,
} from "@cloudroom/plugin-sdk";
import { isComposerDraftEmpty } from "@cloudroom/plugin-sdk/internal/composer-view";

export interface PluginComposerHost {
  scope: PluginComposerScope;
  textEffectKey: string;
  getCurrent(): PromptDraftState;
  subscribeDraft(listener: () => void): () => void;
  setDraft(next: PromptDraftState): void;
  /** Only edits of one message have this: their draft is gone once they end. Any other draft stays. */
  isOpen?(): boolean;
  focus(): void;
  /** Uploads files into this draft, like dropping them on the box. */
  attachFiles?(files: File[]): Promise<void>;
  submit?(
    options: ExperimentalComposerSubmitOptions,
    pluginSubmission: { pluginId: string; data: JsonValue } | undefined,
  ): Promise<void>;
}

/**
 * Mounted composer handle visible to `useComposers()` in insertion order.
 * Object identity remains stable while mounted on the same scope; `host` and `view` refresh in place.
 */
export interface ListedPluginComposer {
  owner: symbol;
  scopeKey: string;
  host: PluginComposerHost;
  view: ComposerView;
  mounted: boolean;
}

interface ListenerBus {
  subscribe(listener: () => void): () => void;
  notify(): void;
}

function createListenerBus(): ListenerBus {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify() {
      for (const listener of [...listeners]) {
        listener();
      }
    },
  };
}

const EMPTY_SUBSCRIPTION = () => () => {};
const EMPTY_SNAPSHOT = () => null;

export function composerScopeIdentity(scope: PluginComposerScope): string {
  if (scope.kind === "thread") return `thread/${scope.threadId}`;
  if (scope.kind === "queued-message") {
    return `queued-message/${scope.threadId}/${scope.queuedMessageId}`;
  }
  if (scope.kind === "side-chat") {
    const child = scope.childThreadId ?? "draft";
    return `side-chat/${scope.projectId}/${scope.parentThreadId}/${scope.tabId}/${child}`;
  }
  return `new-thread/${scope.projectId ?? "unresolved"}`;
}

export function usePluginComposerHostDraft(
  host: PluginComposerHost | null,
): PromptDraftState | null {
  const subscribe = host?.subscribeDraft ?? EMPTY_SUBSCRIPTION;
  const read = host?.getCurrent ?? EMPTY_SNAPSHOT;
  return useSyncExternalStore(subscribe, read, read);
}

export function useComposerHostDraftNotifier(
  draft: PromptDraftState | null,
): (listener: () => void) => () => void {
  const [bus] = useState(createListenerBus);
  const previousRef = useRef(draft);

  useLayoutEffect(() => {
    if (Object.is(previousRef.current, draft)) return;
    previousRef.current = draft;
    bus.notify();
  }, [bus, draft]);

  return bus.subscribe;
}

export function usePluginComposerViewModel({
  scope,
  layout,
  text,
  attachmentCount,
  isRunning,
  isSubmitting,
}: {
  scope: PluginComposerScope;
  layout: ComposerView["layout"];
  text: string;
  attachmentCount: number;
  isRunning: boolean;
  isSubmitting: boolean;
}): ComposerView {
  return useMemo(() => {
    const draft = {
      attachmentCount,
      isEmpty: isComposerDraftEmpty(text, attachmentCount),
      text,
    };
    return {
      draft,
      layout,
      run: { isRunning, isSubmitting },
      scope,
    };
  }, [attachmentCount, isRunning, isSubmitting, layout, scope, text]);
}

const PluginComposerViewContext = createContext<ComposerView | undefined>(
  undefined,
);

export function PluginComposerViewProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: ComposerView;
}) {
  return (
    <PluginComposerViewContext.Provider value={value}>
      {children}
    </PluginComposerViewContext.Provider>
  );
}

export function useOptionalPluginComposerView(): ComposerView | undefined {
  return useContext(PluginComposerViewContext);
}

interface HostSlotStore {
  subscribe: ListenerBus["subscribe"];
  getHost(): PluginComposerHost | null;
  getMessageHost(): PluginComposerHost | null;
  publish(owner: symbol, host: PluginComposerHost | null, messageHost: PluginComposerHost | null): void;
  clear(owner: symbol): void;
}

function createHostSlotStore(): HostSlotStore {
  const bus = createListenerBus();
  let currentOwner: symbol | null = null;
  let currentHost: PluginComposerHost | null = null;
  let currentMessageHost: PluginComposerHost | null = null;

  return {
    subscribe: bus.subscribe,
    getHost: () => currentHost,
    getMessageHost: () => currentMessageHost,
    publish(owner, host, messageHost) {
      currentMessageHost = messageHost;
      if (currentOwner === owner && currentHost === host) return;
      currentOwner = owner;
      currentHost = host;
      bus.notify();
    },
    clear(owner) {
      if (currentOwner !== owner) return;
      currentOwner = null;
      currentHost = null;
      currentMessageHost = null;
      bus.notify();
    },
  };
}

const ExplicitHostContext = createContext<
  PluginComposerHost | null | undefined
>(undefined);
const ScopedHostStoreContext = createContext<HostSlotStore | null>(null);

export function PluginComposerHostProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: PluginComposerHost | null;
}) {
  return (
    <ExplicitHostContext.Provider value={value}>
      {children}
    </ExplicitHostContext.Provider>
  );
}

export function PluginComposerHostScopeProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [store] = useState(createHostSlotStore);
  return (
    <ScopedHostStoreContext.Provider value={store}>
      {children}
    </ScopedHostStoreContext.Provider>
  );
}

export function usePublishPluginComposerHost(
  host: PluginComposerHost | null,
  messageHost: PluginComposerHost | null = host,
): void {
  const store = useContext(ScopedHostStoreContext);
  const [token] = useState(() => Symbol("composer-host-owner"));

  useLayoutEffect(() => {
    store?.publish(token, host, messageHost);
  }, [host, messageHost, store, token]);

  useEffect(() => {
    return () => {
      store?.clear(token);
    };
  }, [store, token]);
}

// Read at click time so typing in the composer doesn't rerender the timeline.
export function useMessageHostReader() {
  return useContext(ScopedHostStoreContext)?.getMessageHost;
}

export function usePluginComposerHost(): PluginComposerHost | null {
  const explicit = useContext(ExplicitHostContext);
  const store = useContext(ScopedHostStoreContext);

  const subscribe = useCallback(
    (listener: () => void) =>
      store === null ? EMPTY_SUBSCRIPTION() : store.subscribe(listener),
    [store],
  );
  const getSnapshot = useCallback(() => store?.getHost() ?? null, [store]);
  const scoped = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return explicit === undefined ? scoped : explicit;
}

const listedBus = createListenerBus();
const listedByOwner = new Map<symbol, ListedPluginComposer>();
let listedSnapshot: readonly ListedPluginComposer[] = [];

function flushListedSnapshot(): void {
  listedSnapshot = [...listedByOwner.values()];
  listedBus.notify();
}

function registerListedComposer(
  owner: symbol,
  host: PluginComposerHost,
  view: ComposerView,
): void {
  const scopeKey = composerScopeIdentity(host.scope);
  const prior = listedByOwner.get(owner);

  if (prior !== undefined && prior.scopeKey === scopeKey) {
    if (prior.host === host && prior.view === view) return;
    prior.host = host;
    prior.view = view;
    flushListedSnapshot();
    return;
  }

  if (prior !== undefined) {
    prior.mounted = false;
    listedByOwner.delete(owner);
  }

  listedByOwner.set(owner, {
    host,
    mounted: true,
    owner,
    scopeKey,
    view,
  });
  flushListedSnapshot();
}

function unregisterListedComposer(owner: symbol): void {
  const prior = listedByOwner.get(owner);
  if (prior === undefined) return;
  prior.mounted = false;
  listedByOwner.delete(owner);
  flushListedSnapshot();
}

export function useListPluginComposer(
  host: PluginComposerHost | null,
  view: ComposerView,
): void {
  const [token] = useState(() => Symbol("composer-list-owner"));

  useLayoutEffect(() => {
    if (host === null) {
      unregisterListedComposer(token);
      return;
    }
    registerListedComposer(token, host, view);
  }, [host, token, view]);

  useEffect(() => {
    if (host === null) return;
    return host.subscribeDraft(flushListedSnapshot);
  }, [host]);

  useEffect(() => {
    return () => {
      unregisterListedComposer(token);
    };
  }, [token]);
}

export function getListedPluginComposers(): readonly ListedPluginComposer[] {
  return listedSnapshot;
}

export function useListedPluginComposers(): readonly ListedPluginComposer[] {
  return useSyncExternalStore(
    listedBus.subscribe,
    getListedPluginComposers,
    getListedPluginComposers,
  );
}
