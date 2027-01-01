import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { isRawThreadId, RAW_THREAD_ID_PATTERN_SOURCE, type PromptMentionResource, type ThreadListEntry } from "@cloudroom/domain";
import { THREAD_MENTION_RESOLVE_MAX_IDS, type ThreadResponse } from "@cloudroom/server-contract";
import { threadQueryKey } from "@/hooks/queries/query-keys";
import { useThread } from "@/hooks/queries/thread-queries";
import { sdk } from "@/lib/net/sdk";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

type MentionThreadEntry = Pick<ThreadListEntry, "id" | "projectId" | "title" | "titleFallback" | "executionTarget">;

export interface ThreadTitleMentionResources {
  sectionNamesById: ReadonlyMap<string, string>;
  projectNamesById: ReadonlyMap<string, string>;
  threadById: ReadonlyMap<string, MentionThreadEntry>;
}

export interface ThreadTitleMentionNavigationSource {
  sections: readonly { id: string; name: string }[];
  projects: readonly { id: string; name: string; threads: readonly ThreadListEntry[] }[];
  personalProject: { id: string; name: string; threads: readonly ThreadListEntry[] };
  mentionableHiddenThreads?: readonly ThreadListEntry[];
}

export interface ThreadTitleMentionResourcesProviderProps extends ThreadTitleMentionResources {
  children: ReactNode;
}

export const EMPTY_TITLE_MENTION_RESOURCES: ThreadTitleMentionResources = {
  sectionNamesById: new Map(),
  projectNamesById: new Map(),
  threadById: new Map(),
};

interface BatchState {
  register: (threadId: string) => void;
  resourceById: ReadonlyMap<string, PromptMentionResource>;
  unavailableIds: ReadonlySet<string>;
}

const NOOP_STATE: BatchState = { register: () => {}, resourceById: new Map(), unavailableIds: new Set() };
const ResourcesContext = createContext<ThreadTitleMentionResources>(EMPTY_TITLE_MENTION_RESOURCES);
const ResolverContext = createContext<BatchState | null>(null);
const BatchContext = createContext<BatchState | null>(null);

const MENTION_TOKEN_RE = new RegExp(
  `@(?:thread:[A-Za-z0-9_-]+|project:[A-Za-z0-9_-]+|(?:section|folder):[A-Za-z0-9_-]+|(?:thread-storage:)?(?:(?:[\\p{L}\\p{N}._-]+\\/)+(?:[\\p{L}\\p{N}._-]*\\.[\\p{L}\\p{N}_-]+)?|[\\p{L}\\p{N}._-]*\\.[\\p{L}\\p{N}_-]+))|${RAW_THREAD_ID_PATTERN_SOURCE}`,
  "gu",
);
const UNSUPPORTED_PATH_TAIL_RE =
  /^\s+(?:[\p{L}\p{N}._-]+(?:\s+|\/))*[\p{L}\p{N}_-]+(?:\/|\.[\p{L}\p{N}_-]+)(?=$|[\s,;:!?)}\]])/u;

function reuseIfEqual(prev: ReadonlyMap<string, string>, next: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  if (prev.size !== next.size) return next;
  for (const [k, v] of prev) if (next.get(k) !== v) return next;
  return prev;
}

