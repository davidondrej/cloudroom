// The Director's settings modal, opened from the three dots on its sidebar row.
// One quiet surface like the chat input, all visible at once: a status rail on the left (on/off, mode, progress, actions),
// then the settings and the two prompts in two columns.
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { experimental_ProviderIcon as ProviderIcon, experimental_useProviders as useProviders, useRoomNavigate, useRpc, type StandardSchemaV1InferOutput } from "@cloudroom/plugin-sdk/app";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import { Slider } from "@cloudroom/shared-ui/slider";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import type { directorRpc } from "../server.js";
import { DirectorLearningsView, FULLSCREEN_DIALOG, lessonsCount } from "./learnings-view.js";
import { estimatedCredits } from "./uncensored.js";
import { AgentStack, COLORS, COMPACT_MAX, COMPACT_MIN, COMPACT_PRESETS, CompactPercent, ICONS, INTERVALS, Meter, ModePill, Tile, USAGE_GUARDS, timeLeft, usageGuardHint, useSettings, useTrack, type Config } from "./parts.js";
import { MAX_UNPINNED_AGE_MS } from "./pick.js";
import { every } from "./prompt.js";

type Settings = ReturnType<typeof useSettings>;
type Ready = Settings & { view: NonNullable<Settings["view"]>; config: Config; onClose(): void };

/** The chat input's surface: no border, quiet shadow. */
const SURFACE = "gap-0 border-0 bg-composer p-0 shadow-message sm:rounded-2xl focus:outline-1 focus:outline-offset-1 focus:outline-subtle-foreground";
const NEUTRAL_SWITCH = "data-[state=checked]:bg-foreground/85 data-[state=checked]:border-transparent [--primary-foreground:var(--background)] focus-visible:ring-subtle-foreground";
const QUIET_INPUT = "border-0 bg-state-hover shadow-none focus-visible:ring-0";
const LABEL = "text-[13px] font-medium text-muted-foreground";

function Chip({ on, onClick, children }: { on: boolean; onClick(): void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={`h-7 cursor-pointer rounded-full px-3 text-[13px] transition-colors ${on ? "bg-foreground text-background" : "bg-state-hover text-muted-foreground hover:bg-state-active hover:text-foreground"}`}
    >
      {children}
    </button>
  );
}

function Quiet({ onClick, disabled, children }: { onClick(): void; disabled?: boolean; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="h-8 cursor-pointer rounded-lg bg-state-hover px-3 text-[13px] font-medium text-foreground hover:bg-state-active disabled:cursor-default disabled:opacity-50">
      {children}
    </button>
  );
}

/** Under 10 min is aggressive, 10 to 30 min is the sweet spot, more is slow (David, 2026-12-16; 1 hour as slow is Claude's call). */
const paceOf = (minutes: number) => (minutes < 10 ? "Aggressive" : minutes <= 30 ? "Sweet spot" : "Slow");
/** Where a time sits on the line: on its stop, or between the two around it. */
function placeOf(minutes: number): number {
  const next = INTERVALS.findIndex((stop) => stop >= minutes);
  if (next <= 0) return next === 0 ? 0 : INTERVALS.length - 1;
  const before = INTERVALS[next - 1]!;
  return next - 1 + (minutes - before) / (INTERVALS[next]! - before);
}
/** The line's ends sit under the middle of the 14px thumb. */
const across = (place: number) => `calc(7px + (100% - 14px) * ${place / (INTERVALS.length - 1)})`;

