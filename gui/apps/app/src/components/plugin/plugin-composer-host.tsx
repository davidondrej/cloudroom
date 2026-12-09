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
import type {
  ComposerView,
  ExperimentalComposerSubmitOptions,
  JsonValue,
  PluginComposerScope,
} from "@cloudroom/plugin-sdk";
import { isComposerDraftEmpty } from "@cloudroom/plugin-sdk/internal/composer-view";
import type { PromptDraftState } from "@cloudroom/client-core";

export interface PluginComposerHost {
  scope: PluginComposerScope;
  textEffectKey: string;
  getCurrent(): PromptDraftState;
  subscribeDraft(listener: () => void): () => void;
  setDraft(next: PromptDraftState): void;
  focus(): void;
  submit?(
    options: ExperimentalComposerSubmitOptions,
    pluginSubmission: { pluginId: string; data: JsonValue } | undefined,
  ): Promise<void>;
}

export function composerScopeIdentity(scope: PluginComposerScope): string {
  switch (scope.kind) {
    case "thread":
      return `thread/${scope.threadId}`;
    case "queued-message":
      return `queued-message/${scope.threadId}/${scope.queuedMessageId}`;
    case "side-chat":
      return `side-chat/${scope.projectId}/${scope.parentThreadId}/${scope.tabId}/${scope.childThreadId ?? "draft"}`;
    case "new-thread":
      return `new-thread/${scope.projectId ?? "unresolved"}`;
  }
}

const subscribeToNoDraft = () => () => {};
const getNoDraft = () => null;

export function usePluginComposerHostDraft(
  host: PluginComposerHost | null,
): PromptDraftState | null {
  const subscribe = host?.subscribeDraft ?? subscribeToNoDraft;
  const getSnapshot = host?.getCurrent ?? getNoDraft;
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useComposerHostDraftNotifier(
  draft: PromptDraftState | null,
): (listener: () => void) => () => void {
  const [store] = useState(() => {
    const listeners = new Set<() => void>();
    return {
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      notify: () => {
        for (const listener of [...listeners]) listener();
      },
    };
  });
  const previousDraftRef = useRef(draft);
  useLayoutEffect(() => {
    if (previousDraftRef.current === draft) return;
    previousDraftRef.current = draft;
    store.notify();
  }, [draft, store]);
  return store.subscribe;
}

interface PluginComposerViewModelInput {
  scope: PluginComposerScope;
  layout: ComposerView["layout"];
  text: string;
  attachmentCount: number;
  isRunning: boolean;
  isSubmitting: boolean;
}

export function usePluginComposerViewModel({
  scope,
  layout,
  text,
  attachmentCount,
  isRunning,
  isSubmitting,
}: PluginComposerViewModelInput): ComposerView {
  return useMemo(
    () => ({
      scope,
      layout,
      draft: {
        text,
        isEmpty: isComposerDraftEmpty(text, attachmentCount),
        attachmentCount,
      },
      run: { isRunning, isSubmitting },
    }),
    [attachmentCount, isRunning, isSubmitting, layout, scope, text],
  );
}

const PluginComposerHostContext = createContext<
  PluginComposerHost | null | undefined
>(undefined);

export const PluginComposerViewContext = createContext<
  ComposerView | undefined
>(undefined);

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

interface PluginComposerHostStore {
  getSnapshot(): PluginComposerHost | null;
  subscribe(listener: () => void): () => void;
  publish(owner: symbol, host: PluginComposerHost | null): void;
  clear(owner: symbol): void;
}

function createPluginComposerHostStore(): PluginComposerHostStore {
  let current: { owner: symbol; host: PluginComposerHost | null } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    getSnapshot: () => current?.host ?? null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish: (owner, host) => {
      if (current?.owner === owner && current.host === host) return;
      current = { owner, host };
      notify();
    },
    clear: (owner) => {
      if (current?.owner !== owner) return;
      current = null;
      notify();
    },
  };
}

const PluginComposerHostStoreContext =
  createContext<PluginComposerHostStore | null>(null);