export function buildThreadTitleMentionResources(
  navigation: ThreadTitleMentionNavigationSource | undefined,
  previous: ThreadTitleMentionResources,
): ThreadTitleMentionResources {
  if (!navigation) {
    return previous.threadById.size === 0 && previous.projectNamesById.size === 0 && previous.sectionNamesById.size === 0
      ? previous
      : EMPTY_TITLE_MENTION_RESOURCES;
  }

  const sections = new Map(navigation.sections.map((s) => [s.id, s.name]));
  const projects = new Map(navigation.projects.map((p) => [p.id, p.name]));
  projects.set(navigation.personalProject.id, navigation.personalProject.name);

  const threads = new Map<string, MentionThreadEntry>();
  let changed = false;
  const record = (t: ThreadListEntry) => {
    const old = previous.threadById.get(t.id);
    if (old && old.id === t.id && old.projectId === t.projectId && old.title === t.title && old.titleFallback === t.titleFallback && old.executionTarget === t.executionTarget) {
      threads.set(t.id, old);
      return;
    }
    changed = true;
    threads.set(t.id, { id: t.id, projectId: t.projectId, title: t.title, titleFallback: t.titleFallback, executionTarget: t.executionTarget });
  };
  for (const p of navigation.projects) for (const t of p.threads) record(t);
  for (const t of navigation.personalProject.threads) record(t);
  for (const t of navigation.mentionableHiddenThreads ?? []) record(t);
  if (threads.size !== previous.threadById.size) changed = true;

  const sectionNamesById = reuseIfEqual(previous.sectionNamesById, sections);
  const projectNamesById = reuseIfEqual(previous.projectNamesById, projects);
  const threadById = changed ? threads : previous.threadById;
  return sectionNamesById === previous.sectionNamesById && projectNamesById === previous.projectNamesById && threadById === previous.threadById
    ? previous
    : { sectionNamesById, projectNamesById, threadById };
}

export function useSidebarThreadTitleMentionResources(navigation: ThreadTitleMentionNavigationSource | undefined): ThreadTitleMentionResources {
  const ref = useRef<{ source: ThreadTitleMentionNavigationSource | undefined; value: ThreadTitleMentionResources } | null>(null);
  /* oxlint-disable react/refs -- synchronous render cache avoids extra render passes */
  if (ref.current && ref.current.source === navigation) return ref.current.value;
  const value = buildThreadTitleMentionResources(navigation, ref.current?.value ?? EMPTY_TITLE_MENTION_RESOURCES);
  ref.current = { source: navigation, value };
  /* oxlint-enable react/refs */
  return value;
}

function MentionBatchResolver({ children }: { children: ReactNode }) {
  const stateRef = useRef({
    seen: new Set<string>(),
    retried: new Set<string>(),
    queue: new Set<string>(),
    timer: null as ReturnType<typeof setTimeout> | null,
    controllers: new Set<AbortController>(),
  });
  const [resourceById, setResourceById] = useState<ReadonlyMap<string, PromptMentionResource>>(() => new Map());
  const [unavailableIds, setUnavailableIds] = useState<ReadonlySet<string>>(() => new Set());

  const flush = useCallback(function runFlush() {
    const s = stateRef.current;
    s.timer = null;
    const threadIds = [...s.queue].slice(0, THREAD_MENTION_RESOLVE_MAX_IDS);
    threadIds.forEach((id) => s.queue.delete(id));
    if (threadIds.length === 0) return;

    const ac = new AbortController();
    s.controllers.add(ac);
    void sdk.threads
      .resolveMentions({ threadIds, signal: ac.signal })
      .then((items) => {
        if (ac.signal.aborted) return;
        const found = new Set(items.map((r) => r.threadId));
        setResourceById((prev) => {
          const next = new Map(prev);
          for (const r of items) next.set(r.threadId, { kind: "thread", threadId: r.threadId, projectId: r.projectId, label: r.label });
          return next;
        });
        setUnavailableIds((prev) => {
          const next = new Set(prev);
          for (const id of threadIds) {
            if (found.has(id)) next.delete(id);
            else next.add(id);
          }
          return next;
        });
      })
      .catch(() => {
        if (ac.signal.aborted) return;
        for (const id of threadIds) {
          if (!s.retried.has(id)) {
            s.retried.add(id);
            s.queue.add(id);
          }
        }
      })
      .finally(() => {
        s.controllers.delete(ac);
        if (s.queue.size > 0 && s.timer === null) s.timer = setTimeout(runFlush, 25);
      });
  }, []);

  const register = useCallback(
    (threadId: string) => {
      const s = stateRef.current;
      if (s.seen.has(threadId)) return;
      s.seen.add(threadId);
      s.queue.add(threadId);
      if (s.timer !== null) clearTimeout(s.timer);
      s.timer = setTimeout(flush, 25);
    },
    [flush],
  );

  useEffect(() => {
    const s = stateRef.current;
    return () => {
      if (s.timer !== null) clearTimeout(s.timer);
      s.timer = null;
      s.queue.clear();
      s.seen.clear();
      s.retried.clear();
      s.controllers.forEach((ac) => ac.abort());
      s.controllers.clear();
    };
  }, []);

  const ctx = useMemo(() => ({ register, resourceById, unavailableIds }), [register, resourceById, unavailableIds]);
  return <ResolverContext.Provider value={ctx}>{children}</ResolverContext.Provider>;
}

