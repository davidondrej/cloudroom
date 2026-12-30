import { useId, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import { CODEX_CONTEXT_WINDOW_DEFAULT, CODEX_CONTEXT_WINDOW_PRESETS, CODEX_CONTEXT_WINDOW_USABLE_RATIO, type ContextCategory, type ContextSnapshot } from "@cloudroom/domain";
import type { ThreadContextWindowUsage } from "@cloudroom/server-contract";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { useHoverPopover } from "@/components/ui/hooks/use-hover-popover.js";
import { calculateContextWindowUsagePercent, estimateContextTurnsLeft, formatCompactTokenCount, lastTurnContextTokens } from "../model/context-usage.js";

/** Quick switch for the global Codex context window from Settings → Limits. */
export interface CodexWindowControl {
  /** Raw window override, or null for each model's default. */
  value: number | null;
  /** Says which threads the choice reaches, and when. */
  hint: string;
  disabled?: boolean;
  onChange: (next: number | null) => void;
}

/** The two ways out of a full context. A missing handler hides its button. */
export interface ThreadContextWindowActions {
  /** Codex threads only. */
  codexWindow?: CodexWindowControl | undefined;
  onCompact?: (() => void) | undefined;
  onFreshThread?: (() => void) | undefined;
  pending?: "compact" | "fresh" | null;
  /** The agent is mid-turn: a fresh thread waits for it, compaction queues behind it. */
  working?: boolean;
}

const TOTAL_DOTS = 100;
const PALETTE = ["var(--ansi-4)", "var(--ansi-1)", "var(--ansi-3)", "var(--ansi-5)", "var(--ansi-6)", "var(--ansi-2)", "var(--ansi-8)"];

/** Amber from 75%, red from 90%. Below that the meter stays neutral. */
const usageTone = (pct: number) => (pct >= 90 ? "text-destructive" : pct >= 75 ? "text-warning-text" : null);

function remainingCaption(usage: ThreadContextWindowUsage): string {
  if (usage.usedTokens >= usage.modelContextWindow) return "Context is full";
  const turns = estimateContextTurnsLeft(usage);
  if (turns === null) return `${formatCompactTokenCount(usage.modelContextWindow - usage.usedTokens)} left`;
  return turns < 1 ? "less than 1 turn left" : `about ${turns} ${turns === 1 ? "turn" : "turns"} left`;
}

function SmoothReveal({ open, id, children }: { open: boolean; id: string; children: ReactNode }) {
  return (
    <div id={id} aria-hidden={!open} inert={!open} className={cn("grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none", open ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0")}>
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

function BreakdownRow({ category, swatch, capacity }: { category: ContextCategory; swatch: string; capacity: number }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const hasEntries = category.entries.length > 0;
  const counted = category.kind !== "deferred";
  const title = counted ? category.label : category.label.replace(/\s*\(deferred\)$/i, "");
  const rowCls = cn("flex w-full items-center gap-2 py-1.5 text-xs max-md:text-sm", category.kind === "used" ? "text-foreground" : "text-muted-foreground");
  const inner = (
    <>
      <span aria-hidden="true" className={cn("size-3 shrink-0 rounded-[3px]", (category.kind === "free" || category.kind === "reserved") && "border border-border")} style={{ backgroundColor: category.kind === "used" ? swatch : "var(--border)" }} />
      <span className="min-w-0 flex-1 text-left">{title}</span>
      <span className="flex shrink-0 items-baseline gap-2 tabular-nums @max-[20rem]/context-window:flex-col @max-[20rem]/context-window:items-end @max-[20rem]/context-window:gap-0">
        <span>{category.tokens.toLocaleString("en-US")}</span>
        {counted ? <span className="w-12 text-right text-xs text-muted-foreground">{((category.tokens / capacity) * 100).toFixed(1)}%</span> : null}
      </span>
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true" data-icon-root="" className={cn("size-3 shrink-0 text-muted-foreground transition-transform duration-200 ease-out motion-reduce:transition-none", open && "rotate-90", !hasEntries && "invisible")}>
        <path d="m6 4 4 4-4 4" />
      </svg>
    </>
  );

  return (
    <div>
      {hasEntries ? (
        <button type="button" className={cn(rowCls, "cursor-pointer rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring")} aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((v) => !v)}>
          {inner}
        </button>
      ) : (
        <div className={rowCls}>{inner}</div>
      )}
      {hasEntries ? (
        <SmoothReveal id={panelId} open={open}>
          <div className={cn("space-y-1 pb-2 pl-5 pr-5 text-xs text-muted-foreground max-md:text-sm", counted && "pr-[4.75rem] @max-[20rem]/context-window:pr-5")}>
            {category.entries.map((entry) => (
              <div key={entry.id} className="flex items-baseline gap-3">
                <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">{entry.label}</span>
                <span className="shrink-0 tabular-nums">{entry.tokens.toLocaleString("en-US")}</span>
              </div>
            ))}
          </div>
        </SmoothReveal>
      ) : null}
    </div>
  );
}

function ContextBreakdown({ details, capacity }: { details: Pick<ContextSnapshot, "categories">; capacity: number }) {
  const used = details.categories.filter((c) => c.kind === "used");
  const unused = details.categories.filter((c) => c.kind === "free" || c.kind === "reserved");
  const deferred = details.categories.filter((c) => c.kind === "deferred");
  return (
    <div className="mt-2">
      <div className="mx-2 border-t border-border-hairline max-md:mx-4" />
      <div className="max-h-[min(32rem,55dvh)] overflow-y-auto overscroll-contain">
        <div className="px-2 pt-2 max-md:px-4">
          <h3 className="pb-1 text-xs font-medium text-muted-foreground">In context</h3>
          {used.map((cat, i) => <BreakdownRow key={cat.id} category={cat} capacity={capacity} swatch={PALETTE[i % PALETTE.length]!} />)}
          {unused.length > 0 ? (
            <div className="mt-1 border-t border-border-hairline pt-1">
              {unused.map((cat) => <BreakdownRow key={cat.id} category={cat} capacity={capacity} swatch="var(--muted-foreground)" />)}
            </div>
          ) : null}
          {deferred.length > 0 ? (
            <section className="mt-2 border-t border-border-hairline pt-2">
              <h3 className="text-xs font-medium text-muted-foreground">Available on demand</h3>
              <p className="mb-1 mt-1 text-xs text-muted-foreground">Loaded when needed. Excluded from current usage.</p>
              {deferred.map((cat) => <BreakdownRow key={cat.id} category={cat} capacity={capacity} swatch="var(--muted-foreground)" />)}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ActionRowButton({ icon, label, description, pendingLabel, pending, disabled, onClick, onHover }: {
  icon: "CircleArrowShrink" | "MessageSquarePlus";
  label: string;
  description: string;
  pendingLabel: string;
  pending: boolean;
  disabled: boolean;
  onClick: () => void;
  onHover: (active: boolean) => void;
}) {
  const ready = !disabled && !pending;
  return (
    <button
      type="button" disabled={!ready} aria-busy={pending}
      onClick={() => { onHover(false); onClick(); }}
      onMouseEnter={() => { if (ready) onHover(true); }} onMouseLeave={() => onHover(false)}
      onFocus={() => { if (ready) onHover(true); }} onBlur={() => onHover(false)}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-200 ease-out hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent motion-reduce:transition-none"
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06] text-foreground transition-colors duration-200 ease-out group-hover:bg-foreground/[0.11] group-focus-visible:bg-foreground/[0.11] group-disabled:bg-foreground/[0.06] motion-reduce:transition-none">
        <Icon name={pending ? "Spinner" : icon} className={cn("size-3.5", pending && "animate-spin")} aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-medium text-foreground">{pending ? pendingLabel : label}</span>
        <span className="block text-[11px] leading-snug text-muted-foreground">{description}</span>
      </span>
      <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground/70 transition-[transform,color] duration-200 ease-out group-hover:translate-x-0.5 group-hover:text-foreground group-focus-visible:translate-x-0.5 group-focus-visible:text-foreground group-disabled:translate-x-0 group-disabled:text-muted-foreground/50 motion-reduce:transition-none" aria-hidden />
    </button>
  );
}

export function ThreadContextWindowCard({ usage, note, actions, className }: {
  usage: ThreadContextWindowUsage;
  note?: string | undefined;
  actions?: ThreadContextWindowActions | undefined;
  className?: string;
}) {
  const details = usage.snapshot?.categories.length ? usage.snapshot : undefined;
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState<"compact" | "fresh" | null>(null);
  const detailsId = useId();

  const pct = calculateContextWindowUsagePercent(usage);
  const usedDots = Math.min(Math.max(pct, 0), TOTAL_DOTS);
  const tone = usageTone(pct);
  const deltaDots = Math.min(usedDots, Math.round((lastTurnContextTokens(usage) / usage.modelContextWindow) * TOTAL_DOTS));
  const compactTokens = usage.snapshot?.autoCompactAtTokens ?? null;
  const compactPct = compactTokens !== null && usage.modelContextWindow > 0 ? Math.min(Math.max(Math.round((compactTokens / usage.modelContextWindow) * 100), 1), TOTAL_DOTS) : null;
  const compactDot = compactPct !== null ? compactPct - 1 : null;

  const showDetails = details !== undefined && expanded;
  const usedCats = showDetails ? details.categories.filter((c) => c.kind === "used") : [];
  // One dot is 1% of the window: it takes the colour of the category at its middle.
  const dotSwatch = (dot: number) => {
    const mid = ((dot + 0.5) / TOTAL_DOTS) * usage.modelContextWindow;
    let sum = 0;
    const idx = usedCats.findIndex((c) => { sum += c.tokens; return mid <= sum; });
    return PALETTE[(idx === -1 ? usedCats.length - 1 : idx) % PALETTE.length];
  };

  const ratioText = `${formatCompactTokenCount(usage.usedTokens)} / ${formatCompactTokenCount(usage.modelContextWindow)}`;
  const pending = actions?.pending ?? null;
  const compactTarget = Math.min(20, Math.max(1, Math.floor(usedDots * 0.35)));
  const preview =
    showDetails || pending !== null || usedDots === 0 ? null
    : hovered === "compact" && usedDots <= compactTarget ? null
    : hovered === "fresh" && actions?.working === true ? null
    : hovered;

  const codex = actions?.codexWindow;
  const codexLabel = codex?.value == null ? "Default" : formatCompactTokenCount(codex.value * CODEX_CONTEXT_WINDOW_USABLE_RATIO);
  const codexChoices: Array<{ raw: number | null; label: string }> = [{ raw: null, label: "Default" }, ...CODEX_CONTEXT_WINDOW_PRESETS];
  // A custom size from Settings is its own choice, unless it reads the same as a preset.
  if (codex && !codexChoices.some((o) => o.label === codexLabel)) codexChoices.push({ raw: codex.value, label: codexLabel });

  return (
    <div className={cn("@container/context-window w-85 rounded-xl border border-foreground/[0.09] bg-popover p-4 text-popover-foreground shadow-menu", className)}>
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span className={cn("text-3xl font-semibold leading-none tracking-tight tabular-nums transition-colors duration-200 motion-reduce:transition-none", preview ? "text-muted-foreground/60" : (tone ?? "text-foreground"))}>
            {pct}%
          </span>
          {preview ? (
            <span className="text-sm font-medium tabular-nums text-foreground">{preview === "compact" ? `→ ~${compactTarget}%` : "→ 0%"}</span>
          ) : (
            <span className="text-xs text-muted-foreground">{usage.estimated ? "context used, estimated" : "context used"}</span>
          )}
        </div>
        {details ? (
          <button type="button" className="-mr-1 flex cursor-pointer items-center gap-1 rounded-xs px-1 text-xs tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={showDetails ? "Hide details" : "Show details"} aria-expanded={showDetails} aria-controls={detailsId} onClick={() => setExpanded((v) => !v)}>
            {ratioText}
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" aria-hidden="true" data-icon-root="" className={cn("size-3 transition-transform duration-200 ease-out motion-reduce:transition-none", showDetails && "rotate-180")}>
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>
        ) : <span className="text-xs tabular-nums text-muted-foreground">{ratioText}</span>}
      </div>

      <div aria-hidden="true" className={cn("mt-3.5 grid grid-flow-col grid-cols-[repeat(20,12px)] grid-rows-5 justify-between gap-y-[calc((100cqw-240px)/19)]", tone)}>
        {Array.from({ length: TOTAL_DOTS }, (_, dot) => {
          const filled = dot < usedDots;
          const freed = preview !== null && filled && (preview === "fresh" || dot >= compactTarget);
          const kept = preview === "compact" && filled && dot < compactTarget;
          const staggerMs = preview !== null && filled ? Math.min(220, Math.max(0, Math.round((usedDots - 1 - dot) * (preview === "fresh" ? 2.5 : 3.5)))) : 0;
          // Used space is a dot; free space, and what a preview frees, is a pip.
          const pip = filled ? freed : dot !== compactDot || showDetails;
          const colorCls = !filled
            ? (pip ? "bg-foreground/30" : "bg-transparent ring-[1.5px] ring-inset ring-foreground/45")
            : showDetails ? null
            : freed ? "bg-foreground/30"
            : kept ? "bg-foreground/80"
            : dot >= usedDots - deltaDots ? "bg-foreground"
            : tone ? "bg-current"
            : "bg-foreground/50";
          return (
            <span
              key={dot}
              className={cn("aspect-square rounded-full transition-[scale,background-color] duration-200 ease-out motion-reduce:transition-none", pip ? "scale-25" : "scale-[0.6667]", colorCls)}
              style={showDetails && filled ? { backgroundColor: dotSwatch(dot) } : staggerMs > 0 ? { transitionDelay: `${staggerMs}ms` } : undefined}
            />
          );
        })}
      </div>

      {details ? (
        <div className="-mx-2">
          <SmoothReveal id={detailsId} open={showDetails}><ContextBreakdown details={details} capacity={usage.modelContextWindow} /></SmoothReveal>
        </div>
      ) : null}

      {!showDetails ? (
        <>
          <div className="mt-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="flex items-center gap-1.5">
              {deltaDots > 0 ? <><span aria-hidden="true" className="size-1.5 rounded-full bg-foreground" />last turn</> : null}
            </span>
            <span className={cn("tabular-nums", tone)}>{remainingCaption(usage)}</span>
          </div>
          {usage.compactions ? <p className="mt-1.5 text-xs text-muted-foreground">Compacted {usage.compactions} {usage.compactions === 1 ? "time" : "times"}</p> : null}
          {compactPct !== null && compactTokens !== null ? (
            <Link
              to={getSettingsRoutePath("limits")}
              state={{ settingsTarget: "Auto-compact", autoCompactAt: { percent: compactPct, tokens: compactTokens } }}
              className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.06] px-2.5 py-2 text-xs transition-colors duration-200 ease-out hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            >
              <span className="flex items-center gap-1.5 text-foreground">
                <Icon name="Settings" className="size-3.5 text-muted-foreground" aria-hidden />
                <span>Auto-compacts at <span className="font-medium tabular-nums">{compactPct}% ({formatCompactTokenCount(compactTokens)})</span></span>
              </span>
              <span className="flex items-center gap-0.5 text-muted-foreground">Change<Icon name="ChevronRight" className="size-3" aria-hidden /></span>
            </Link>
          ) : null}
        </>
      ) : null}

      {note ? <p className="mt-2 text-xs text-muted-foreground">{note}</p> : null}

      {codex && !showDetails ? (
        <div className="mt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="whitespace-nowrap text-xs font-medium text-foreground">Codex window</span>
            <div role="radiogroup" aria-label="Codex context window" className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5">
              {codexChoices.map((opt) => {
                const selected = opt.label === codexLabel;
                return (
                  <button
                    key={opt.label} type="button" role="radio" aria-checked={selected} disabled={codex.disabled}
                    onClick={() => { if (!selected) codex.onChange(opt.raw); }}
                    className={cn("h-7 cursor-pointer rounded-md px-2 text-xs tabular-nums transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default motion-reduce:transition-none", selected ? "bg-foreground/[0.14] font-medium text-foreground" : "text-muted-foreground hover:text-foreground")}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">
            {codex.hint}
            {codex.value !== null && codex.value > CODEX_CONTEXT_WINDOW_DEFAULT ? <span className="text-warning-text"> API keys bill 2x above 272k.</span> : null}
          </p>
        </div>
      ) : null}

      {actions?.onCompact || actions?.onFreshThread ? (
        <div onMouseLeave={() => setHovered(null)} className="-mx-4 -mb-2 mt-3.5 space-y-0.5 border-t border-foreground/[0.08] px-2 pt-2">
          {actions.onCompact ? (
            <ActionRowButton
              icon="CircleArrowShrink" label="Compact" pendingLabel="Compacting…"
              description={actions.working ? "Queues behind this turn and summarizes older turns" : "Summarizes older turns in this thread"}
              pending={pending === "compact"} disabled={pending !== null} onClick={actions.onCompact}
              onHover={(on) => setHovered((cur) => (on ? "compact" : cur === "compact" ? null : cur))}
            />
          ) : null}
          {actions.onFreshThread ? (
            <ActionRowButton
              icon="MessageSquarePlus" label="Fresh thread" pendingLabel="Starting…"
              description={actions.working ? "Waits for this turn to finish" : "New thread with handoff; archives this one"}
              pending={pending === "fresh"} disabled={pending !== null || actions.working === true} onClick={actions.onFreshThread}
              onHover={(on) => setHovered((cur) => (on ? "fresh" : cur === "fresh" ? null : cur))}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ThreadContextWindowIndicator({ usage, note, actions, defaultOpen }: {
  usage: ThreadContextWindowUsage;
  note?: string | undefined;
  actions?: ThreadContextWindowActions | undefined;
  defaultOpen?: boolean;
}) {
  const hover = useHoverPopover({ openDelayMs: 150, closeDelayMs: 200 });
  const [pinned, setPinned] = useState(false);
  const open = defaultOpen || hover.open || pinned;

  const pct = calculateContextWindowUsagePercent(usage);
  const strokeW = 2.7;
  const r = 8 - strokeW / 2;
  const circ = 2 * Math.PI * r;
  const arc = (pct / 100) * circ;
  // Round caps add half a stroke at each end. Short arcs become a single dot.
  const cap = Math.min(arc, strokeW);
  const compactions = usage.compactions ?? 0;

  return (
    <Popover open={open} onOpenChange={(next) => { if (!next) setPinned(false); hover.handleOpenChange(next); }}>
      <PopoverTrigger asChild>
        <button
          type="button" {...hover.triggerHoverProps}
          onClick={(e) => {
            e.preventDefault();
            // A second click closes it, even while the pointer still hovers.
            if (!pinned) { setPinned(true); return; }
            setPinned(false);
            hover.handleOpenChange(false);
          }}
          className={cn("group -m-1 inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1 rounded-full border-4 border-transparent bg-clip-padding transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", compactions > 0 && "px-1")}
          aria-label={`Context window ${pct}% used${compactions > 0 ? `, compacted ${compactions} times` : ""}`}
        >
          <svg viewBox="0 0 16 16" fill="none" strokeWidth={strokeW} className={cn("size-4", usageTone(pct) ?? "text-muted-foreground/[0.91]")} aria-hidden="true">
            <circle cx="8" cy="8" r={r} className="stroke-muted-foreground/35" />
            {pct > 0 ? (
              <circle cx="8" cy="8" r={r} stroke="currentColor" strokeLinecap="round" strokeDasharray={pct === 100 ? undefined : `${arc - cap} ${circ}`} strokeDashoffset={-cap / 2} transform="rotate(-90 8 8)" />
            ) : null}
          </svg>
          {compactions > 0 ? (
            <span className="text-xs tabular-nums text-muted-foreground opacity-40 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[state=open]:opacity-100 motion-reduce:transition-none">
              {compactions}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} {...hover.contentHoverProps} mobileTitle={usage.estimated ? "Estimated context" : "Context window"} className="w-auto border-0 bg-transparent p-0 shadow-none max-md:p-0">
        <ThreadContextWindowCard usage={usage} note={note} actions={actions} className="max-md:w-full max-md:rounded-none max-md:border-0 max-md:bg-transparent max-md:px-4 max-md:pb-[max(1rem,env(safe-area-inset-bottom))] max-md:pt-2 max-md:shadow-none" />
      </PopoverContent>
    </Popover>
  );
}