const subscribeToNoHost = () => () => {};
const getNoHost = () => null;

export function PluginComposerHostProvider({
  children,
  value,
}: {
  children: ReactNode;
  value: PluginComposerHost | null;
}) {
  return (
    <PluginComposerHostContext.Provider value={value}>
      {children}
    </PluginComposerHostContext.Provider>
  );
}

export function PluginComposerHostScopeProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [store] = useState(createPluginComposerHostStore);
  return (
    <PluginComposerHostStoreContext.Provider value={store}>
      {children}
    </PluginComposerHostStoreContext.Provider>
  );
}

export function usePublishPluginComposerHost(
  host: PluginComposerHost | null,
): void {
  const store = useContext(PluginComposerHostStoreContext);
  const [owner] = useState(() => Symbol("plugin-composer-host"));

  useLayoutEffect(() => {
    store?.publish(owner, host);
  }, [host, owner, store]);

  useEffect(
    () => () => {
      store?.clear(owner);
    },
    [owner, store],
  );
}

/**
 * A composer on screen, listed for `useComposers()`, oldest first. The object
 * stays the same while its composer stays mounted on one scope, so plugin
 * handles built on it stay stable; `host` and `view` update in place.
 */
export interface ListedPluginComposer {
  owner: symbol;
  scopeKey: string;
  host: PluginComposerHost;
  view: ComposerView;
  mounted: boolean;
}

let listedComposers: readonly ListedPluginComposer[] = [];
const listedComposerListeners = new Set<() => void>();

function notifyListedComposers(): void {
  listedComposers = [...listedComposers];
  for (const listener of [...listedComposerListeners]) listener();
}

function unlistComposer(owner: symbol): void {
  const entry = listedComposers.find((item) => item.owner === owner);
  if (entry === undefined) return;
  entry.mounted = false;
  listedComposers = listedComposers.filter((item) => item !== entry);
  notifyListedComposers();
}

function listComposer(
  owner: symbol,
  host: PluginComposerHost,
  view: ComposerView,
): void {
  const scopeKey = composerScopeIdentity(host.scope);
  const entry = listedComposers.find((item) => item.owner === owner);
  if (entry?.scopeKey === scopeKey) {
    if (entry.host === host && entry.view === view) return;
    entry.host = host;
    entry.view = view;
  } else {
    if (entry !== undefined) unlistComposer(owner);
    listedComposers = [
      ...listedComposers,
      { owner, scopeKey, host, view, mounted: true },
    ];
  }
  notifyListedComposers();
}

function subscribeListedComposers(listener: () => void): () => void {
  listedComposerListeners.add(listener);
  return () => listedComposerListeners.delete(listener);
}

const getListedComposers = () => listedComposers;

/** Lists this composer for `useComposers()` while it is mounted with a host. */
export function useListPluginComposer(
  host: PluginComposerHost | null,
  view: ComposerView,
): void {
  const [owner] = useState(() => Symbol("listed-plugin-composer"));
  useLayoutEffect(() => {
    if (host === null) unlistComposer(owner);
    else listComposer(owner, host, view);
  }, [host, owner, view]);
  useEffect(() => host?.subscribeDraft(notifyListedComposers), [host]);
  useEffect(() => () => unlistComposer(owner), [owner]);
}

export function useListedPluginComposers(): readonly ListedPluginComposer[] {
  return useSyncExternalStore(
    subscribeListedComposers,
    getListedComposers,
    getListedComposers,
  );
}

export function usePluginComposerHost(): PluginComposerHost | null {
  const directHost = useContext(PluginComposerHostContext);
  const store = useContext(PluginComposerHostStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => store?.subscribe(listener) ?? subscribeToNoHost(),
    [store],
  );
  const getSnapshot = useCallback(
    () => store?.getSnapshot() ?? getNoHost(),
    [store],
  );
  const publishedHost = useSyncExternalStore(
    subscribe,
    getSnapshot,
    getSnapshot,
  );
  return directHost !== undefined ? directHost : publishedHost;
}