function ScopedBatchGate({ children }: { children: ReactNode }) {
  const resolver = useContext(ResolverContext) ?? NOOP_STATE;
  const claimedRef = useRef(new Set<string>());
  const register = useCallback(
    (id: string) => {
      if (claimedRef.current.has(id) || claimedRef.current.size >= THREAD_MENTION_RESOLVE_MAX_IDS) return;
      claimedRef.current.add(id);
      resolver.register(id);
    },
    [resolver],
  );
  useEffect(() => () => claimedRef.current.clear(), []);
  const ctx = useMemo(
    () => ({ register, resourceById: resolver.resourceById, unavailableIds: resolver.unavailableIds }),
    [register, resolver.resourceById, resolver.unavailableIds],
  );
  return <BatchContext.Provider value={ctx}>{children}</BatchContext.Provider>;
}

export function RawThreadMentionBatchProvider({ children }: { children: ReactNode }) {
  const scoped = <ScopedBatchGate>{children}</ScopedBatchGate>;
  return useContext(ResolverContext) ? scoped : <MentionBatchResolver>{scoped}</MentionBatchResolver>;
}

export function ThreadTitleMentionResourcesProvider({ children, sectionNamesById, projectNamesById, threadById }: ThreadTitleMentionResourcesProviderProps) {
  const value = useMemo(() => ({ sectionNamesById, projectNamesById, threadById }), [sectionNamesById, projectNamesById, threadById]);
  const inner = <ResourcesContext.Provider value={value}>{children}</ResourcesContext.Provider>;
  return useContext(ResolverContext) ? inner : <MentionBatchResolver>{inner}</MentionBatchResolver>;
}

export const useThreadTitleMentionResources = () => useContext(ResourcesContext);

export function isMentionBoundary(text: string, index: number): boolean {
  const prev = text[index - 1];
  return prev === undefined || !/[\p{L}\p{N}_.+-]/u.test(prev);
}

export function isRawThreadIdBoundary(text: string, index: number): boolean {
  const prev = text[index - 1];
  return prev !== "/" && prev !== "\\" && isMentionBoundary(text, index);
}

export function isMentionEndBoundary(text: string, index: number): boolean {
  const next = text[index];
  if (next === undefined) return true;
  if (next === ".") {
    const after = text[index + 1];
    return after === undefined || /[\s,;:!?)}\]"'’”]/u.test(after);
  }
  return !/[\p{L}\p{N}_.+\/-]/u.test(next);
}

export function isRawThreadIdEndBoundary(text: string, index: number): boolean {
  return text[index] !== "\\" && isMentionEndBoundary(text, index);
}

const toThreadResource = (threadId: string, thread: MentionThreadEntry): PromptMentionResource => ({
  kind: "thread",
  threadId,
  projectId: thread.projectId,
  label: getThreadDisplayTitle(thread),
});

function lookupThread(id: string, resources: ThreadTitleMentionResources): PromptMentionResource | null {
  const hit = resources.threadById.get(id);
  return hit ? toThreadResource(id, hit) : null;
}