/** One line from aggressive to slow, the sweet spot in the Director's color. Click the time to type any other (David, 2026-12-17, design 9 of 13). */
function Interval({ config, save }: Ready) {
  /** The time under the thumb while a pointer holds it. It is saved once, on release. */
  const [dragged, setDragged] = useState<number | null>(null);
  const holding = useRef(false);
  const [draft, setDraft] = useState<string | null>(null);
  const minutes = dragged ?? config.minutes;
  const pace = paceOf(minutes);
  const tint = config.color || "var(--primary)";
  const commit = () => {
    setDraft(null);
    const typed = Math.min(1440, Math.max(1, Math.round(Number(draft))));
    if (draft && typed !== config.minutes) save({ minutes: typed });
  };
  return (
    <div>
      <div className="flex items-center gap-2">
        <span className={LABEL}>Wakes up every</span>
        {draft === null ? (
          <button type="button" title="Type any time" onClick={() => setDraft(String(config.minutes))} className="h-6 cursor-text rounded-full bg-state-hover px-2.5 text-[13px] text-foreground transition-colors hover:bg-state-active">
            {every(minutes)}
          </button>
        ) : (
          <label className="flex h-6 cursor-text items-center gap-1 rounded-full bg-state-hover px-2.5 text-[13px] text-foreground ring-2 ring-foreground/30">
            <input
              autoFocus
              inputMode="numeric"
              aria-label="Minutes between wake-ups"
              value={draft}
              style={{ width: `${Math.max(2, draft.length)}ch` }}
              className="bg-transparent text-center tabular-nums outline-none"
              onFocus={(event) => event.target.select()}
              onChange={(event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, 4))}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
            <span>min</span>
          </label>
        )}
        <span className={`ml-auto text-xs ${pace === "Aggressive" ? "text-warning-text" : "text-muted-foreground"}`}>{pace}</span>
      </div>
      <div className="relative mt-2.5 h-9">
        <span aria-hidden className="absolute inset-x-[7px] top-[7px] h-0.5 -translate-y-1/2 rounded-full bg-state-active" />
        <span aria-hidden className="absolute top-[7px] h-[3px] -translate-y-1/2 rounded-full opacity-60" style={{ left: across(placeOf(10)), right: `calc(100% - ${across(placeOf(30))})`, background: tint }} />
        {INTERVALS.map((stop, place) => {
          const best = paceOf(stop) === "Sweet spot";
          const left = across(place);
          return (
            <Fragment key={stop}>
              <span aria-hidden className="absolute top-[7px] size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full" style={{ left, background: best ? tint : "var(--subtle-foreground)" }} />
              <span aria-hidden className={`absolute bottom-0 -translate-x-1/2 text-[11px] leading-4 tabular-nums ${stop === minutes ? "font-medium text-foreground" : best ? "text-muted-foreground" : "text-subtle-foreground"}`} style={{ left }}>
                {stop < 60 ? `${stop}m` : `${stop / 60}h`}
              </span>
            </Fragment>
          );
        })}
        <Slider
          min={0}
          max={INTERVALS.length - 1}
          value={[placeOf(minutes)]}
          onPointerDown={() => {
            holding.current = true;
          }}
          onLostPointerCapture={() => {
            holding.current = false;
            setDragged(null);
          }}
          onValueChange={([place = 0]) => {
            if (holding.current) setDragged(INTERVALS[place]!);
          }}
          onValueCommit={([place = 0]) => save({ minutes: INTERVALS[place]! })}
          thumbProps={{ "aria-label": "Wakes up every", "aria-valuetext": `${every(minutes)}, ${pace}`, className: "size-3.5 border-0 bg-foreground focus-visible:ring-2 focus-visible:ring-foreground/30" }}
          // The line above replaces the slider's own track; its thumb glides from stop to stop.
          className="absolute inset-0 cursor-pointer items-start [&>:first-child]:opacity-0 [&>:last-child]:transition-[left] [&>:last-child]:duration-200 motion-reduce:[&>:last-child]:transition-none"
        />
      </div>
    </div>
  );
}

type Scope = "all" | "pinned" | "custom";
const SCOPES: [Scope, string][] = [
  ["all", "All threads"],
  ["pinned", "Pinned threads"],
  ["custom", "Custom"],
];
const listed = (names: string[]) => (names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);
const LINK = "cursor-pointer text-xs font-medium text-muted-foreground underline-offset-2 hover:text-foreground hover:underline";

