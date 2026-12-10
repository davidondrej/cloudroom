// Fullscreen learnings viewer & editor inside the Director modal (Option 1 — Fullscreen Rule Stream).
import { useEffect, useMemo, useRef, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import type { Lesson } from "./learn.js";
import { Tile, type LessonCreate, type LessonUpdate, type View } from "./parts.js";

/** Quiet monochrome switch for individual learning rows (never neon accent). */
const QUIET_SWITCH =
  "data-[state=checked]:border-transparent data-[state=checked]:bg-foreground/28 [&>span[data-state=checked]]:bg-foreground data-[state=unchecked]:bg-state-active [&>span[data-state=unchecked]]:bg-muted-foreground/65";

const FULLSCREEN_BASE = "max-w-[calc(100vw-40px)] flex-col md:overflow-hidden max-md:h-[85dvh] max-md:max-h-[85dvh] max-md:overflow-hidden max-md:p-0";
// The macOS app draws its window buttons over the page's top-left corner, so the
// dialog starts 48px down (below them) instead of 20px; the bottom gap stays 20px.
const isMacosDesktop = () => {
  if (typeof window === "undefined") return false;
  return (window as { roomDesktop?: { platform?: unknown } }).roomDesktop?.platform === "macos";
};
export const FULLSCREEN_DIALOG = isMacosDesktop()
  ? `${FULLSCREEN_BASE} md:mt-[14px] md:h-[calc(100dvh-68px)] md:max-h-[calc(100dvh-68px)]`
  : `${FULLSCREEN_BASE} md:h-[calc(100dvh-40px)] md:max-h-[calc(100dvh-40px)]`;

export function lessonsCount(lessons: readonly Lesson[] | undefined): string {
  const total = lessons?.length ?? 0;
  const active = lessons?.filter((l) => !l.disabled).length ?? 0;
  return active === total ? String(total) : `${active}/${total}`;
}

type Filter = "all" | "active" | "off" | "auto" | "general" | "project" | "thread";

export interface DirectorLearningsViewProps {
  view: View;
  onBack(): void;
  backLabel?: string;
  onUpdate(patch: LessonUpdate): Promise<boolean>;
  onAdd(input: LessonCreate): Promise<boolean>;
  onForget(id: string): Promise<boolean>;
  onScan(): void;
  busy: boolean;
  error: string | null;
  cancelInlineRef?: { current: (() => void) | null };
}

const ruleText = (l: Lesson) => l.meaning.trim() || l.words.trim();
const formatDate = (iso: string) => {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  return d.toLocaleDateString([], d.getFullYear() === new Date().getFullYear() ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "2-digit" });
};

