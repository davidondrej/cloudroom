import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { getThreadRoutePath } from "@cloudroom/client-core";
import type { Thread, ThreadListEntry, WorkspaceStatus } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { EmptyState } from "@cloudroom/shared-ui/empty-state";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { DiffStatsTally } from "@/components/ui/diff-stats-tally.js";
import { FilePathLink } from "@/components/ui/file-path-link.js";
import { TruncatedList } from "@/components/ui/truncated-list.js";
import { formatWorkspaceFileStatus } from "@/components/workspace/workspace-change-summary";
import { useMoveThreadToSection, useUnarchiveThread } from "@/hooks/mutations/thread-state-mutations";
import { getThreadDisplayTitle } from "@/lib/threads/threads";

export interface ThreadProviderContextValue {
  providerId: string | null;
  pluginId: string | null;
}

export const ThreadProviderContext = createContext<ThreadProviderContextValue>({ providerId: null, pluginId: null });
export const useThreadProvider = () => useContext(ThreadProviderContext);

export function ArchivedThreadToastDescription({
  archivedThreadCount,
  onOpenThread,
  threadTitle,
}: {
  archivedThreadCount: number;
  onOpenThread: () => void;
  threadTitle: string;
}) {
  const extra = archivedThreadCount - 1;
  return (
    <span className="flex min-w-0 items-baseline gap-1">
      <button
        type="button"
        title={threadTitle}
        onClick={onOpenThread}
        className="min-w-0 flex-1 cursor-pointer truncate rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {threadTitle}
      </button>
      {extra > 0 ? (
        <>
          <span className="shrink-0" aria-hidden>+{extra}</span>
          <span className="sr-only">{extra === 1 ? " and 1 child thread" : ` and ${extra} child threads`}</span>
        </>
      ) : null}
    </span>
  );
}

export interface ThreadSectionMoveDestination {
  label: string;
  sectionId: string | null;
}

interface SectionMoveCtx {
  destinations: readonly ThreadSectionMoveDestination[];
  moveThread: (thread: Thread, sectionId: string | null) => void;
}

const SectionMoveContext = createContext<SectionMoveCtx | null>(null);
export const useThreadSectionMove = () => useContext(SectionMoveContext);

export function ThreadSectionMoveProvider({
  children,
  destinations,
}: {
  children: ReactNode;
  destinations: readonly ThreadSectionMoveDestination[];
}) {
  const moveToSection = useMoveThreadToSection();
  const value = useMemo<SectionMoveCtx>(
    () => ({ destinations, moveThread: (thread, sectionId) => moveToSection({ thread, sectionId }) }),
    [destinations, moveToSection],
  );
  return <SectionMoveContext.Provider value={value}>{children}</SectionMoveContext.Provider>;
}

/** As long as the Archived toast's Undo, so there is time to click Open. */
const RESTORE_TOAST_MS = 8_000;

/**
 * Restores archived threads from a list (Settings → Archived threads, the sidebar's Archived line). Every click keeps
 * its own state and toast. `restoredAt` says when each row was restored here, so the list hides it at once; archived
 * again later (a newer archivedAt), the row shows again.
 */
export function useRestoreArchivedThread(onOpen?: () => void) {
  const navigate = useNavigate();
  const { mutateAsync: unarchive } = useUnarchiveThread();
  const [restoredAt, setRestoredAt] = useState<ReadonlyMap<string, number>>(() => new Map());

  const restore = (thread: ThreadListEntry) => {
    const stamp = Date.now();
    setRestoredAt((prev) => new Map(prev).set(thread.id, stamp));
    // The threads archived with it come back with it, still under it, as the Archived toast's Undo does.
    unarchive({ id: thread.id, withChildren: true }).then(
      (res) => {
        // An older server (this app viewing another computer's) names none.
        const ids = res.unarchivedThreadIds ?? [thread.id];
        const children = ids.length - 1;
        if (children > 0) {
          setRestoredAt((prev) => {
            const next = new Map(prev);
            for (const id of ids) next.set(id, stamp);
            return next;
          });
        }
        appToast.success("Restored", {
          compact: true,
          duration: RESTORE_TOAST_MS,
          id: `thread-restored-${thread.id}`,
          description: getThreadDisplayTitle(thread) + (children > 0 ? ` +${children}` : ""),
          action: {
            label: "Open",
            onClick: () => {
              onOpen?.();
              navigate(getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id }));
            },
          },
        });
      },
      // The mutation shows the error; the row comes back.
      () =>
        setRestoredAt((prev) => {
          const next = new Map(prev);
          next.delete(thread.id);
          return next;
        }),
    );
  };
  return { restore, restoredAt };
}

export function ThreadUnarchiveButton({
  isPending,
  onUnarchive,
  variant = "icon",
}: {
  isPending?: boolean;
  onUnarchive: () => void;
  variant?: "icon" | "secondary";
}) {
  const secondary = variant === "secondary";
  return (
    <Button
      type="button"
      variant={secondary ? "secondary" : "ghost"}
      size={secondary ? undefined : "icon"}
      aria-label="Unarchive thread"
      onClick={onUnarchive}
      disabled={Boolean(isPending)}
      className={secondary ? "h-7 shrink-0 px-2.5 text-xs font-normal" : "size-6"}
    >
      {secondary ? (isPending ? "Restoring…" : "Unarchive") : <Icon name={isPending ? "Spinner" : "ArchiveRestore"} className={cn("size-3", isPending && "animate-spin")} />}
    </Button>
  );
}

