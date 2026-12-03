// The Director's settings modal, opened from the three dots on its sidebar row.
// One quiet surface like the chat input, all visible at once: a status rail on the left (on/off, mode, progress, actions),
// then the settings and the two prompts in two columns.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { experimental_ProviderModelPicker as AgentPicker, useRoomNavigate } from "@cloudroom/plugin-sdk/app";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Switch } from "@cloudroom/shared-ui/switch";
import { DirectorLearningsView, FULLSCREEN_DIALOG, lessonsCount } from "./learnings-view.js";
import { COLORS, COMPACT_MAX, COMPACT_MIN, COMPACT_PRESETS, CompactPercent, ICONS, INTERVALS, MaxThreads, Meter, Minutes, Prompt, Tile, USAGE_GUARDS, WeakModel, taught, timeLeft, usageGuardHint, useSettings, type Config } from "./parts.js";
import { RECENT_MS } from "./pick.js";

type Settings = ReturnType<typeof useSettings>;
type Ready = Settings & { view: NonNullable<Settings["view"]>; config: Config; onClose(): void };

/** The chat input's surface: no border, quiet shadow. */
const SURFACE = "gap-0 border-0 bg-composer p-0 shadow-message sm:rounded-2xl";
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

function Interval({ config, save }: Ready) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {INTERVALS.map(([label, minutes]) => (
        <Chip key={minutes} on={config.minutes === minutes} onClick={() => save({ minutes })}>
          {label}
        </Chip>
      ))}
      <Minutes key={config.minutes} value={config.minutes} className={`!h-7 !w-16 rounded-full text-center text-[13px] ${QUIET_INPUT}`} onSave={(minutes) => save({ minutes })} />
      <span className="text-xs text-subtle-foreground">min</span>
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

