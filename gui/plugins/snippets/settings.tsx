import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { search, type Snippet } from "./library.ts";
import type { Entry, Scope } from "./panels.tsx";
import type { View } from "./service.ts";
import { argumentFields, type ExpansionMode } from "./template.ts";

const EXPANSION_MODES: readonly { value: ExpansionMode; label: string }[] = [
  { value: "immediate", label: "Immediately" },
  { value: "keep", label: "After delimiter, keep it" },
  { value: "discard", label: "After delimiter, discard it" },
  { value: "off", label: "Off" },
];

const ROW_GRID =
  "grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_8.5rem_5.5rem] sm:items-center sm:gap-x-4";

function entryKey(entry: Entry): string {
  return `${entry.scope}:${entry.row.id}`;
}

function parseTagsInput(raw: string): string[] {
  return raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function findConflictingKeywords(entries: readonly Entry[]): Set<string> {
  const firstTextByKeyword = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const { row, scope } of entries) {
    if (scope !== "personal" || !row.keyword) continue;
    const seen = firstTextByKeyword.get(row.keyword);
    if (seen === undefined) firstTextByKeyword.set(row.keyword, row.text);
    else if (seen !== row.text) conflicts.add(row.keyword);
  }
  return conflicts;
}

function PreferenceRow({
  label,
  description,
  children,
}: {
  label: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-5">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-foreground">{label}</p>
        <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
          {description}
        </p>
      </div>
      <div className="shrink-0 sm:flex sm:justify-end">{children}</div>
    </div>
  );
}

interface SnippetEditorCardProps {
  entry: Entry | null;
  defaultScope: Scope;
  hasOrganization: boolean;
  busy: boolean;
  onSave: (argv: string[], scope: Scope) => Promise<boolean>;
  onDelete?: (entry: Entry) => Promise<boolean>;
  onCancel: () => void;
}