/** Where the Director can work: one-click presets, then Custom for projects and pins. One line says the result in plain words (David, 2026-12-03). */
function Where({ view, config, save }: Ready) {
  const all = view.projects.map((project) => project.id);
  const watched = config.projectIds;
  const preset: Scope = watched === null ? (config.pinnedOnly ? "pinned" : "all") : "custom";
  // Custom stays open while it is being set up, even when the choices match a preset.
  const [custom, setCustom] = useState(preset === "custom");
  const scope: Scope = custom ? "custom" : preset;
  const pick = (next: Scope) => {
    setCustom(next === "custom");
    if (next !== "custom") save({ pinnedOnly: next === "pinned", projectIds: null });
  };
  const names = view.projects.filter((project) => watched === null || watched.includes(project.id)).map((project) => project.name);
  // A list with none of this computer's projects in it watches nothing, so say it in red.
  const nowhere = watched !== null && names.length === 0;
  const where = watched === null ? "in every project" : names.length > 3 ? `in ${names.length} projects` : `in ${listed(names)}`;
  const maxDays = MAX_UNPINNED_AGE_MS / (24 * 60 * 60_000);
  const summary = nowhere
    ? "No project is selected, so the Director works nowhere."
    : `${config.pinnedOnly ? "Pinned threads" : `Stopped threads from the last ${maxDays} days (plus pinned)`} ${where}.`;
  return (
    <div className="rounded-xl bg-state-hover p-4">
      <p className="text-[13px] font-medium text-foreground">Where the Director can work</p>
      <p className={`mt-1 text-xs ${nowhere ? "text-destructive" : "text-muted-foreground"}`}>{summary}</p>
      <div className="mt-3.5 flex flex-wrap gap-1.5">
        {SCOPES.map(([key, label]) => (
          <Chip key={key} on={scope === key} onClick={() => pick(key)}>
            {label}
          </Chip>
        ))}
      </div>
      {scope === "custom" ? (
        <div className="mt-4 border-t border-border/50 pt-3.5">
          <div className="mb-2.5 flex items-baseline gap-3">
            <span className={LABEL}>Projects</span>
            <span className="flex-1 text-xs text-subtle-foreground">
              {names.length} of {all.length}
            </span>
            <button type="button" className={LINK} onClick={() => save({ projectIds: null })}>
              All
            </button>
            <button type="button" className={LINK} onClick={() => save({ projectIds: [] })}>
              None
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {view.projects.map((project) => (
              <Chip
                key={project.id}
                on={watched === null || watched.includes(project.id)}
                onClick={() => {
                  const ids = watched ?? all;
                  save({ projectIds: ids.includes(project.id) ? ids.filter((id) => id !== project.id) : [...ids, project.id] });
                }}
              >
                {project.name}
              </Chip>
            ))}
          </div>
          <div className="mt-4 border-t border-border/50 pt-3.5">
            <label className="flex items-center justify-between gap-3 text-[13px] text-muted-foreground">
              Only pinned threads
              <Switch checked={config.pinnedOnly} onCheckedChange={(pinnedOnly) => save({ pinnedOnly })} aria-label="Only pinned threads" />
            </label>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** The Director's tile in the header is its own picker: a click opens the icons and colors, so the settings need no Look section (David, 2026-12-04, design D of 4). */
function Look({ config, save }: Ready) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label="Change icon and color" title="Change icon and color" className="-m-[3px] shrink-0 cursor-pointer rounded-[9px] p-[3px] transition-colors hover:bg-state-active data-[state=open]:bg-state-active">
          <Tile icon={config.icon} color={config.color} size={40} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={8} aria-label="Look" mobileTitle="Look" className="w-[250px] space-y-2.5 p-3" onOpenAutoFocus={(event) => event.preventDefault()}>
        <div className="flex flex-wrap items-center gap-0.5">
          {ICONS.map((icon) => (
            <button key={icon} type="button" aria-label={icon} aria-pressed={config.icon === icon} onClick={() => save({ icon })} className="cursor-pointer rounded-lg p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <Tile icon={icon} color={config.color} size={22} />
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {COLORS.map((color) => (
            <button key={color || "accent"} type="button" aria-label={color || "App color"} aria-pressed={config.color === color} onClick={() => save({ color })} className="cursor-pointer rounded-full p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <span className="block size-5 rounded-full" style={{ background: color || "var(--primary)" }} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

const Agent = ({ view, config, save, switching }: Ready) => (
  <AgentStack view={view} config={config} save={save} switching={switching} />
);

type PromptField = "role" | "prompt";
const PROMPT_FIELDS: Record<PromptField, { label: string; hint: string; max: number; height: string; rows: number }> = {
  role: { label: "Role", hint: "The Director's standing instructions. Edits apply on the next ping.", max: 4096, height: "h-[104px]", rows: 4 },
  prompt: { label: "Ping message", hint: "What each ping asks. Stopped threads in your focus are added below it.", max: 2000, height: "h-[64px]", rows: 2 },
};

/** Compact prompt box with a top-right corner expand button so all settings fit without scrolling (David, 2026-12-04, design 2 of 4). */
function CompactPrompt({ field, value, fallback, onSave, onExpand }: { field: PromptField; value: string; fallback: string; onSave(next: string): void; onExpand(): void }) {
  const { label, max, height, rows } = PROMPT_FIELDS[field];
  const [draft, setDraft] = useState(value);
  const commit = (next: string) => {
    const text = next.trim() || fallback;
    setDraft(text);
    if (text !== value) onSave(text);
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className={LABEL}>{label}</span>
        {value !== fallback ? (
          <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => commit(fallback)} className={LINK}>
            Reset
          </button>
        ) : null}
      </div>
      <div className="relative">
        <Textarea
          rows={rows}
          maxLength={max}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => commit(draft)}
          className={`resize-none rounded-xl pr-10 font-mono text-xs leading-relaxed ${QUIET_INPUT} ${height}`}
        />
        <button
          type="button"
          aria-label={`Expand ${label}`}
          title={`Expand ${label}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            commit(draft);
            onExpand();
          }}
          className="absolute right-2 top-2 flex size-7 cursor-pointer items-center justify-center rounded-lg bg-composer/80 text-muted-foreground backdrop-blur-sm transition-colors hover:bg-state-active hover:text-foreground"
        >
          <Icon name="Maximize2" className="size-3.5" />
        </button>
      </div>
    </div>
  );
}

/** Full-pane prompt editor taking over the right side of the modal while keeping the left rail visible. */
function ExpandedPrompt({ field, value, fallback, onSave, onCollapse }: { field: PromptField; value: string; fallback: string; onSave(next: string): void; onCollapse(): void }) {
  const { label, hint, max } = PROMPT_FIELDS[field];
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => setDraft(value), [value]);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const commit = (next: string) => {
    const text = next.trim() || fallback;
    setDraft(text);
    if (text !== value) onSave(text);
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col px-8 pb-6 pt-7 max-md:px-4 max-md:pt-4">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-[15px] font-semibold text-foreground">{label}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{hint}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-mono text-[11px] tabular-nums text-subtle-foreground">
            {draft.length.toLocaleString()} / {max.toLocaleString()}
          </span>
          {draft.trim() !== fallback.trim() ? <Quiet onClick={() => commit(fallback)}>Reset to default</Quiet> : null}
          <button
            type="button"
            aria-label={`Collapse ${label}`}
            onClick={() => {
              commit(draft);
              onCollapse();
            }}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-state-hover px-2.5 text-[13px] font-medium text-foreground transition-colors hover:bg-state-active"
          >
            <Icon name="Minimize2" className="size-3.5" />
            <span>Collapse</span>
          </button>
        </div>
      </div>
      <Textarea
        ref={ref}
        maxLength={max}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => commit(draft)}
        className={`mt-4 min-h-[240px] flex-1 resize-none rounded-xl p-4 font-mono text-[13px] leading-relaxed md:min-h-0 ${QUIET_INPUT}`}
      />
    </div>
  );
}

function AutoCompact({ view, config, save }: Ready) {
  const supported = view.supportsAutoCompact;
  const active = supported && config.autoCompact;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className={LABEL}>Auto-compact</span>
        <Switch className={NEUTRAL_SWITCH} checked={config.autoCompact} disabled={!supported} onCheckedChange={(autoCompact) => save({ autoCompact })} aria-label="Auto-compact Director context" />
      </div>
      <div className={`space-y-2 transition-opacity ${active ? "" : "opacity-40"}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          {COMPACT_PRESETS.map((percent) => (
            <Chip key={percent} on={active && config.autoCompactPercent === percent} onClick={() => supported && save({ autoCompact: true, autoCompactPercent: percent })}>
              {percent}%
            </Chip>
          ))}
          <CompactPercent
            key={config.autoCompactPercent}
            value={config.autoCompactPercent}
            disabled={!supported}
            className={`!h-7 !w-14 rounded-full text-center text-[13px] ${QUIET_INPUT}`}
            onSave={(autoCompactPercent) => supported && save({ autoCompact: true, autoCompactPercent })}
          />
          <span className="text-xs text-subtle-foreground">%</span>
        </div>
        <p className="text-xs text-muted-foreground">
          {!supported
            ? "Not supported by this harness."
            : config.autoCompact
              ? `Compacts the Director's thread when context hits ${config.autoCompactPercent}% (${COMPACT_MIN}%–${COMPACT_MAX}%).`
              : "Off. The harness decides when to compact."}
        </p>
      </div>
    </div>
  );
}

const ENVIRONMENTS = [
  ["auto", "Auto", "Uses Cloud when available and falls back to Local."],
  ["local", "Local", "Runs on your computer while Cloudroom is open."],
  ["cloud", "Cloud", "Runs only in Cloud. Waits if Cloud is unavailable."],
] as const;

function Environment({ config, save, view }: Ready) {
  return (
    <div className="space-y-2" role="group" aria-label="Director environment">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`${LABEL} mr-auto`}>Environment</span>
        {ENVIRONMENTS.map(([environment, label]) => (
          <Chip key={environment} on={config.environment === environment} onClick={() => save({ environment })}>
            {label}
          </Chip>
        ))}
      </div>
      <p role="status" className="text-xs text-muted-foreground">
        {view.environmentPending ? "Pending sync. Other devices may still use the previous setting." : ENVIRONMENTS.find(([value]) => value === config.environment)?.[2]}
      </p>
    </div>
  );
}

function UsageGuard({ config, save }: Ready) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        {USAGE_GUARDS.map(([label, value]) => (
          <Chip key={value} on={config.usageGuard === value} onClick={() => save({ usageGuard: value })}>
            {label}
          </Chip>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{usageGuardHint(config.usageGuard)}</p>
    </div>
  );
}

function OpenThreadDiscovery({ config, save }: Ready) {
  return (
    <div className={`space-y-1.5 ${config.learning ? "" : "opacity-40"}`}>
      <div className="flex items-center justify-between gap-3">
        <span className={LABEL}>Offer to handle the thread I have open</span>
        <Switch
          className={NEUTRAL_SWITCH}
          checked={config.discovery}
          disabled={!config.learning}
          onCheckedChange={(discovery) => save({ discovery })}
          aria-label="Offer to handle the thread I have open"
        />
      </div>
      <p className="text-xs text-muted-foreground">
        Shows a quiet delegate offer when a learning covers what an agent asks. Paid plans (~1 credit or less).
      </p>
    </div>
  );
}

type TokenUsageData = StandardSchemaV1InferOutput<(typeof directorRpc)["tokenUsage"]["output"]>;

const WEEKDAY_SHORT = ["S", "M", "T", "W", "T", "F", "S"];
const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}K` : String(Math.round(n));
const formatPercent = (pct: number, hasTokens: boolean): string =>
  pct < 1 ? (hasTokens ? "<1%" : "0%") : `~${Math.round(pct)}%`;
const formatDayPercent = (pct: number, hasTokens: boolean): string =>
  pct <= 0 ? (hasTokens ? "<0.1%" : "0%") : pct < 10 ? `~${pct.toFixed(1)}%` : `~${Math.round(pct)}%`;
const formatDayLabel = (dateKey: string, isToday: boolean): string => {
  if (isToday) return "Today";
  const [y, m, d] = dateKey.split("-").map(Number);
  if (!y || !m || !d) return dateKey;
  return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
};
const weekdayLetter = (dateKey: string): string => {
  const [y, m, d] = dateKey.split("-").map(Number);
  return y && m && d ? (WEEKDAY_SHORT[new Date(y, m - 1, d).getDay()] ?? "") : "";
};

/** Quiet left-rail row under Manage learnings that opens a compact token usage popover (David, 2026-12-10, Variation 1). */
function TokenUsage({ color, className }: { color: string; className: string }) {
  const rpc = useRpc<typeof directorRpc>();
  const { providers: knownProviders } = useProviders();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<"7d" | "30d">("7d");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [data, setData] = useState<TokenUsageData | null>(null);

  useEffect(() => {
    let active = true;
    void rpc
      .call("tokenUsage", null)
      .then((next) => {
        if (active) setData(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [rpc, open]);

  const providers = data?.providers ?? [];
  const primary = providers[0] ?? null;
  const selected = providers.find((p) => p.providerId === selectedId) ?? primary;
  const tint = color || "var(--primary)";

  const badge = (() => {
    if (!primary) return null;
    if (primary.weeklyPercent !== null) return `${formatPercent(primary.weeklyPercent, primary.tokens7d > 0)}/wk`;
    const tokens = primary.tokens7d > 0 ? primary.tokens7d : primary.tokens30d;
    return tokens > 0 ? formatTokens(tokens) : null;
  })();

  const series = selected ? (range === "7d" ? selected.days.slice(-7) : selected.days) : [];
  const usePercent = range === "7d" && selected?.weeklyPercent !== null;
  const barValue = (day: (typeof series)[number]) => (usePercent ? (day.limitPercent ?? 0) : day.tokens);
  const maxBar = Math.max(...series.map(barValue), 0);
  const hoveredDay = hoveredIdx !== null ? (series[hoveredIdx] ?? null) : null;

  const headline = (() => {
    if (!selected) return null;
    if (hoveredDay) {
      const isToday = hoveredIdx === series.length - 1;
      const missing = hoveredDay.tokens === 0 && hoveredDay.turns > 0;
      const value = missing
        ? "—"
        : usePercent && hoveredDay.limitPercent !== null
          ? formatDayPercent(hoveredDay.limitPercent, hoveredDay.tokens > 0)
          : formatTokens(hoveredDay.tokens);
      return { value, sub: formatDayLabel(hoveredDay.date, isToday), turns: hoveredDay.turns };
    }
    if (range === "7d" && selected.weeklyPercent !== null) {
      return {
        value: formatPercent(selected.weeklyPercent, selected.tokens7d > 0),
        sub: `weekly ${selected.label}`,
        turns: selected.turns7d,
      };
    }
    const tokens = range === "7d" ? selected.tokens7d : selected.tokens30d;
    const turns = range === "7d" ? selected.turns7d : selected.turns30d;
    return {
      value: tokens === 0 && turns > 0 ? "—" : formatTokens(tokens),
      sub: `${range} · ${selected.label}`,
      turns,
    };
  })();

  const footnote = (() => {
    if (!selected) return null;
    const credits = estimatedCredits(hoveredDay ? [hoveredDay] : series);
    if (credits) return `${credits} for Director inference at current rates`;
    if (hoveredDay) {
      if (hoveredDay.tokens > 0) return `${formatTokens(hoveredDay.tokens)} tokens · Director turns only`;
      return hoveredDay.turns > 0 ? "No token data recorded this day" : "No Director turns this day";
    }
    const tokens = range === "7d" ? selected.tokens7d : selected.tokens30d;
    const turns = range === "7d" ? selected.turns7d : selected.turns30d;
    if (tokens === 0 && turns > 0) return "No token data recorded for these turns";
    if (range === "7d" && selected.weeklyPercent !== null && turns > 0) {
      const perTurn = selected.weeklyPercent / turns;
      const perTurnText = perTurn < 0.1 ? "<0.1%" : `~${perTurn.toFixed(1)}%`;
      return `${perTurnText}/turn · ${formatTokens(tokens)} tokens · Director turns only`;
    }
    if (turns > 0) return `~${formatTokens(Math.round(tokens / turns))}/turn · Director turns only`;
    return "Director turns only";
  })();

  const maxPct = Math.max(...providers.map((p) => p.weeklyPercent ?? 0), 25);
  const maxTokens = Math.max(...providers.map((p) => (range === "7d" ? p.tokens7d : p.tokens30d)), 1);

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setHoveredIdx(null);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={`${className} flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-[12.5px] transition-colors ${
            open ? "bg-state-active/75 font-medium text-foreground" : "text-muted-foreground hover:bg-state-hover hover:text-foreground"
          }`}
        >
          <span>Token usage</span>
          <span className="flex items-center gap-1 text-[11.5px] tabular-nums text-muted-foreground">
            {badge ? <span>{badge}</span> : null}
            <Icon name="ChevronRight" className="size-3.5 opacity-70" />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        sideOffset={14}
        aria-label="Token usage"
        mobileTitle="Token usage"
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-[272px] rounded-xl border border-border/70 bg-popover p-3.5 text-popover-foreground shadow-xl"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-[12px] font-semibold text-foreground">Token usage</span>
          <div className="inline-flex items-center rounded-md bg-state-hover p-0.5 text-[11px]">
            {(["7d", "30d"] as const).map((next) => (
              <button
                key={next}
                type="button"
                onClick={() => {
                  setRange(next);
                  setHoveredIdx(null);
                }}
                className={`cursor-pointer rounded px-1.5 py-0.5 transition-colors ${
                  range === next ? "bg-foreground font-medium text-background" : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {next}
              </button>
            ))}
          </div>
        </div>

        {data === null ? (
          <p className="py-5 text-center text-[11.5px] text-muted-foreground">Loading usage…</p>
        ) : !selected || !headline ? (
          <p className="mt-3 text-[11.5px] leading-relaxed text-muted-foreground">No Director turns recorded in the last 30 days.</p>
        ) : (
          <>
            <div className="mt-2.5 flex items-baseline justify-between gap-2">
              <div className="flex min-w-0 items-baseline gap-1.5">
                <span className="text-[20px] font-semibold leading-none tracking-[-0.02em] tabular-nums text-foreground">
                  {headline.value}
                </span>
                <span className="truncate text-[11.5px] text-muted-foreground">{headline.sub}</span>
              </div>
              <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                {headline.turns} {headline.turns === 1 ? "turn" : "turns"}
              </span>
            </div>

            <div className="mt-3">
              <div className={`flex h-10 items-end ${range === "7d" ? "gap-1.5" : "gap-[2px]"}`}>
                {series.map((day, idx) => {
                  const val = barValue(day);
                  const active = hoveredIdx === idx || (hoveredIdx === null && idx === series.length - 1);
                  const pct = maxBar > 0 && val > 0 ? Math.max(12, Math.round((val / maxBar) * 100)) : 0;
                  return (
                    <button
                      key={day.date}
                      type="button"
                      aria-label={`${formatDayLabel(day.date, idx === series.length - 1)}: ${formatTokens(day.tokens)} tokens`}
                      onMouseEnter={() => setHoveredIdx(idx)}
                      onMouseLeave={() => setHoveredIdx(null)}
                      onFocus={() => setHoveredIdx(idx)}
                      onBlur={() => setHoveredIdx(null)}
                      className="flex h-full flex-1 cursor-default items-end outline-none"
                    >
                      <span
                        className="block w-full rounded-[2px] transition-opacity"
                        style={{
                          height: pct > 0 ? `${pct}%` : "2px",
                          background: pct > 0 ? tint : "var(--muted-foreground)",
                          opacity: pct > 0 ? (active ? 1 : 0.48) : active ? 0.35 : 0.16,
                        }}
                      />
                    </button>
                  );
                })}
              </div>
              {range === "7d" ? (
                <div className="mt-1.5 flex items-center gap-1.5 text-[10px] text-subtle-foreground">
                  {series.map((day, idx) => (
                    <span key={day.date} className={`flex-1 text-center ${idx === series.length - 1 ? "font-medium text-muted-foreground" : ""}`}>
                      {idx === series.length - 1 ? "Now" : weekdayLetter(day.date)}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="mt-1.5 flex items-center justify-between text-[10px] text-subtle-foreground">
                  <span>30d ago</span>
                  <span>15d</span>
                  <span className="font-medium text-muted-foreground">Now</span>
                </div>
              )}
            </div>

            <div className="mt-3 space-y-1 border-t border-border/50 pt-2.5">
              {providers.map((item) => {
                const provider = knownProviders.find((p) => p.id === item.providerId);
                const isSelected = item.providerId === selected.providerId;
                const tokens = range === "7d" ? item.tokens7d : item.tokens30d;
                const turns = range === "7d" ? item.turns7d : item.turns30d;
                const showPct = range === "7d" && item.weeklyPercent !== null;
                const valueText = showPct
                  ? formatPercent(item.weeklyPercent!, item.tokens7d > 0)
                  : tokens === 0 && turns > 0
                    ? "—"
                    : formatTokens(tokens);
                const fillPct = showPct
                  ? item.weeklyPercent! > 0 || item.tokens7d > 0
                    ? Math.max(4, Math.min(100, Math.round((item.weeklyPercent! / maxPct) * 100)))
                    : 0
                  : tokens > 0
                    ? Math.max(4, Math.min(100, Math.round((tokens / maxTokens) * 100)))
                    : 0;
                const clickable = providers.length > 1;
                return (
                  <button
                    key={item.providerId}
                    type="button"
                    disabled={!clickable}
                    onClick={() => {
                      setSelectedId(item.providerId);
                      setHoveredIdx(null);
                    }}
                    className={`flex w-full items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors ${
                      clickable
                        ? isSelected
                          ? "cursor-pointer bg-state-hover/80"
                          : "cursor-pointer hover:bg-state-hover/50"
                        : "cursor-default"
                    }`}
                  >
                    {provider ? (
                      <ProviderIcon providerKind="agent" provider={provider} className="size-3.5 shrink-0" aria-hidden />
                    ) : (
                      <Icon name="Cpu" className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className={`w-[68px] shrink-0 truncate text-[12px] ${isSelected ? "font-medium text-foreground" : "text-muted-foreground"}`}>
                      {item.label}
                    </span>
                    <span className="h-[3px] flex-1 overflow-hidden rounded-full bg-state-hover">
                      <span
                        className="block h-full rounded-full"
                        style={{
                          width: `${fillPct}%`,
                          background: tint,
                          opacity: isSelected ? 0.9 : 0.45,
                        }}
                      />
                    </span>
                    <span className="w-[38px] shrink-0 text-right text-[11.5px] tabular-nums text-muted-foreground">{valueText}</span>
                  </button>
                );
              })}
            </div>

            {footnote ? (
              <p className="mt-2.5 border-t border-border/50 pt-2 text-[10.5px] leading-snug text-subtle-foreground">{footnote}</p>
            ) : null}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

function Actions({ view, run, scan, reset, busy, resetting, config, onClose }: Ready) {
  const navigate = useRoomNavigate();
  const openThread = (threadId: string | null) => {
    onClose();
    if (threadId) navigate.toThread(threadId);
  };
  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <Quiet onClick={() => run("pingNow", ({ threadId }) => openThread(threadId))} disabled={busy}>
          Ping now
        </Quiet>
        <Quiet onClick={() => scan(openThread)} disabled={busy || !config.learning}>
          Scan threads
        </Quiet>
      </div>
      <button
        type="button"
        onClick={() => reset(openThread)}
        disabled={busy || view.threadId === null}
        className="flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-state-hover px-3 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-state-active hover:text-foreground disabled:cursor-default disabled:opacity-50"
      >
        <Icon name="RotateCcw" className={`size-3.5 ${resetting ? "animate-spin" : ""}`} />
        {resetting ? "Resetting…" : "Reset chat"}
      </button>
    </div>
  );
}

const EASE = "duration-500 ease-[cubic-bezier(0.2,0.8,0.2,1)]";
const SLIDE = "duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]";
/** While off, the settings stay usable but faint, so it is clear nothing runs. */
const faint = (on: boolean) => `transition-opacity ${EASE} ${on ? "" : "opacity-25"}`;

/** Under the title: "Off", or once running the countdown to the next ping. */
function Status({ config, view }: Ready) {
  return (
    <DialogDescription className="text-[13px] leading-6 text-muted-foreground">
      {config.ping ? `Next ping in ${timeLeft(view.nextAt)}` : "Off"}
    </DialogDescription>
  );
}

const section = (label: string, control: ReactNode) => (
  <div className="space-y-2">
    <span className={LABEL}>{label}</span>
    <div>{control}</div>
  </div>
);

/** Shows a bottom fade and clickable "More" pill only when the settings pane actually overflows (David, 2026-12-05). */
function ScrollablePane({ className, children }: { className: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ top: false, bottom: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const sync = () => {
      const top = el.scrollTop > 8;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 16;
      setEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
    };
    sync();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
    observer?.observe(el);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    el.addEventListener("scroll", sync, { passive: true });
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", sync);
    };
  }, []);
  return (
    <div className="relative flex flex-col md:min-h-0 md:flex-1">
      <div ref={ref} className="md:min-h-0 md:flex-1 md:overflow-y-auto">
        <div className={className}>{children}</div>
      </div>
      {edges.top ? <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b from-composer to-transparent" /> : null}
      {edges.bottom ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 flex h-14 items-end justify-center bg-gradient-to-t from-composer via-composer/85 to-transparent pb-1.5">
          <button
            type="button"
            aria-label="Scroll to more settings"
            onClick={() => ref.current?.scrollBy({ top: 220, behavior: "smooth" })}
            className="pointer-events-auto inline-flex h-6 cursor-pointer items-center gap-1 rounded-full bg-state-active px-2.5 text-[11px] font-medium text-muted-foreground shadow-sm transition-colors hover:text-foreground"
          >
            <Icon name="ArrowDown" className="size-3" />
            <span>More</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function DirectorModal({ onClose }: { onClose(): void }) {
  const settings = useSettings();
  const navigate = useRoomNavigate();
  const [viewMode, setViewMode] = useState<"settings" | "learnings">("settings");
  const track = useTrack();
  const [expandedPrompt, setExpandedPrompt] = useState<PromptField | null>(null);
  const cancelInlineRef = useRef<(() => void) | null>(null);
  const [, tick] = useState(0);
  // Keeps the countdown fresh while the modal is open.
  useEffect(() => {
    const timer = window.setInterval(() => tick((count) => count + 1), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  if (settings.view === null) return null;
  const props: Ready = { ...settings, view: settings.view, config: settings.view.config, onClose };
  const { config, view, error } = props;
  const note = error ?? (view.last ? `Last ping: ${view.last.text}` : null);
  const expanded = viewMode === "learnings";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        // Escape or a click outside first saves the text box being typed in.
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        onClose();
      }}
    >
      {/* At any zoom it leaves at least 7% of the window free above and below; clicking Manage learnings expands the modal to fullscreen. */}
      <DialogContent
        hideCloseButton
        overlayClassName="backdrop-blur-[2px]"
        onPointerDownOutside={(event) => {
          if (cancelInlineRef.current) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (expandedPrompt !== null) {
            event.preventDefault();
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            setExpandedPrompt(null);
            return;
          }
          if (!expanded) return;
          event.preventDefault();
          if (cancelInlineRef.current) cancelInlineRef.current();
          else setViewMode("settings");
        }}
        className={`flex transition-[max-width,height,max-height] ${SLIDE} ${
          expanded
            ? FULLSCREEN_DIALOG
            : "max-w-[min(1280px,calc(100vw-2rem))] max-md:flex-col md:h-[min(680px,calc(100dvh-max(4rem,14dvh)))] md:max-h-[calc(100dvh-max(4rem,14dvh))] md:overflow-hidden max-md:pb-[max(1rem,env(safe-area-inset-bottom))]"
        } ${SURFACE}`}
      >
        {expanded ? (
          <DirectorLearningsView
            view={view}
            onBack={() => setViewMode("settings")}
            onUpdate={props.updateLesson}
            onAdd={props.addLesson}
            onForget={props.forget}
            onScan={() =>
              props.scan((threadId) => {
                onClose();
                navigate.toThread(threadId);
              })
            }
            busy={props.busy}
            error={error}
            cancelInlineRef={cancelInlineRef}
          />
        ) : (
          <>
            <div className="flex shrink-0 flex-col px-7 pb-6 pt-7 max-md:px-4 max-md:pt-2 md:w-[304px] md:overflow-y-auto md:bg-state-hover">
              <div className="flex shrink-0 items-center gap-3.5">
                <Look {...props} />
                <div className="min-w-0">
                  <DialogTitle className="text-[19px] font-semibold tracking-[-0.01em] text-foreground">Director</DialogTitle>
                  <Status {...props} />
                </div>
              </div>
              <div className="mt-6 shrink-0">
                <ModePill view={view} save={props.save} />
              </div>
              <div className={`mt-6 shrink-0 ${faint(config.ping)}`}>
                <Meter view={view} onSkip={() => props.run("skip")} />
                {config.learning && view.learned !== null ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                      setExpandedPrompt(null);
                      setViewMode("learnings");
                      track("learnings");
                    }}
                    className="mt-4 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg bg-state-hover px-3 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-state-active"
                  >
                    <span>Manage learnings</span>
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span className="text-xs tabular-nums">{lessonsCount(view.learned.lessons)}</span>
                      <Icon name="Maximize2" className="size-3.5" />
                    </span>
                  </button>
                ) : null}
                <TokenUsage color={config.color} className={config.learning && view.learned !== null ? "mt-1.5" : "mt-4"} />
              </div>
              <div className="mt-auto shrink-0 space-y-3 pt-6">
                {note ? <p className={`line-clamp-4 text-xs leading-relaxed ${error ? "text-destructive" : "text-subtle-foreground"}`}>{note}</p> : null}
                <Actions {...props} />
              </div>
            </div>
            {expandedPrompt !== null ? (
              <ExpandedPrompt
                key={expandedPrompt}
                field={expandedPrompt}
                value={expandedPrompt === "role" ? config.role : config.prompt}
                fallback={expandedPrompt === "role" ? view.defaults.role : view.defaults.prompt}
                onSave={(text) => props.save(expandedPrompt === "role" ? { role: text } : { prompt: text })}
                onCollapse={() => setExpandedPrompt(null)}
              />
            ) : (
              <div className="flex min-w-0 flex-1 flex-col md:min-h-0">
                <ScrollablePane
                  className={`grid grid-cols-1 content-start gap-x-11 gap-y-6 px-9 pb-3 pt-6 max-md:px-4 max-md:pt-2 lg:grid-cols-2 ${faint(config.ping)}`}
                >
                  <div className="space-y-6">
                    <Interval {...props} />
                    <Environment {...props} />
                    {section(config.fallbacks.length > 0 ? "Agents" : "Agent", <Agent {...props} />)}
                    <Where {...props} />
                    <OpenThreadDiscovery {...props} />
                  </div>
                  <div className="space-y-5">
                    <CompactPrompt key={config.role} field="role" value={config.role} fallback={view.defaults.role} onSave={(role) => props.save({ role })} onExpand={() => setExpandedPrompt("role")} />
                    <CompactPrompt key={config.prompt} field="prompt" value={config.prompt} fallback={view.defaults.prompt} onSave={(prompt) => props.save({ prompt })} onExpand={() => setExpandedPrompt("prompt")} />
                    <AutoCompact {...props} />
                    {section("Limit guard", <UsageGuard {...props} />)}
                  </div>
                </ScrollablePane>
                <div className="flex shrink-0 justify-end px-9 pb-5 max-md:px-4 max-md:pb-0">
                  <Quiet onClick={onClose}>Done</Quiet>
                </div>
              </div>
            )}
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