/** Inline editor used for both adding a new rule (`lesson` omitted) and editing an existing one. */
function RuleEditor({
  lesson,
  projects,
  onSubmit,
  onDelete,
  onCancel,
}: {
  lesson?: Lesson;
  projects: readonly string[];
  onSubmit(next: { text: string; scope: Lesson["scope"]; target: string | null; textChanged: boolean; scopeChanged: boolean }): Promise<boolean>;
  onDelete?(): void;
  onCancel(): void;
}) {
  const initialText = lesson ? ruleText(lesson) : "";
  const [draft, setDraft] = useState(initialText);
  const [scope, setScope] = useState<Lesson["scope"]>(lesson?.scope ?? "general");
  const [target, setTarget] = useState<string | null>(lesson?.target ?? null);
  const [saving, setSaving] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const trimmed = draft.trim();
  const textChanged = trimmed !== initialText;
  const scopeChanged = lesson ? scope !== lesson.scope || (scope !== "general" && target !== lesson.target) : true;
  const valid = Boolean(trimmed) && (scope === "general" || Boolean(target));
  const submit = async () => {
    if (!valid || saving) return;
    if (lesson && !textChanged && !scopeChanged) return onCancel();
    setSaving(true);
    const ok = await onSubmit({ text: trimmed, scope, target: scope === "general" ? null : target, textChanged, scopeChanged });
    setSaving(false);
    if (ok) onCancel();
  };

  const chip = (on: boolean, label: string, pick: () => void) => (
    <button
      key={label}
      type="button"
      aria-pressed={on}
      onClick={pick}
      className={`h-6 cursor-pointer rounded-full px-2.5 text-[12px] transition-colors ${on ? "bg-foreground font-medium text-background" : "bg-state-hover text-muted-foreground hover:bg-state-active hover:text-foreground"}`}
    >
      {label}
    </button>
  );

  const separateQuote = lesson && lesson.meaning.trim() && lesson.words.trim() && lesson.words.trim() !== lesson.meaning.trim();
  const scopeProjects = lesson?.scope === "project" && lesson.target && !projects.includes(lesson.target) ? [lesson.target, ...projects] : projects;

  return (
    <div className={lesson ? "my-2 space-y-3 rounded-xl bg-state-hover/70 px-4 py-3.5" : "mb-4 space-y-3 rounded-xl border border-border/60 bg-state-hover/50 p-4"}>
      <Textarea
        ref={ref}
        rows={2}
        maxLength={1000}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") { e.preventDefault(); onCancel(); }
          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); }
        }}
        placeholder={lesson ? undefined : "Write one clear rule for the Director (e.g. Ask before pushing to main)…"}
        className="resize-none rounded-lg border-0 bg-background/60 text-[13.5px] leading-relaxed shadow-none focus-visible:ring-1 focus-visible:ring-border"
      />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {chip(scope === "general", "Always", () => { setScope("general"); setTarget(null); })}
          {scopeProjects.map((name) => chip(scope === "project" && target === name, name, () => { setScope("project"); setTarget(name); }))}
          {lesson?.scope === "thread" && lesson.target ? chip(scope === "thread", "One thread", () => { setScope("thread"); setTarget(lesson.target); }) : null}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {onDelete ? (
            <button type="button" onClick={onDelete} disabled={saving} className="h-7 cursor-pointer rounded-lg px-2 text-[12px] text-muted-foreground hover:bg-destructive/15 hover:text-destructive">
              Delete
            </button>
          ) : null}
          <button type="button" onClick={onCancel} disabled={saving} className="h-7 cursor-pointer rounded-lg px-2.5 text-[12.5px] text-muted-foreground hover:bg-state-active hover:text-foreground">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={saving || !valid}
            className="h-7 cursor-pointer rounded-lg bg-foreground px-3 text-[12.5px] font-medium text-background transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-40"
          >
            {saving ? (lesson ? "Saving…" : "Adding…") : lesson ? "Save" : "Add rule"}
          </button>
        </div>
      </div>
      {separateQuote ? <p className="border-l-2 border-border/70 pl-3 text-xs leading-relaxed text-subtle-foreground">said “{lesson.words}”</p> : null}
    </div>
  );
}