/** Where the Director can work: one-click presets, then Custom for projects, pins and loops. One line says the result in plain words (David, 2026-12-03). */
function Where({ view, config, save }: Ready) {
  const all = view.projects.map((project) => project.id);
  const watched = config.projectIds;
  const preset: Scope = watched === null && !config.watchLoops ? (config.pinnedOnly ? "pinned" : "all") : "custom";
  // Custom stays open while it is being set up, even when the choices match a preset.
  const [custom, setCustom] = useState(preset === "custom");
  const scope: Scope = custom ? "custom" : preset;
  const pick = (next: Scope) => {
    setCustom(next === "custom");
    if (next !== "custom") save({ pinnedOnly: next === "pinned", projectIds: null, watchLoops: false });
  };
  const names = view.projects.filter((project) => watched === null || watched.includes(project.id)).map((project) => project.name);
  // A list with none of this computer's projects in it watches nothing, so say it in red.
  const nowhere = watched !== null && names.length === 0;
  const where = watched === null ? "in every project" : names.length > 3 ? `in ${names.length} projects` : `in ${listed(names)}`;
  const summary = nowhere
    ? "No project is selected, so the Director works nowhere."
    : `${config.pinnedOnly ? "Pinned threads" : `Stopped threads from the last ${RECENT_MS / 3_600_000} hours`} ${where}${config.watchLoops ? ", loop threads too" : ""}.`;
  const switches = [
    ["Only pinned threads", config.pinnedOnly, (pinnedOnly: boolean) => save({ pinnedOnly })],
    ["Include loop threads", config.watchLoops, (watchLoops: boolean) => save({ watchLoops })],
  ] as const;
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
          <div className="mt-4 grid grid-cols-2 gap-x-8 border-t border-border/50 pt-3.5 max-md:grid-cols-1 max-md:gap-y-3">
            {switches.map(([label, checked, onChange]) => (
              <label key={label} className="flex items-center justify-between gap-3 text-[13px] text-muted-foreground">
                {label}
                <Switch checked={checked} onCheckedChange={onChange} aria-label={label} />
              </label>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function Look({ config, save }: Ready) {
  return (
    <div className="space-y-2.5">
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
    </div>
  );
}

const Agent = ({ view, config, save, switching }: Ready) =>
  view.resolvingAgent ? (
    <p className="text-xs text-muted-foreground">Finding an authenticated agent…</p>
  ) : (
    <>
      <AgentPicker value={config.agent} onChange={(agent) => save({ agent })} allowProviderChange align="start" />
      {switching ? (
        <p className="mt-1.5 text-xs text-muted-foreground">Switching agent…</p>
      ) : view.switchingAgent ? (
        <p className="mt-1.5 text-xs text-muted-foreground">Will switch once the Director finishes its current turn.</p>
      ) : null}
      <WeakModel check={view.modelCheck} onPick={(agent) => save({ agent })} />
    </>
  );

const Role = (props: Ready) => (
  <Prompt key={props.config.role} value={props.config.role} fallback={props.view.defaults.role} rows={16} max={4096} className={`resize-none rounded-xl ${QUIET_INPUT}`} reset="secondary" onSave={(role) => props.save({ role })} />
);
const PingMessage = (props: Ready) => (
  <Prompt key={props.config.prompt} value={props.config.prompt} fallback={props.view.defaults.prompt} rows={3} max={2000} className={`resize-none rounded-xl ${QUIET_INPUT}`} reset="secondary" onSave={(prompt) => props.save({ prompt })} />
);

function AutoCompact({ view, config, save }: Ready) {
  const supported = view.supportsAutoCompact;
  const active = supported && config.autoCompact;
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className={LABEL}>Auto-compact</span>
        <Switch checked={config.autoCompact} disabled={!supported} onCheckedChange={(autoCompact) => save({ autoCompact })} aria-label="Auto-compact Director context" />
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
const every = (minutes: number) => (minutes === 1 ? "every minute" : minutes === 60 ? "every hour" : minutes % 60 === 0 ? `every ${minutes / 60} hours` : `every ${minutes} minutes`);
/** While off, the settings stay usable but faint, so it is clear nothing runs. */
const faint = (on: boolean) => `transition-opacity ${EASE} ${on ? "" : "opacity-25"}`;

/** While off: a tinted card in the rail with a big switch. Turning it on folds the card away (David, 2026-11-27). */
function TurnOn({ config, save }: Ready) {
  const on = config.ping;
  const tint = config.color || "var(--primary)";
  return (
    <div inert={on} aria-hidden={on} className={`grid shrink-0 transition-[grid-template-rows,margin,opacity] ${EASE} ${on ? "grid-rows-[0fr] opacity-0" : "mt-6 grid-rows-[1fr]"}`}>
      <div className="min-h-0 overflow-hidden rounded-xl" style={{ background: `color-mix(in oklab, ${tint} 16%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in oklab, ${tint} 40%, transparent)` }}>
        <div className="flex items-center justify-between gap-3 px-4 pt-4">
          <p className="text-[15px] font-semibold text-foreground">Turn on the Director</p>
          <Switch
            size="default"
            checked={on}
            onCheckedChange={(ping) => save({ ping })}
            aria-label="Turn on the Director"
            className="h-7 w-12 data-[state=unchecked]:bg-state-active [&>span]:size-6 [&>span[data-state=checked]]:translate-x-5 [&>span[data-state=unchecked]]:bg-muted-foreground"
          />
        </div>
        <p className="px-4 pb-4 pt-2 text-[13px] leading-snug text-muted-foreground">It checks your stopped threads {every(config.minutes)} and unblocks the obvious ones.</p>
      </div>
    </div>
  );
}

/** Under the title: "Off", or once on a small neutral switch and the countdown. */
function Status({ config, save, view }: Ready) {
  const on = config.ping;
  return (
    <DialogDescription className="relative h-6 text-[13px] leading-6 text-muted-foreground">
      <span aria-hidden={on} className={`absolute inset-0 transition-opacity ${EASE} ${on ? "opacity-0" : ""}`}>
        Off
      </span>
      <span inert={!on} aria-hidden={!on} className={`absolute left-0 top-0 flex h-6 items-center gap-2 whitespace-nowrap transition-[opacity,transform] ${EASE} ${on ? "" : "translate-x-6 opacity-0"}`}>
        <Switch
          checked={on}
          onCheckedChange={(ping) => save({ ping })}
          aria-label="Wake the Director on a timer"
          className="data-[state=checked]:border-transparent data-[state=checked]:bg-state-active [&>span[data-state=checked]]:bg-muted-foreground"
        />
        <span className="text-subtle-foreground">Next ping in {timeLeft(view.nextAt)}</span>
      </span>
    </DialogDescription>
  );
}

/** Learning (it asks before it acts) or Autonomous (it acts alone): one pill, one side pressed (David, 2026-12-03). */
function Mode({ view, save }: Ready) {
  const { asking, done, goal } = taught(view);
  // Learning needs an account, and it ends for good once every turn is taught.
  const locked = view.learned === null || done >= goal;
  const pick = (auto: boolean) => {
    if (auto !== asking) return;
    save(auto ? { autonomous: true } : { learning: true, autonomous: false });
  };
  return (
    <div role="radiogroup" aria-label="Director mode" className="relative grid h-9 grid-cols-2 rounded-full bg-state-hover p-1 text-[13px] font-medium">
      <span aria-hidden="true" className={`absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded-full bg-foreground transition-transform ${SLIDE} ${asking ? "" : "translate-x-full"}`} />
      {(["Learning", "Autonomous"] as const).map((label, index) => {
        const on = asking === (index === 0);
        return (
          <button
            key={label}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={index === 0 && locked}
            onClick={() => pick(index === 1)}
            className={`relative cursor-pointer rounded-full transition-colors ${SLIDE} disabled:cursor-default disabled:opacity-50 ${on ? "text-background" : "text-muted-foreground enabled:hover:text-foreground"}`}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

const section = (label: string, control: ReactNode) => (
  <div className="space-y-2">
    <span className={LABEL}>{label}</span>
    <div>{control}</div>
  </div>
);

export function DirectorModal({ onClose }: { onClose(): void }) {
  const settings = useSettings();
  const navigate = useRoomNavigate();
  const [viewMode, setViewMode] = useState<"settings" | "learnings">("settings");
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
        onPointerDownOutside={(event) => {
          if (cancelInlineRef.current) event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          if (!expanded) return;
          event.preventDefault();
          if (cancelInlineRef.current) cancelInlineRef.current();
          else setViewMode("settings");
        }}
        className={`flex transition-[max-width,height,max-height] ${SLIDE} ${
          expanded
            ? FULLSCREEN_DIALOG
            : "max-w-[min(1280px,calc(100vw-2rem))] max-md:flex-col md:max-h-[calc(100dvh-max(4rem,14dvh))] md:overflow-hidden max-md:pb-[max(1rem,env(safe-area-inset-bottom))]"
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
                <Tile icon={config.icon} color={config.color} size={40} />
                <div className="min-w-0">
                  <DialogTitle className="text-[19px] font-semibold tracking-[-0.01em] text-foreground">Director</DialogTitle>
                  <Status {...props} />
                </div>
              </div>
              <TurnOn {...props} />
              <div className={`mt-8 shrink-0 ${faint(config.ping)}`}>
                <Mode {...props} />
                <div className="mt-6">
                  <Meter view={view} onSkip={() => props.run("skip")} />
                </div>
                {config.learning && view.learned !== null ? (
                  <button
                    type="button"
                    onClick={() => setViewMode("learnings")}
                    className="mt-4 flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg bg-state-hover px-3 py-2 text-[13px] font-medium text-foreground transition-colors hover:bg-state-active"
                  >
                    <span>Manage learnings</span>
                    <span className="flex items-center gap-1.5 text-muted-foreground">
                      <span className="text-xs tabular-nums">{lessonsCount(view.learned.lessons)}</span>
                      <Icon name="Maximize2" className="size-3.5" />
                    </span>
                  </button>
                ) : null}
              </div>
              <div className="mt-auto shrink-0 space-y-3 pt-6">
                {note ? <p className={`line-clamp-4 text-xs leading-relaxed ${error ? "text-destructive" : "text-subtle-foreground"}`}>{note}</p> : null}
                <Actions {...props} />
              </div>
            </div>
            <div className="flex min-w-0 flex-1 flex-col md:min-h-0">
              <div
                className={`grid grid-cols-1 content-start gap-x-11 gap-y-7 px-9 pb-6 pt-8 max-md:px-4 max-md:pt-2 md:min-h-0 md:flex-1 md:overflow-y-auto md:[mask-image:linear-gradient(to_bottom,transparent,black_16px,black_calc(100%-24px),transparent)] lg:grid-cols-2 ${faint(config.ping)}`}
              >
                <div className="space-y-7">
                  {section(
                    "Ping every",
                    <>
                      <Interval {...props} />
                      <div className="mt-2.5 flex items-center gap-2 text-[13px] text-muted-foreground">
                        <span>Unblock up to</span>
                        <MaxThreads value={config.maxThreads} onSave={(maxThreads) => props.save({ maxThreads })} />
                        <span>{config.maxThreads === 1 ? "thread" : "threads"}</span>
                      </div>
                    </>,
                  )}
                  {section("Agent", <Agent {...props} />)}
                  <Where {...props} />
                  {section("Look", <Look {...props} />)}
                </div>
                <div className="space-y-7">
                  {section("Role", <Role {...props} />)}
                  {section("Ping message", <PingMessage {...props} />)}
                  <AutoCompact {...props} />
                  {section("Limit guard", <UsageGuard {...props} />)}
                </div>
              </div>
              <div className="flex shrink-0 justify-end px-9 pb-6 max-md:px-4 max-md:pb-0">
                <Quiet onClick={onClose}>Done</Quiet>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
