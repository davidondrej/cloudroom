import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { normalizeProjectPathInput } from "@cloudroom/domain";
import type { HostDirectoryListing } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { EmptyState } from "@cloudroom/shared-ui/empty-state";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { invalidateHostDirectoryListing } from "@/hooks/cache-owners/host-directory-cache-owner";
import { useHostDirectory } from "@/hooks/queries/host-queries";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { useVirtualizer } from "@/lib/virtualizer";

interface BreadcrumbSegment {
  label: string;
  path: string;
}

type DirectoryEntry = HostDirectoryListing["entries"][number];
type IconName = ComponentProps<typeof Icon>["name"];
type InlineMode =
  | { kind: "idle" }
  | { kind: "edit-path"; value: string }
  | { kind: "create-folder"; name: string; error: string | null };

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const ENTRY_ROW_HEIGHT_PX = 28;
const ENTRY_OVERSCAN_ROWS = 10;
const EMPTY_ENTRIES: readonly DirectoryEntry[] = [];

export function toBreadcrumb(directory: string): BreadcrumbSegment[] {
  const win = WINDOWS_DRIVE_RE.test(directory);
  const sep = win ? "\\" : "/";
  const parts = (win ? directory.replace(/\//g, "\\") : directory)
    .split(sep)
    .filter(Boolean);
  const [drive = "", ...rest] = win ? parts : ["", ...parts];
  const crumbs: BreadcrumbSegment[] = [
    win ? { label: drive, path: `${drive}\\` } : { label: "/", path: "/" },
  ];
  let acc = win ? drive : "";
  for (const segment of rest) {
    acc = `${acc}${sep}${segment}`;
    crumbs.push({ label: segment, path: acc });
  }
  return crumbs;
}

export function joinHostPath(directory: string, name: string): string {
  return WINDOWS_DRIVE_RE.test(directory)
    ? `${directory.replace(/[\\/]+$/, "")}\\${name}`
    : `${directory.replace(/\/+$/, "")}/${name}`;
}

export function getFolderNameValidationMessage(name: string): string | null {
  if (!name || name === "." || name === "..") return "Enter a folder name.";
  if (/[\\/]/.test(name)) return "Folder names can't contain slashes.";
  return null;
}

function handleEnterEscape(
  event: KeyboardEvent<HTMLInputElement>,
  onEnter: () => void,
  onEscape: () => void,
) {
  if (event.key !== "Enter" && event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === "Enter") onEnter();
  else onEscape();
}

function IconAction({
  icon,
  label,
  disabled,
  spinning,
  onClick,
}: {
  icon: IconName;
  label: string;
  disabled?: boolean;
  spinning?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 shrink-0"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} className={cn(spinning && "animate-spin")} />
    </Button>
  );
}

export function InlinePathEditor({
  ariaLabel,
  submitLabel,
  value,
  placeholder,
  disabled,
  autoFocus,
  onChange,
  onCommit,
  onCancel,
}: {
  ariaLabel: string;
  submitLabel: string;
  value: string;
  placeholder: string;
  disabled: boolean;
  autoFocus?: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  return (
    <>
      <Input
        aria-label={ariaLabel}
        className="h-7 flex-1 text-xs"
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => handleEnterEscape(e, onCommit, onCancel)}
      />
      <IconAction
        icon="Check"
        label={submitLabel}
        disabled={disabled}
        onClick={onCommit}
      />
    </>
  );
}

interface RemotePathBrowserProps {
  hostId: string;
  initialPath?: string | null;
  allowCreateFolder: boolean;
  onDirectoryChange: (directory: string | null) => void;
  disabled?: boolean;
}

export function RemotePathBrowser({
  hostId,
  initialPath = null,
  allowCreateFolder,
  onDirectoryChange,
  disabled = false,
}: RemotePathBrowserProps) {
  const [currentPath, setCurrentPath] = useState<string | null>(initialPath);
  const [mode, setMode] = useState<InlineMode>({ kind: "idle" });
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollToTopRef = useRef<(() => void) | null>(null);
  const onDirectoryChangeRef = useRef(onDirectoryChange);
  const isPointerCoarse = usePointerCoarse();
  const queryClient = useQueryClient();

  const { data, isError, error, isPlaceholderData, refetch } = useHostDirectory(
    hostId,
    currentPath,
  );
  const directory = data?.directory ?? null;
  const entries = data?.entries ?? EMPTY_ENTRIES;
  const roots = data?.roots ?? [];
  const crumbs = directory ? toBreadcrumb(directory) : [];

  useEffect(() => {
    onDirectoryChangeRef.current = onDirectoryChange;
  }, [onDirectoryChange]);
  useEffect(() => {
    onDirectoryChangeRef.current(directory);
  }, [directory]);

  const navigateTo = (nextPath: string) => {
    setMode({ kind: "idle" });
    if (scrollToTopRef.current) scrollToTopRef.current();
    else scrollRef.current?.scrollTo({ top: 0 });
    setCurrentPath(nextPath);
  };

  const createFolder = useMutation({
    mutationFn: async (input: {
      targetHostId: string;
      parent: string;
      name: string;
    }) => {
      const path = joinHostPath(input.parent, input.name);
      await sdk.files.mkdir({ hostId: input.targetHostId, path });
      return path;
    },
    onSuccess: async (path, { targetHostId, parent }) => {
      navigateTo(path);
      await invalidateHostDirectoryListing({
        queryClient,
        hostId: targetHostId,
        directory: parent,
      });
    },
    onError: (err) => {
      const message = getMutationErrorMessage({
        error: err,
        fallbackMessage: "Couldn't create that folder.",
      });
      setMode((prev) =>
        prev.kind === "create-folder" ? { ...prev, error: message } : prev,
      );
    },
  });

  const busy = disabled || createFolder.isPending;
  const canCreate =
    allowCreateFolder &&
    !busy &&
    directory !== null &&
    !isError &&
    !isPlaceholderData;

  const commitPathEdit = () => {
    if (busy || mode.kind !== "edit-path") return;
    const normalized = normalizeProjectPathInput(mode.value);
    setMode({ kind: "idle" });
    if (!normalized) return;
    if (normalized === currentPath && isError) void refetch();
    else navigateTo(normalized);
  };

  const cancelMode = () => {
    if (!busy) setMode({ kind: "idle" });
  };

  const commitNewFolder = () => {
    if (mode.kind !== "create-folder" || !canCreate || directory === null)
      return;
    const name = mode.name.trim();
    const message = getFolderNameValidationMessage(name);
    if (message) {
      setMode({ ...mode, error: message });
      return;
    }
    setMode({ ...mode, error: null });
    createFolder.mutate({ targetHostId: hostId, parent: directory, name });
  };

  const crumbClass = (active: boolean) =>
    cn(
      "rounded px-1 py-0.5 hover:bg-muted hover:text-foreground",
      active && "font-medium text-foreground",
    );

  return (
    <div className="flex flex-col rounded-md border">
      <div className="flex items-center gap-1 border-b px-1.5 py-1">
        {mode.kind === "edit-path" ? (
          <InlinePathEditor
            ariaLabel="Project path"
            submitLabel="Go to path"
            value={mode.value}
            placeholder="/path/to/project"
            disabled={busy}
            autoFocus={!isPointerCoarse}
            onChange={(value) => setMode({ kind: "edit-path", value })}
            onCommit={commitPathEdit}
            onCancel={cancelMode}
          />
        ) : (
          <>
            <IconAction
              icon="ArrowUp"
              label="Go to parent folder"
              disabled={busy || !data?.parent}
              onClick={() => data?.parent && navigateTo(data.parent)}
            />
            <div className="flex min-w-0 flex-1 items-center overflow-x-auto whitespace-nowrap text-xs text-muted-foreground">
              {crumbs.map((crumb, index) => (
                <span key={crumb.path} className="flex items-center">
                  {index > 0 && (
                    <Icon
                      name="ChevronRight"
                      className="size-3 shrink-0 opacity-50"
                    />
                  )}
                  {index === 0 && roots.length > 1 ? (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild disabled={busy}>
                        <button
                          type="button"
                          className={cn(
                            "flex items-center gap-0.5",
                            crumbClass(crumbs.length === 1),
                          )}
                        >
                          {crumb.label}
                          <Icon
                            name="ChevronDown"
                            className="size-3 shrink-0 opacity-50"
                          />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent
                        align="start"
                        mobileTitle="Drive"
                        className="max-h-72 overflow-y-auto"
                      >
                        {roots.map((root) => (
                          <DropdownMenuItem
                            key={root}
                            onSelect={() => navigateTo(root)}
                          >
                            {root}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      className={crumbClass(index === crumbs.length - 1)}
                      onClick={() => navigateTo(crumb.path)}
                    >
                      {crumb.label}
                    </button>
                  )}
                </span>
              ))}
            </div>
            {allowCreateFolder && (
              <IconAction
                icon="FolderPlus"
                label="New folder"
                disabled={!canCreate}
                onClick={() =>
                  canCreate &&
                  setMode({ kind: "create-folder", name: "", error: null })
                }
              />
            )}
            <IconAction
              icon="Edit"
              label="Edit path"
              disabled={busy}
              onClick={() =>
                setMode({ kind: "edit-path", value: directory ?? "" })
              }
            />
          </>
        )}
      </div>

      <div
        ref={scrollRef}
        className={cn(
          "h-56 min-h-0 overflow-y-auto px-1.5 py-1",
          isPlaceholderData && "opacity-60",
        )}
      >
        {mode.kind === "create-folder" && (
          <div
            role="group"
            aria-label="Create new folder"
            className="mb-1 flex flex-col gap-1"
          >
            <div className="flex items-center gap-2 px-2">
              <Icon
                name="Folder"
                className="size-4 shrink-0 text-muted-foreground"
              />
              <Input
                aria-label="New folder name"
                className="-ml-1 h-7 min-w-0 flex-1 px-1 text-sm"
                value={mode.name}
                disabled={busy}
                autoFocus={!isPointerCoarse}
                placeholder="Folder name"
                onChange={(e) =>
                  setMode({
                    kind: "create-folder",
                    name: e.target.value,
                    error: null,
                  })
                }
                onKeyDown={(e) =>
                  handleEnterEscape(e, commitNewFolder, cancelMode)
                }
              />
              <div className="flex shrink-0 items-center gap-0.5">
                <IconAction
                  icon={createFolder.isPending ? "Spinner" : "Check"}
                  label="Create folder"
                  spinning={createFolder.isPending}
                  disabled={busy}
                  onClick={commitNewFolder}
                />
                <IconAction
                  icon="X"
                  label="Cancel new folder"
                  disabled={busy}
                  onClick={cancelMode}
                />
              </div>
            </div>
            {mode.error && (
              <p role="alert" className="px-2 text-xs text-destructive">
                {mode.error}
              </p>
            )}
          </div>
        )}

        {isError ? (
          <EmptyState
            icon="AlertCircle"
            message={getMutationErrorMessage({
              error,
              fallbackMessage: "Couldn't read this folder.",
            })}
            messageClassName="text-destructive"
            className="px-2 py-3"
          />
        ) : !data ? (
          <EmptyState
            icon="Spinner"
            iconClassName="animate-spin"
            message="Loading…"
            className="px-2 py-3"
          />
        ) : entries.length === 0 ? (
          <EmptyState message="This folder is empty." className="px-2 py-3" />
        ) : (
          <VirtualizedEntryList
            entries={entries}
            disabled={busy}
            scrollRef={scrollRef}
            scrollToTopRef={scrollToTopRef}
            onSelectDirectory={navigateTo}
          />
        )}
      </div>
    </div>
  );
}

function VirtualizedEntryList({
  entries,
  disabled,
  scrollRef,
  scrollToTopRef,
  onSelectDirectory,
}: {
  entries: readonly DirectoryEntry[];
  disabled: boolean;
  scrollRef: RefObject<HTMLDivElement | null>;
  scrollToTopRef: RefObject<(() => void) | null>;
  onSelectDirectory: (path: string) => void;
}) {
  // useVirtualizer mutates one stable instance; keep React Compiler off this leaf only.
  "use no memo";

  const getScrollElement = useCallback(() => scrollRef.current, [scrollRef]);
  const estimateSize = useCallback(() => ENTRY_ROW_HEIGHT_PX, []);
  const getItemKey = useCallback(
    (index: number) => entries[index]?.path ?? index,
    [entries],
  );
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement,
    estimateSize,
    getItemKey,
    overscan: ENTRY_OVERSCAN_ROWS,
  });

  useLayoutEffect(() => {
    scrollToTopRef.current = () => virtualizer.scrollToOffset(0);
    return () => {
      scrollToTopRef.current = null;
    };
  }, [scrollToTopRef, virtualizer]);

  return (
    <ul className="relative" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((item) => {
        const entry = entries[item.index];
        if (!entry) return null;
        return (
          <li
            key={entry.path}
            data-index={item.index}
            ref={virtualizer.measureElement}
            className={cn(
              "absolute left-0 w-full",
              entry.kind === "file" &&
                "flex items-center gap-2 px-2 py-1 text-sm text-muted-foreground",
            )}
            style={{ top: item.start }}
          >
            {entry.kind === "file" ? (
              <>
                <Icon name="File" className="size-4 shrink-0" />
                <span className="min-w-0 truncate" title={entry.name}>
                  {entry.name}
                </span>
              </>
            ) : (
              <button
                type="button"
                disabled={disabled}
                className="flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left text-sm hover:bg-muted disabled:pointer-events-none"
                onClick={() => onSelectDirectory(entry.path)}
              >
                <Icon
                  name="Folder"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="min-w-0 truncate" title={entry.name}>
                  {entry.name}
                </span>
                <Icon
                  name="ChevronRight"
                  className="ml-auto size-4 shrink-0 text-muted-foreground"
                />
              </button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