export function DirectorLearningsView({ view, onBack, backLabel = "Settings", onUpdate, onAdd, onForget, onScan, busy, error, cancelInlineRef }: DirectorLearningsViewProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const deleteRef = useRef<{ id: string; timer: number } | null>(null);
  const forgetRef = useRef(onForget);
  forgetRef.current = onForget;

  const flushDelete = (clearState = true) => {
    const cur = deleteRef.current;
    if (!cur) return;
    window.clearTimeout(cur.timer);
    deleteRef.current = null;
    if (clearState) setPendingDeleteId(null);
    void forgetRef.current(cur.id);
  };
  const scheduleDelete = (id: string) => {
    flushDelete();
    setEditingId((cur) => (cur === id ? null : cur));
    setPendingDeleteId(id);
    deleteRef.current = { id, timer: window.setTimeout(flushDelete, 5_000) };
  };
  const undoDelete = () => {
    if (deleteRef.current) window.clearTimeout(deleteRef.current.timer);
    deleteRef.current = null;
    setPendingDeleteId(null);
  };
  useEffect(() => () => flushDelete(false), []);

  const canManage = view.config.learning && view.learned !== null;
  const lessons = useMemo(
    () => [...(view.learned?.lessons ?? [])].filter((l) => l.id !== pendingDeleteId).reverse(),
    [view.learned?.lessons, pendingDeleteId],
  );
  const projects = useMemo(
    () => [...new Set([...view.projects.map((p) => p.name.trim()).filter(Boolean), ...lessons.filter((l) => l.scope === "project" && l.target).map((l) => l.target!)])],
    [view.projects, lessons],
  );
  const counts = useMemo(
    () => ({
      all: lessons.length,
      active: lessons.filter((l) => !l.disabled).length,
      off: lessons.filter((l) => l.disabled).length,
      auto: lessons.filter((l) => l.auto).length,
      general: lessons.filter((l) => l.scope === "general").length,
      project: lessons.filter((l) => l.scope === "project").length,
      thread: lessons.filter((l) => l.scope === "thread").length,
    }),
    [lessons],
  );
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return lessons.filter((l) => {
      if (filter === "active" && l.disabled) return false;
      if (filter === "off" && !l.disabled) return false;
      if (filter === "auto" && !l.auto) return false;
      if ((filter === "general" || filter === "project" || filter === "thread") && l.scope !== filter) return false;
      return !q || l.meaning.toLowerCase().includes(q) || l.words.toLowerCase().includes(q) || (l.target?.toLowerCase().includes(q) ?? false);
    });
  }, [lessons, filter, query]);

  useEffect(() => {
    if (!cancelInlineRef) return;
    cancelInlineRef.current = adding ? () => setAdding(false) : editingId !== null ? () => setEditingId(null) : null;
    return () => { cancelInlineRef.current = null; };
  }, [adding, editingId, cancelInlineRef]);

  const tabs: Array<[Filter, string, number]> = [
    ["all", "All", counts.all],
    ["active", "Active", counts.active],
    ["off", "Off", counts.off],
    ...(counts.auto > 0 || filter === "auto" ? ([["auto", "Auto", counts.auto]] as Array<[Filter, string, number]>) : []),
    ["general", "Always", counts.general],
    ["project", "Projects", counts.project],
    ...(counts.thread > 0 || filter === "thread" ? ([["thread", "Threads", counts.thread]] as Array<[Filter, string, number]>) : []),
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-border/50 px-7 py-4 max-md:px-4">
        <button type="button" onClick={onBack} className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground">
          <Icon name="ArrowLeft" className="size-3.5" />
          <span>{backLabel}</span>
        </button>
        <span className="h-4 w-px bg-border/60 max-md:hidden" aria-hidden="true" />
        <div className="flex min-w-0 items-center gap-2.5">
          <Tile icon={view.config.icon} color={view.config.color} size={24} />
          <DialogTitle className="truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground">What Director learned</DialogTitle>
          <DialogDescription className="sr-only">View, pause, edit, add, or delete the rules the Director follows.</DialogDescription>
          {canManage && lessons.length > 0 ? (
            <span className="shrink-0 text-xs tabular-nums text-subtle-foreground max-sm:hidden" title={lessons.length >= 100 ? "At 100-rule limit — adding a new rule drops the oldest" : undefined}>
              {counts.active} active · {lessons.length >= 90 ? `${lessons.length}/100` : `${lessons.length} total`}
            </span>
          ) : null}
        </div>
        {canManage ? (
          <div className="ml-auto flex items-center gap-2 max-md:w-full">
            <div className="relative flex items-center max-md:flex-1">
              <Icon name="Search" className="pointer-events-none absolute left-2.5 size-3.5 text-subtle-foreground" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search learnings…"
                aria-label="Search learnings"
                className="h-8 w-56 rounded-lg bg-state-hover pl-8 pr-7 text-[13px] text-foreground outline-none placeholder:text-subtle-foreground focus:bg-state-active max-md:w-full"
              />
              {query ? (
                <button type="button" aria-label="Clear search" onClick={() => setQuery("")} className="absolute right-1.5 flex size-5 cursor-pointer items-center justify-center rounded text-subtle-foreground hover:text-foreground">
                  <Icon name="X" className="size-3" />
                </button>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => { setEditingId(null); setAdding((open) => !open); }}
              className={`inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors ${adding ? "bg-foreground text-background" : "bg-state-hover text-foreground hover:bg-state-active"}`}
            >
              <Icon name="Plus" className="size-3.5" />
              <span>Add rule</span>
            </button>
          </div>
        ) : null}
      </div>

      {canManage ? (
        <div className="flex shrink-0 items-center justify-between gap-4 border-b border-border/40 px-7 py-2 max-md:px-4">
          <div className="flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {tabs.map(([id, label, count]) => (
              <button
                key={id}
                type="button"
                aria-pressed={filter === id}
                onClick={() => setFilter(id)}
                className={`inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-[12.5px] transition-colors ${filter === id ? "bg-state-active font-medium text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground"}`}
              >
                <span>{label}</span>
                <span className={`tabular-nums text-[11px] ${filter === id ? "text-muted-foreground" : "text-subtle-foreground"}`}>{count}</span>
              </button>
            ))}
          </div>
          {error ? <span className="truncate text-xs text-destructive" role="alert">{error}</span> : null}
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-5 max-md:px-4">
        <div className="mx-auto w-full max-w-[840px]">
          {!canManage ? (
            <p className="py-16 text-center text-sm text-muted-foreground">
              {view.config.learning ? "Sign in to Cloudroom to view and edit learnings." : "Turn Learning back on in Settings to manage rules."}
            </p>
          ) : (
            <>
              {adding ? (
                <RuleEditor
                  projects={projects}
                  onSubmit={({ text, scope, target }) => onAdd({ scope: scope === "project" ? "project" : "general", target: scope === "project" ? target : null, words: text })}
                  onCancel={() => setAdding(false)}
                />
              ) : null}

              {lessons.length === 0 && !adding ? (
                <div className="py-16 text-center">
                  <p className="text-sm font-medium text-foreground">No learnings yet</p>
                  <p className="mt-1.5 text-xs text-muted-foreground">Correct the Director in its thread, scan past threads, or add a rule manually.</p>
                  <div className="mt-4 flex items-center justify-center gap-2">
                    <button type="button" disabled={busy} onClick={onScan} className="h-8 cursor-pointer rounded-lg bg-state-hover px-3.5 text-[13px] font-medium text-foreground hover:bg-state-active disabled:cursor-default disabled:opacity-50">
                      Scan threads
                    </button>
                    <button type="button" onClick={() => setAdding(true)} className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-[13px] font-medium text-background hover:opacity-90">
                      <Icon name="Plus" className="size-3.5" />
                      <span>Add rule</span>
                    </button>
                  </div>
                </div>
              ) : filtered.length === 0 ? (
                <div className="py-14 text-center">
                  <p className="text-sm text-muted-foreground">No learnings match your filter.</p>
                  <button type="button" onClick={() => { setFilter("all"); setQuery(""); }} className="mt-3 h-7 cursor-pointer rounded-lg bg-state-hover px-3 text-xs font-medium text-foreground hover:bg-state-active">
                    Clear filters
                  </button>
                </div>
              ) : (
                <div className="divide-y divide-border/45">
                  {filtered.map((lesson) =>
                    editingId === lesson.id ? (
                      <RuleEditor
                        key={lesson.id}
                        lesson={lesson}
                        projects={projects}
                        onSubmit={({ text, scope, target, textChanged, scopeChanged }) =>
                          onUpdate({
                            id: lesson.id,
                            ...(scopeChanged ? { scope, target } : {}),
                            // Rewriting the rule replaces words cleanly so no stale quote contradicts it.
                            ...(textChanged ? { words: text, meaning: "" } : {}),
                          })
                        }
                        onDelete={() => scheduleDelete(lesson.id)}
                        onCancel={() => setEditingId(null)}
                      />
                    ) : (
                      <div key={lesson.id} className={`group flex items-start gap-3.5 py-3.5 transition-opacity ${lesson.disabled ? "opacity-45" : ""}`}>
                        <Switch
                          checked={!lesson.disabled}
                          onCheckedChange={(on) => void onUpdate({ id: lesson.id, disabled: !on })}
                          aria-label={lesson.disabled ? "Enable learning" : "Pause learning"}
                          className={`mt-0.5 shrink-0 ${QUIET_SWITCH}`}
                        />
                        <span className="w-[50px] shrink-0 pt-0.5 font-mono text-[11px] tabular-nums text-subtle-foreground max-sm:hidden">{formatDate(lesson.at)}</span>
                        <p
                          onDoubleClick={() => { setAdding(false); setEditingId(lesson.id); }}
                          className={`min-w-0 flex-1 text-[13.5px] leading-relaxed text-foreground ${lesson.disabled ? "line-through decoration-muted-foreground/50" : ""}`}
                        >
                          {ruleText(lesson)}
                        </p>
                        <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                          {lesson.disabled ? <span className="rounded-full bg-state-active px-2 py-0.5 text-[11px] text-muted-foreground">Off</span> : null}
                          {lesson.auto ? <span className="rounded-full bg-state-active px-2 py-0.5 text-[11px] text-muted-foreground" title="The Director saved this from your messages">Auto</span> : null}
                          {lesson.scope === "general" ? (
                            <span className="px-1 text-[11.5px] text-subtle-foreground">always</span>
                          ) : lesson.scope === "project" ? (
                            <span className="max-w-[140px] truncate rounded-md bg-state-hover px-2 py-0.5 text-[11px] text-muted-foreground" title={lesson.target ?? undefined}>{lesson.target}</span>
                          ) : (
                            <span className="font-mono text-[11px] text-subtle-foreground" title={lesson.target ?? undefined}>@thread</span>
                          )}
                          <button type="button" aria-label="Edit learning" onClick={() => { setAdding(false); setEditingId(lesson.id); }} className="flex size-7 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground">
                            <Icon name="Edit" className="size-3.5" />
                          </button>
                          <button type="button" aria-label="Delete learning" onClick={() => scheduleDelete(lesson.id)} className="flex size-7 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-colors hover:bg-destructive/15 hover:text-destructive">
                            <Icon name="Trash2" className="size-3.5" />
                          </button>
                        </div>
                      </div>
                    ),
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
      {pendingDeleteId ? (
        <div className="shrink-0 border-t border-border/40 px-7 py-2.5 max-md:px-4">
          <div className="mx-auto flex max-w-[840px] items-center justify-between gap-3 text-[13px]">
            <span className="text-muted-foreground">Rule deleted</span>
            <button type="button" onClick={undoDelete} className="h-7 shrink-0 cursor-pointer rounded-lg bg-foreground px-3 text-[12.5px] font-medium text-background hover:opacity-90">
              Undo
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Standalone fullscreen dialog hosting `DirectorLearningsView` (used from Settings → Plugins → Director). */
export function LearningsDialog({ onClose, ...props }: Omit<DirectorLearningsViewProps, "onBack" | "backLabel" | "cancelInlineRef"> & { onClose(): void }) {
  const cancelInlineRef = useRef<(() => void) | null>(null);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        hideCloseButton
        onPointerDownOutside={(e) => { if (cancelInlineRef.current) e.preventDefault(); }}
        onEscapeKeyDown={(e) => { if (cancelInlineRef.current) { e.preventDefault(); cancelInlineRef.current(); } }}
        className={`flex gap-0 border-0 bg-composer p-0 shadow-message sm:rounded-2xl ${FULLSCREEN_DIALOG}`}
      >
        <DirectorLearningsView {...props} backLabel="Close" onBack={onClose} cancelInlineRef={cancelInlineRef} />
      </DialogContent>
    </Dialog>
  );
}