export type WorkspaceChangedFile = WorkspaceStatus["workingTree"]["files"][number];
export const WORKSPACE_CHANGES_LIST_MAX_ROWS = 200;
const CHANGE_GRID = "grid grid-cols-[1.5rem_minmax(0,1fr)_auto] items-start gap-x-3";
const fileKey = (f: WorkspaceChangedFile) => `${f.status}:${f.path}`;

function ChangedFileRow({ file, onFileClick }: { file: WorkspaceChangedFile; onFileClick?: (f: WorkspaceChangedFile) => void }) {
  const inner = (
    <>
      <span className="text-xs leading-5 text-muted-foreground opacity-70">{formatWorkspaceFileStatus(file.status)}</span>
      <FilePathLink path={file.path} className={cn("opacity-70", onFileClick && "group-hover:underline")} />
      {file.insertions !== null && file.deletions !== null ? (
        <DiffStatsTally insertions={file.insertions} deletions={file.deletions} hideZero className="text-xs leading-5" />
      ) : null}
    </>
  );
  return onFileClick ? (
    <button
      type="button"
      aria-label={`Open ${file.path}`}
      onClick={() => onFileClick(file)}
      className={cn(CHANGE_GRID, "group w-full rounded px-1 text-left transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")}
    >
      {inner}
    </button>
  ) : (
    <div className={CHANGE_GRID}>{inner}</div>
  );
}

export function WorkspaceChangesList({
  files,
  className = "max-h-32",
  onFileClick,
  limit,
}: {
  files: readonly WorkspaceChangedFile[];
  className?: string;
  onFileClick?: (file: WorkspaceChangedFile) => void;
  limit?: number;
}) {
  if (!files?.length) return <EmptyState message="No changed files detected." />;
  if (limit !== undefined) {
    return <TruncatedList items={files} getKey={fileKey} limit={limit} renderItem={(f) => <ChangedFileRow file={f} onFileClick={onFileClick} />} />;
  }
  const shown = files.slice(0, WORKSPACE_CHANGES_LIST_MAX_ROWS);
  const hidden = files.length - shown.length;
  return (
    <ul className={cn("space-y-1 overflow-auto", className)}>
      {shown.map((f) => (
        <li key={fileKey(f)}><ChangedFileRow file={f} onFileClick={onFileClick} /></li>
      ))}
      {hidden > 0 ? (
        <li className="px-1 text-xs leading-5 text-muted-foreground">{`${hidden.toLocaleString()} more ${hidden === 1 ? "file" : "files"} not shown`}</li>
      ) : null}
    </ul>
  );
}

export function resolveInlineThreadTitleCommit({ currentTitle, nextTitle }: { currentTitle: string; nextTitle: string }): { kind: "cancel" | "commit"; title?: string } {
  const title = nextTitle.trim();
  return !title || title === currentTitle ? { kind: "cancel" } : { kind: "commit", title };
}

function InlineTitleInput({ value, onChange, onSubmit, onCancel }: { value: string; onChange: (v: string) => void; onSubmit: () => void; onCancel: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const finishOnce = (fn: () => void) => {
    if (doneRef.current) return;
    doneRef.current = true;
    fn();
  };
  const stopEvent = (ev: { preventDefault: () => void; stopPropagation: () => void }) => {
    ev.preventDefault();
    ev.stopPropagation();
  };
  return (
    <input
      ref={ref}
      aria-label="Thread name"
      autoCapitalize="sentences"
      autoCorrect="off"
      spellCheck={false}
      value={value}
      className="relative z-10 -mx-1 box-border w-[calc(100%+0.5rem)] min-w-0 appearance-none rounded-sm border-0 bg-transparent px-1 py-0 text-sm font-normal leading-[inherit] outline-none ring-1 ring-ring"
      onBlur={() => finishOnce(onSubmit)}
      onChange={(e) => onChange(e.target.value)}
      onClick={stopEvent}
      onDoubleClick={stopEvent}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return;
        stopEvent(e);
        finishOnce(e.key === "Enter" ? onSubmit : onCancel);
      }}
    />
  );
}

export function useInlineThreadTitle({ onCommit, resetKey, title }: { onCommit: (title: string) => void; resetKey: string; title: string }): { editor: ReactNode; isEditing: boolean; startEditing: () => void } {
  const [session, setSession] = useState<{ resetKey: string; draft: string; initialTitle: string; onCommit: (title: string) => void } | null>(null);
  if (session !== null && session.resetKey !== resetKey) setSession(null);
  const isEditing = session !== null && session.resetKey === resetKey;
  const draft = isEditing ? session.draft : title;

  const startEditing = useCallback(() => {
    setSession({ resetKey, draft: title, initialTitle: title, onCommit });
  }, [onCommit, resetKey, title]);

  const cancel = useCallback(() => setSession(null), []);

  const submit = useCallback(() => {
    if (!session || session.resetKey !== resetKey) {
      setSession(null);
      return;
    }
    const res = resolveInlineThreadTitleCommit({ currentTitle: session.initialTitle, nextTitle: session.draft });
    setSession(null);
    if (res.kind === "commit" && res.title !== undefined) session.onCommit(res.title);
  }, [resetKey, session]);

  return {
    isEditing,
    startEditing,
    editor: isEditing ? (
      <InlineTitleInput
        value={draft}
        onChange={(next) => setSession((cur) => (cur ? { ...cur, draft: next } : cur))}
        onSubmit={submit}
        onCancel={cancel}
      />
    ) : null,
  };
}