function resolveCachedOrBatch(
  id: string,
  resources: ThreadTitleMentionResources,
  queryClient: QueryClient | undefined,
  batchMap: ReadonlyMap<string, PromptMentionResource>,
): PromptMentionResource | null {
  const sidebar = lookupThread(id, resources);
  if (sidebar) return sidebar;
  const cached = queryClient?.getQueryData<ThreadResponse>(threadQueryKey(id));
  if (cached) return toThreadResource(id, cached);
  return batchMap.get(id) ?? null;
}

function parseMentionToken(token: string, resources: ThreadTitleMentionResources): PromptMentionResource | null {
  const body = token.slice(1);
  if (body.startsWith("thread:")) {
    const id = body.slice(7);
    const hit = lookupThread(id, resources);
    return hit || isRawThreadId(id) ? hit : { kind: "thread", threadId: id, label: id };
  }
  if (body.startsWith("project:")) {
    const id = body.slice(8);
    return { kind: "project", projectId: id, label: resources.projectNamesById.get(id) ?? id };
  }
  for (const prefix of ["section:", "folder:"] as const) {
    if (body.startsWith(prefix)) {
      const id = body.slice(prefix.length);
      return { kind: "section", sectionId: id, label: resources.sectionNamesById.get(id) ?? id };
    }
  }
  const isStorage = body.startsWith("thread-storage:");
  const raw = isStorage ? body.slice(15) : body;
  const isDir = raw.endsWith("/");
  const path = isDir ? raw.slice(0, -1) : raw;
  return {
    kind: "path",
    source: isStorage ? "thread-storage" : "workspace",
    entryKind: isDir ? "directory" : "file",
    path,
    label: path.slice(path.lastIndexOf("/") + 1) || path,
  };
}

function tokenizeTitle(title: string, resources: ThreadTitleMentionResources) {
  const parts: Array<{ text: string; unresolvedId: string | null; explicit: boolean }> = [];
  let pos = 0;
  MENTION_TOKEN_RE.lastIndex = 0;

  for (let m = MENTION_TOKEN_RE.exec(title); m !== null; m = MENTION_TOKEN_RE.exec(title)) {
    const token = m[0];
    const end = m.index + token.length;
    const rawId = isRawThreadId(token) ? token : null;
    if (
      !(rawId ? isRawThreadIdBoundary(title, m.index) : isMentionBoundary(title, m.index)) ||
      !(rawId ? isRawThreadIdEndBoundary(title, end) : isMentionEndBoundary(title, end)) ||
      (!rawId && !/^@(?:thread|project|section|folder):/u.test(token) && UNSUPPORTED_PATH_TAIL_RE.test(title.slice(end)))
    ) {
      continue;
    }
    if (m.index > pos) parts.push({ text: title.slice(pos, m.index), unresolvedId: null, explicit: false });
    const explicitId = !rawId && token.startsWith("@thread:") ? token.slice(8) : null;
    const res = rawId ? lookupThread(rawId, resources) : parseMentionToken(token, resources);
    parts.push({
      text: res?.label ?? (explicitId ? "Thread" : token),
      unresolvedId: res ? null : (rawId ?? explicitId),
      explicit: explicitId !== null,
    });
    pos = end;
  }
  if (parts.length === 0) return [{ text: title, unresolvedId: null, explicit: false }];
  if (pos < title.length) parts.push({ text: title.slice(pos), unresolvedId: null, explicit: false });
  return parts;
}

export function resolveThreadTitleDisplayText(title: string, resources: ThreadTitleMentionResources): string {
  return tokenizeTitle(title, resources).map((p) => p.text).join("");
}

export function useSidebarProjectName(projectId: string | null): string | undefined {
  const { projectNamesById } = useContext(ResourcesContext);
  return projectId === null ? undefined : projectNamesById.get(projectId);
}

export function useSidebarThreadMentionResource(threadId: string): PromptMentionResource | null {
  const resources = useContext(ResourcesContext);
  return useMemo(() => lookupThread(threadId, resources), [resources, threadId]);
}