function SnippetEditorCard({
  entry,
  defaultScope,
  hasOrganization,
  busy,
  onSave,
  onDelete,
  onCancel,
}: SnippetEditorCardProps) {
  const row = entry?.row ?? null;
  const [name, setName] = useState(row?.name ?? "");
  const [keyword, setKeyword] = useState(row?.keyword ?? "");
  const [tags, setTags] = useState(row?.tags.join(", ") ?? "");
  const [text, setText] = useState(row?.text ?? "");
  const [scope, setScope] = useState<Scope>(entry?.scope ?? defaultScope);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  async function submit() {
    if (busy || !name.trim() || !text) return;
    const argv = [
      ...(row ? ["update", row.id, "--revision", row.revision] : ["create"]),
      "--name",
      name,
      "--text",
      text,
      "--keyword",
      keyword,
      "--tags",
      JSON.stringify(parseTagsInput(tags)),
    ];
    const ok = await onSave(argv, entry?.scope ?? scope);
    if (ok) onCancel();
  }

  return (
    <form
      className="space-y-3 rounded-lg border border-border bg-card/60 p-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        }
        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
          event.preventDefault();
          void submit();
        }
      }}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h4 className="text-xs font-semibold text-foreground">
            {row ? "Edit snippet" : "New snippet"}
          </h4>
          {entry?.scope === "organization" ? (
            <span className="rounded border border-border bg-surface-recessed px-1.5 py-0.5 text-2xs text-subtle-foreground">
              Organization
            </span>
          ) : null}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6 text-subtle-foreground hover:text-foreground"
          aria-label="Close editor"
          onClick={onCancel}
        >
          <Icon name="X" className="size-3.5" aria-hidden />
        </Button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="block space-y-1">
          <span className="text-xs font-medium text-subtle-foreground">
            Name
          </span>
          <Input
            autoFocus
            required
            maxLength={256}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="e.g. Minimal implementation"
            className="h-8 bg-background text-xs"
            disabled={busy}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-subtle-foreground">
            Keyword
          </span>
          <Input
            maxLength={128}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="e.g. .ok or !review"
            className="h-8 bg-background font-mono text-xs"
            disabled={busy}
          />
        </label>
      </div>

      <div
        className={cn(
          "grid grid-cols-1 gap-3",
          !row && hasOrganization && "sm:grid-cols-2",
        )}
      >
        <label className="block space-y-1">
          <span className="text-xs font-medium text-subtle-foreground">
            Tags
          </span>
          <Input
            value={tags}
            onChange={(event) => setTags(event.target.value)}
            placeholder="Optional, comma-separated"
            className="h-8 bg-background text-xs"
            disabled={busy}
          />
        </label>
        {!row && hasOrganization ? (
          <div className="space-y-1">
            <span className="block text-xs font-medium text-subtle-foreground">
              Library
            </span>
            <div className="inline-flex h-8 w-full items-center rounded-md border border-input bg-background p-0.5 text-xs">
              {(["personal", "organization"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={busy}
                  onClick={() => setScope(option)}
                  className={cn(
                    "h-full flex-1 cursor-pointer rounded-sm px-2.5 capitalize transition-colors",
                    scope === option
                      ? "bg-state-active font-medium text-foreground"
                      : "text-subtle-foreground hover:text-foreground",
                  )}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <label className="block space-y-1">
        <span className="text-xs font-medium text-subtle-foreground">
          Snippet text
        </span>
        <Textarea
          required
          rows={4}
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder='Text to insert… Supports {clipboard}, {cursor}, {date}, {argument name="..."}'
          className="resize-y bg-background font-mono text-xs"
          disabled={busy}
        />
        <span className="block text-2xs text-subtle-foreground/75">
          Placeholders: {"{clipboard}"}, {"{cursor}"}, {"{date}"}, {"{uuid}"},{" "}
          {'{argument name="..."}'}. Press ⌘/Ctrl+Enter to save.
        </span>
      </label>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div>
          {entry && onDelete ? (
            confirmingDelete ? (
              <div className="flex items-center gap-1.5">
                <span className="text-xs text-destructive">Delete?</span>
                <Button
                  type="button"
                  variant="destructive"
                  size="sm"
                  className="h-7 px-2.5 text-xs"
                  disabled={busy}
                  onClick={() => {
                    void onDelete(entry).then((ok) => {
                      if (ok) onCancel();
                    });
                  }}
                >
                  Confirm
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  disabled={busy}
                  onClick={() => setConfirmingDelete(false)}
                >
                  Keep
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
              >
                <Icon name="Trash2" className="size-3.5" aria-hidden />
                Delete
              </Button>
            )
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="submit"
            size="sm"
            className="h-7 text-xs"
            disabled={busy || !name.trim() || !text}
          >
            {row ? "Save changes" : "Create snippet"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function CopyArgumentsBar({
  row,
  library,
  busy,
  onSubmit,
  onCancel,
}: {
  row: Snippet;
  library: Snippet[];
  busy: boolean;
  onSubmit: (values: Record<string, string>) => Promise<void>;
  onCancel: () => void;
}) {
  const fields = useMemo(
    () => argumentFields(row.text, library),
    [row.text, library],
  );
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.name, field.initial])),
  );

  return (
    <form
      className="mt-2.5 flex flex-wrap items-end gap-2 rounded-md border border-border bg-background/70 p-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(values);
      }}
    >
      {fields.map((field, index) => (
        <label key={field.name} className="min-w-[9rem] flex-1 space-y-1">
          <span className="block text-2xs font-medium text-subtle-foreground">
            {field.name}
          </span>
          {field.choices.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-7 w-full justify-between bg-background px-2 text-xs"
                >
                  <span className="truncate">
                    {values[field.name] || "Choose…"}
                  </span>
                  <Icon
                    name="ChevronDown"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {field.choices.map((choice) => (
                  <DropdownMenuItem
                    key={choice}
                    className="text-xs"
                    onSelect={() =>
                      setValues((prev) => ({ ...prev, [field.name]: choice }))
                    }
                  >
                    {choice}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : (
            <Input
              autoFocus={index === 0}
              required
              value={values[field.name] ?? ""}
              onChange={(event) =>
                setValues((prev) => ({
                  ...prev,
                  [field.name]: event.target.value,
                }))
              }
              className="h-7 bg-background text-xs"
              disabled={busy}
            />
          )}
        </label>
      ))}
      <div className="flex items-center gap-1.5">
        <Button
          type="submit"
          size="sm"
          className="h-7 text-xs"
          disabled={
            busy || fields.some((field) => !(values[field.name] ?? "").trim())
          }
        >
          Copy
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 text-xs"
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

export interface SnippetsSettingsProps {
  view: View | null;
  entries: Entry[];
  library: Snippet[];
  busy: boolean;
  problem: string;
  notice: string;
  onDismissMessages: () => void;
  onCommand: (argv: string[], scope?: Scope) => Promise<boolean>;
  onCopy: (row: Snippet, values?: Record<string, string>) => Promise<boolean>;
}

export function SnippetsSettings({
  view,
  entries,
  library,
  busy,
  problem,
  notice,
  onDismissMessages,
  onCommand,
  onCopy,
}: SnippetsSettingsProps) {
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | Scope>("all");
  const [tagFilter, setTagFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [copyPromptKey, setCopyPromptKey] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importScope, setImportScope] = useState<Scope>("personal");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const copiedTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimer.current !== null) {
        window.clearTimeout(copiedTimer.current);
      }
    };
  }, []);

  const hasOrganization = Boolean(view?.organization);

  const allTags = useMemo(
    () =>
      [...new Set(entries.flatMap((entry) => entry.row.tags))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [entries],
  );

  const activeScopeFilter = hasOrganization ? scopeFilter : "all";
  const activeTagFilter = allTags.includes(tagFilter) ? tagFilter : "";

  const conflictingKeywords = useMemo(
    () => findConflictingKeywords(entries),
    [entries],
  );

  const filtered = useMemo(() => {
    const byScope =
      activeScopeFilter === "all"
        ? entries
        : entries.filter((entry) => entry.scope === activeScopeFilter);
    const owners = new Map(byScope.map((entry) => [entry.row, entry]));
    return search(
      byScope.map((entry) => entry.row),
      query,
    )
      .filter((row) => !activeTagFilter || row.tags.includes(activeTagFilter))
      .map((row) => owners.get(row)!);
  }, [entries, activeScopeFilter, query, activeTagFilter]);

  const sharedTeamIds = useMemo(
    () => new Set((view?.team ?? []).map((snippet) => snippet.id)),
    [view?.team],
  );

  if (!view) {
    return (
      <p
        className={cn(
          "text-xs",
          problem ? "text-destructive" : "text-muted-foreground",
        )}
      >
        {problem || "Loading snippets…"}
      </p>
    );
  }

  const hasFilters =
    query.trim().length > 0 ||
    activeScopeFilter !== "all" ||
    activeTagFilter.length > 0;

  const markCopied = (key: string) => {
    setCopiedKey(key);
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => {
      setCopiedKey((current) => (current === key ? null : current));
    }, 1500);
  };

  const refsFor = (scope: Scope) =>
    scope === "organization" ? (view?.team ?? []) : library;

  async function handleCopyClick(entry: Entry) {
    const key = entryKey(entry);
    let fieldsCount = 0;
    try {
      fieldsCount = argumentFields(entry.row.text, refsFor(entry.scope)).length;
    } catch {
      fieldsCount = 0;
    }
    if (fieldsCount > 0) {
      setCopyPromptKey((current) => (current === key ? null : key));
      return;
    }
    setCopyPromptKey(null);
    const ok = await onCopy(entry.row);
    if (ok) markCopied(key);
  }

  function startImport() {
    setCreating(false);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    if (hasOrganization) {
      setImportScope(
        activeScopeFilter === "organization" ? "organization" : "personal",
      );
      setImportOpen(true);
    } else {
      setImportScope("personal");
      fileInputRef.current?.click();
    }
  }

  async function handleImportFile(file: File | undefined) {
    if (!file) return;
    const data = await file.text();
    const ok = await onCommand(["import", "--data", data], importScope);
    if (ok) setImportOpen(false);
  }

  const currentModeLabel =
    EXPANSION_MODES.find((option) => option.value === view.mode)?.label ??
    view.mode;

  const defaultNewScope: Scope =
    hasOrganization && activeScopeFilter === "organization"
      ? "organization"
      : "personal";

  return (
    <div className="space-y-4">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        aria-label="Import Raycast JSON file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          void handleImportFile(file);
        }}
      />

      {entries.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[12rem] flex-1">
            <Icon
              name="Search"
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground"
              aria-hidden
            />
            <Input
              aria-label="Search snippets"
              placeholder="Search snippets…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-8 bg-surface-recessed pl-8 pr-7 text-xs"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-1.5 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-subtle-foreground hover:text-foreground"
              >
                <Icon name="X" className="size-3" aria-hidden />
              </button>
            ) : null}
          </div>

          {hasOrganization ? (
            <div
              role="group"
              aria-label="Filter by library"
              className="inline-flex h-8 items-center rounded-md border border-border bg-surface-recessed p-0.5 text-xs"
            >
              {(
                [
                  ["all", "All"],
                  ["personal", "Personal"],
                  ["organization", "Organization"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setScopeFilter(value)}
                  className={cn(
                    "h-full cursor-pointer rounded-sm px-2.5 transition-colors",
                    activeScopeFilter === value
                      ? "bg-state-active font-medium text-foreground"
                      : "text-subtle-foreground hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}

          {allTags.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 bg-surface-recessed px-2.5 text-xs"
                  aria-label="Filter by tag"
                >
                  <span className="max-w-28 truncate">
                    {activeTagFilter || "All tags"}
                  </span>
                  <Icon
                    name="ChevronDown"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="max-h-64 overflow-y-auto"
              >
                <DropdownMenuItem
                  className="text-xs"
                  onSelect={() => setTagFilter("")}
                >
                  All tags
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {allTags.map((tag) => (
                  <DropdownMenuItem
                    key={tag}
                    className="text-xs"
                    onSelect={() => setTagFilter(tag)}
                  >
                    {tag}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}

          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-8 gap-1.5 px-3 text-xs"
              disabled={busy}
              onClick={() => {
                onDismissMessages();
                setEditingKey(null);
                setConfirmDeleteKey(null);
                setCopyPromptKey(null);
                setImportOpen(false);
                setCreating(true);
              }}
            >
              <Icon name="Plus" className="size-3.5" aria-hidden />
              New snippet
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="icon"
                  className="size-8"
                  aria-label="Import or export snippets"
                  disabled={busy}
                >
                  <Icon name="MoreHorizontal" className="size-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-44">
                <DropdownMenuItem className="text-xs" onSelect={startImport}>
                  <Icon name="Download" className="size-3.5" aria-hidden />
                  Import Raycast JSON
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                {hasOrganization ? (
                  <>
                    <DropdownMenuItem
                      className="text-xs"
                      onSelect={() => void onCommand(["export"], "personal")}
                    >
                      <Icon
                        name="FolderExport"
                        className="size-3.5"
                        aria-hidden
                      />
                      Export personal JSON
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className="text-xs"
                      onSelect={() =>
                        void onCommand(["export"], "organization")
                      }
                    >
                      <Icon
                        name="FolderExport"
                        className="size-3.5"
                        aria-hidden
                      />
                      Export organization JSON
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem
                    className="text-xs"
                    onSelect={() => void onCommand(["export"], "personal")}
                  >
                    <Icon
                      name="FolderExport"
                      className="size-3.5"
                      aria-hidden
                    />
                    Export Raycast JSON
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      ) : null}

      {importOpen ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-recessed px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-subtle-foreground">
              Import Raycast JSON into
            </span>
            <div className="inline-flex h-7 items-center rounded-md border border-border bg-background p-0.5">
              {(["personal", "organization"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setImportScope(option)}
                  className={cn(
                    "h-full cursor-pointer rounded-sm px-2 capitalize transition-colors",
                    importScope === option
                      ? "bg-state-active font-medium text-foreground"
                      : "text-subtle-foreground hover:text-foreground",
                  )}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              className="h-7 text-xs"
              disabled={busy}
              onClick={() => fileInputRef.current?.click()}
            >
              Choose file
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 text-xs"
              onClick={() => setImportOpen(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {problem ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              name="AlertTriangle"
              className="size-3.5 shrink-0"
              aria-hidden
            />
            <span className="min-w-0 break-words">{problem}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss error"
            onClick={onDismissMessages}
            className="shrink-0 cursor-pointer rounded p-0.5 hover:bg-destructive/15"
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : null}

      {notice ? (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface-recessed px-3 py-2 text-xs text-foreground"
        >
          <div className="flex min-w-0 items-center gap-2">
            <Icon
              name="Check"
              className="size-3.5 shrink-0 text-success"
              aria-hidden
            />
            <span className="min-w-0 break-words">{notice}</span>
          </div>
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={onDismissMessages}
            className="shrink-0 cursor-pointer rounded p-0.5 text-subtle-foreground hover:text-foreground"
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </button>
        </div>
      ) : null}

      {view.problem ? (
        <p
          role="status"
          className="flex items-center gap-1.5 text-xs text-subtle-foreground"
        >
          <Icon name="Info" className="size-3.5 shrink-0" aria-hidden />
          <span>{view.problem}</span>
        </p>
      ) : null}

      {creating ? (
        <SnippetEditorCard
          key="new"
          entry={null}
          defaultScope={defaultNewScope}
          hasOrganization={hasOrganization}
          busy={busy}
          onSave={onCommand}
          onCancel={() => setCreating(false)}
        />
      ) : null}

      {creating && entries.length === 0 ? null : (
        <div className="overflow-hidden rounded-lg bg-surface-recessed">
          {filtered.length > 0 ? (
            <>
              <div
                className={cn(
                  ROW_GRID,
                  "hidden border-b border-border px-4 py-2 text-2xs uppercase tracking-wide text-subtle-foreground sm:grid",
                )}
              >
                <span>
                  Snippet
                  <span className="ml-1.5 normal-case tracking-normal text-subtle-foreground/70">
                    {hasFilters
                      ? `${filtered.length} of ${entries.length}`
                      : `${entries.length}`}
                  </span>
                </span>
                <span>Keyword</span>
                <span />
              </div>
              <div className="divide-y divide-border">
                {filtered.map((entry) => {
                  const { row } = entry;
                  const key = entryKey(entry);
                  const isEditing = editingKey === key;
                  const isConfirmingDelete = confirmDeleteKey === key;
                  const isPromptingCopy = copyPromptKey === key;
                  const isCopied = copiedKey === key;
                  const hasConflict =
                    entry.scope === "personal" &&
                    row.keyword.length > 0 &&
                    conflictingKeywords.has(row.keyword);
                  const canShare =
                    entry.scope === "personal" &&
                    hasOrganization &&
                    !sharedTeamIds.has(row.id);

                  if (isEditing) {
                    return (
                      <div key={key} className="p-3">
                        <SnippetEditorCard
                          key={row.revision}
                          entry={entry}
                          defaultScope={entry.scope}
                          hasOrganization={hasOrganization}
                          busy={busy}
                          onSave={onCommand}
                          onDelete={(target) =>
                            onCommand(
                              [
                                "delete",
                                target.row.id,
                                "--revision",
                                target.row.revision,
                              ],
                              target.scope,
                            )
                          }
                          onCancel={() => setEditingKey(null)}
                        />
                      </div>
                    );
                  }

                  const runRowAction = (actionName: string) =>
                    void onCommand(
                      [actionName, row.id, "--revision", row.revision],
                      entry.scope,
                    );

                  return (
                    <div key={key} className="px-4 py-2.5">
                      <div className={ROW_GRID}>
                        <button
                          type="button"
                          onClick={() => {
                            onDismissMessages();
                            setCreating(false);
                            setConfirmDeleteKey(null);
                            setCopyPromptKey(null);
                            setEditingKey(key);
                          }}
                          className="group min-w-0 cursor-pointer text-left"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            {row.pinned ? (
                              <Icon
                                name="Pin"
                                className="size-3 shrink-0 text-primary-text"
                                aria-label="Pinned"
                              />
                            ) : null}
                            <span className="truncate text-sm font-medium text-foreground group-hover:underline group-hover:underline-offset-2">
                              {row.name}
                            </span>
                            {entry.scope === "organization" ? (
                              <span className="shrink-0 rounded border border-border bg-card px-1.5 py-0 text-2xs text-subtle-foreground">
                                Organization
                              </span>
                            ) : null}
                            {row.tags.map((tag) => (
                              <span
                                key={tag}
                                className="shrink-0 rounded bg-muted/60 px-1.5 py-0 text-2xs text-subtle-foreground"
                              >
                                {tag}
                              </span>
                            ))}
                          </div>
                          <p className="mt-0.5 line-clamp-2 whitespace-pre-wrap break-words font-mono text-xs text-subtle-foreground">
                            {row.text}
                          </p>
                        </button>

                        <div className="flex min-w-0 items-center gap-1.5">
                          {row.keyword ? (
                            <>
                              <code className="truncate rounded border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-foreground">
                                {row.keyword}
                              </code>
                              {hasConflict ? (
                                <span className="shrink-0 text-2xs text-warning-text">
                                  duplicate
                                </span>
                              ) : null}
                            </>
                          ) : (
                            <span className="text-xs text-subtle-foreground/40">
                              —
                            </span>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center justify-end gap-0.5">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 text-subtle-foreground hover:text-foreground"
                            aria-label={`Copy ${row.name}`}
                            disabled={busy}
                            onClick={() => void handleCopyClick(entry)}
                          >
                            <Icon
                              name={isCopied ? "Check" : "Copy"}
                              className={cn(
                                "size-3.5",
                                isCopied && "text-success",
                              )}
                              aria-hidden
                            />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-7 text-subtle-foreground hover:text-foreground"
                            aria-label={`Edit ${row.name}`}
                            disabled={busy}
                            onClick={() => {
                              onDismissMessages();
                              setCreating(false);
                              setConfirmDeleteKey(null);
                              setCopyPromptKey(null);
                              setEditingKey(key);
                            }}
                          >
                            <Icon
                              name="Edit"
                              className="size-3.5"
                              aria-hidden
                            />
                          </Button>
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                className="size-7 text-subtle-foreground hover:text-foreground"
                                aria-label={`More actions for ${row.name}`}
                                disabled={busy}
                              >
                                <Icon
                                  name="MoreHorizontal"
                                  className="size-3.5"
                                  aria-hidden
                                />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent
                              align="end"
                              className="min-w-44"
                            >
                              <DropdownMenuItem
                                className="text-xs"
                                onSelect={() =>
                                  runRowAction(row.pinned ? "unpin" : "pin")
                                }
                              >
                                <Icon
                                  name={row.pinned ? "PinOff" : "Pin"}
                                  className="size-3.5"
                                  aria-hidden
                                />
                                {row.pinned ? "Unpin" : "Pin"}
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="text-xs"
                                onSelect={() => runRowAction("duplicate")}
                              >
                                <Icon
                                  name="Copy"
                                  className="size-3.5"
                                  aria-hidden
                                />
                                Duplicate
                              </DropdownMenuItem>
                              {canShare ? (
                                <DropdownMenuItem
                                  className="text-xs"
                                  onSelect={() => runRowAction("share")}
                                >
                                  <Icon
                                    name="UserRoundPlus"
                                    className="size-3.5"
                                    aria-hidden
                                  />
                                  Share with Organization
                                </DropdownMenuItem>
                              ) : null}
                              <DropdownMenuSeparator />
                              <DropdownMenuItem
                                className="text-xs text-destructive focus:bg-destructive/15 focus:text-destructive"
                                onSelect={() => {
                                  setCopyPromptKey(null);
                                  setConfirmDeleteKey(key);
                                }}
                              >
                                <Icon
                                  name="Trash2"
                                  className="size-3.5"
                                  aria-hidden
                                />
                                Delete
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>
                      </div>

                      {isPromptingCopy ? (
                        <CopyArgumentsBar
                          row={row}
                          library={refsFor(entry.scope)}
                          busy={busy}
                          onSubmit={async (values) => {
                            const ok = await onCopy(row, values);
                            if (ok) {
                              setCopyPromptKey(null);
                              markCopied(key);
                            }
                          }}
                          onCancel={() => setCopyPromptKey(null)}
                        />
                      ) : null}

                      {isConfirmingDelete ? (
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs">
                          <span className="text-destructive">
                            Delete &ldquo;{row.name}&rdquo;?
                          </span>
                          <div className="flex items-center gap-1.5">
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs"
                              disabled={busy}
                              onClick={() => setConfirmDeleteKey(null)}
                            >
                              Cancel
                            </Button>
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              className="h-7 text-xs"
                              disabled={busy}
                              onClick={() => {
                                void onCommand(
                                  [
                                    "delete",
                                    row.id,
                                    "--revision",
                                    row.revision,
                                  ],
                                  entry.scope,
                                ).then((ok) => {
                                  if (ok) setConfirmDeleteKey(null);
                                });
                              }}
                            >
                              Delete
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          ) : entries.length === 0 ? (
            <div className="px-4 py-8 text-center">
              <p className="text-sm font-medium text-foreground">
                No snippets yet
              </p>
              <p className="mx-auto mt-1 max-w-md text-xs text-subtle-foreground">
                Save reusable prompts and shortcuts to expand them as you type
                in chat, or import your Raycast snippets JSON.
              </p>
              <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={busy}
                  onClick={() => {
                    onDismissMessages();
                    setCreating(true);
                  }}
                >
                  <Icon name="Plus" className="size-3.5" aria-hidden />
                  New snippet
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs"
                  disabled={busy}
                  onClick={startImport}
                >
                  <Icon name="Download" className="size-3.5" aria-hidden />
                  Import Raycast JSON
                </Button>
              </div>
            </div>
          ) : (
            <div className="px-4 py-6 text-center">
              <p className="text-xs text-subtle-foreground">
                No snippets match your current filter.
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="mt-2 h-7 text-xs"
                onClick={() => {
                  setQuery("");
                  setScopeFilter("all");
                  setTagFilter("");
                }}
              >
                Clear filters
              </Button>
            </div>
          )}
        </div>
      )}

      <div className="space-y-2 pt-1">
        <h3 className="text-xs font-medium text-subtle-foreground">
          Behavior &amp; sync
        </h3>
        <div className="divide-y divide-border overflow-hidden rounded-lg bg-surface-recessed">
          <PreferenceRow
            label="Expand keywords"
            description="Choose when typing a snippet keyword in chat expands it."
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label="Expand keywords"
                  className="h-7 min-w-44 justify-between border-border/60 bg-card px-2.5 text-xs"
                >
                  <span className="truncate">{currentModeLabel}</span>
                  <Icon
                    name="ChevronDown"
                    className="size-3.5 text-muted-foreground"
                    aria-hidden
                  />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {EXPANSION_MODES.map((option) => (
                  <DropdownMenuItem
                    key={option.value}
                    className="text-xs"
                    onSelect={() =>
                      void onCommand(["settings", "--mode", option.value])
                    }
                  >
                    {option.label}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </PreferenceRow>

          <PreferenceRow
            label="Expand within words"
            description="Expand keywords even when typed right after letters or numbers."
          >
            <Switch
              aria-label="Expand within words"
              checked={view.withinWords}
              disabled={busy}
              onCheckedChange={(checked) =>
                void onCommand(["settings", "--within-words", String(checked)])
              }
            />
          </PreferenceRow>

          <PreferenceRow
            label="Sync personal snippets"
            description={
              view.owner === "device"
                ? "Sign in to sync personal snippets across devices and Cloud threads."
                : "Use your personal snippets across devices and from Cloud agents."
            }
          >
            <Switch
              aria-label="Sync personal snippets"
              checked={view.sync}
              disabled={busy || view.owner === "device"}
              onCheckedChange={(checked) =>
                void onCommand(["sync", checked ? "on" : "off"])
              }
            />
          </PreferenceRow>

          <PreferenceRow
            label="Chat clipboard history"
            description="Remember the last 20 clipboard items from Cloudroom chats in this session for {clipboard offset=N}."
          >
            <Switch
              aria-label="Chat clipboard history"
              checked={view.clipboardHistory}
              disabled={busy}
              onCheckedChange={(checked) =>
                void onCommand([
                  "settings",
                  "--remember-clipboard",
                  String(checked),
                ])
              }
            />
          </PreferenceRow>
        </div>
      </div>
    </div>
  );
}