export function useThreadMentionResource(threadId: string): PromptMentionResource | null {
  const sidebar = useSidebarThreadMentionResource(threadId);
  const query = useThread(threadId, { enabled: sidebar === null });
  return useMemo(() => sidebar ?? (query.data ? toThreadResource(threadId, query.data) : null), [query.data, sidebar, threadId]);
}

export function useRawThreadMentionResource(threadId: string): PromptMentionResource | null {
  const resources = useContext(ResourcesContext);
  const queryClient = useContext(QueryClientContext);
  const batch = useContext(BatchContext) ?? NOOP_STATE;
  const sidebar = lookupThread(threadId, resources);
  const cached = queryClient?.getQueryData<ThreadResponse>(threadQueryKey(threadId));
  useEffect(() => {
    if (!sidebar && !cached) batch.register(threadId);
  }, [batch, cached, sidebar, threadId]);
  return resolveCachedOrBatch(threadId, resources, queryClient, batch.resourceById);
}

function useActiveBatchState(): BatchState {
  const batch = useContext(BatchContext);
  const resolver = useContext(ResolverContext);
  return batch ?? resolver ?? NOOP_STATE;
}

export function useRawThreadMentionResources(threadIds: readonly string[]): ReadonlyMap<string, PromptMentionResource> {
  const resources = useContext(ResourcesContext);
  const queryClient = useContext(QueryClientContext);
  const active = useActiveBatchState();

  useEffect(() => {
    let queued = 0;
    for (const id of threadIds) {
      if (queued >= THREAD_MENTION_RESOLVE_MAX_IDS) break;
      if (!lookupThread(id, resources) && !queryClient?.getQueryData<ThreadResponse>(threadQueryKey(id))) {
        active.register(id);
        queued += 1;
      }
    }
  }, [active, queryClient, resources, threadIds]);

  return useMemo(() => {
    const out = new Map<string, PromptMentionResource>();
    for (const id of threadIds) {
      const hit = resolveCachedOrBatch(id, resources, queryClient, active.resourceById);
      if (hit) out.set(id, hit);
    }
    return out;
  }, [active.resourceById, queryClient, resources, threadIds]);
}

/** The thread's current name. A name saved in a message goes stale when the thread is renamed. */
export function useLiveThreadName<T extends string | null>(threadId: string | null, savedName: T): string | T {
  // The server rejects the whole batch if one ID is malformed.
  const threadIds = useMemo(() => (threadId !== null && isRawThreadId(threadId) ? [threadId] : []), [threadId]);
  const live = useRawThreadMentionResources(threadIds).get(threadId ?? "")?.label;
  // Some names hold a raw tag, like "Unblock @thread:thr_...". Show that thread's name instead.
  const name = useThreadTitleDisplayText(live ?? savedName ?? "");
  return threadId === null ? savedName : name;
}

export function useThreadTitleDisplayText(title: string): string {
  const resources = useContext(ResourcesContext);
  const unavailable = useActiveBatchState().unavailableIds;
  const parts = useMemo(() => tokenizeTitle(title, resources), [resources, title]);
  const missingIds = useMemo(() => [...new Set(parts.flatMap((p) => (p.unresolvedId ? [p.unresolvedId] : [])))], [parts]);
  const resolved = useRawThreadMentionResources(missingIds);

  return useMemo(
    () =>
      parts
        .map((p) => {
          if (!p.unresolvedId) return p.text;
          return resolved.get(p.unresolvedId)?.label ?? (p.explicit && unavailable.has(p.unresolvedId) ? "Unavailable thread" : p.text);
        })
        .join(""),
    [parts, resolved, unavailable],
  );
}

function RenderedTitleMentions({ title }: { title: string }) {
  return <span className="truncate whitespace-pre">{useThreadTitleDisplayText(title)}</span>;
}

export function ThreadTitleMentions({ title }: { title: string }) {
  return (
    <RawThreadMentionBatchProvider>
      <RenderedTitleMentions title={title} />
    </RawThreadMentionBatchProvider>
  );
}
