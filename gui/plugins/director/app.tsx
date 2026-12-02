import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { definePluginApp, experimental_ProviderModelPicker as AgentPicker, useRoomNavigate } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Switch } from "@cloudroom/shared-ui/switch";
import { COLORS, COMPACT_MAX, COMPACT_MIN, COMPACT_PRESETS, CompactPercent, Glyph, ICONS, INTERVALS, MaxThreads, Meter, Minutes, Prompt, SLOT, Tile, WeakModel, message, taught, timeLeft, useDirector, useSettings } from "./src/parts.js";
import { DirectorLogsHost, type DirectorMode } from "./src/logs-view.js";
import { DirectorModal } from "./src/modal.js";
import { DirectorModeCard } from "./src/mode-card.js";
import { DirectorScanCard } from "./src/scan-card.js";

/** The sidebar row above Pinned. It opens the Director's thread. */
function Row() {
  const { rpc, view, refresh } = useDirector();
  const navigate = useRoomNavigate();
  const [slot, setSlot] = useState<Element | null>(null);
  const [, redraw] = useState(0);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const [mode, setMode] = useState<DirectorMode>("agent");

  // The sidebar remounts its slot on its own (Settings swaps it out), so follow it the moment it changes,
  // not on the next tick, or the row vanishes for up to 2 seconds. The tick only keeps the countdown fresh.
  useEffect(() => {
    let current: Element | null = null;
    const find = () => {
      if (current?.isConnected) return;
      const next = document.querySelector(SLOT);
      if (next === current) return;
      current = next;
      setSlot(next);
    };
    find();
    const observer = new MutationObserver(find);
    observer.observe(document.body, { childList: true, subtree: true });
    const timer = window.setInterval(() => redraw((count) => count + 1), 2_000);
    return () => {
      observer.disconnect();
      window.clearInterval(timer);
    };
  }, []);

  const threadId = view?.threadId ?? null;
  const active = threadId !== null && window.location.pathname.endsWith(threadId);
  // Leaving the Director's thread means it was read, so the unread dot is asked for again.
  useEffect(() => {
    if (!active) refresh();
  }, [active, refresh]);

  const byline = view?.threadId ? <Byline threadId={view.threadId} icon={view.config.icon} color={view.config.color} /> : null;
  const logsHost = view?.threadId ? <DirectorLogsHost threadId={view.threadId} color={view.config.color} mode={mode} onModeChange={setMode} /> : null;
  if (slot === null || view === null) return <>{byline}{logsHost}</>;
  const { config } = view;
  // While it is being taught, the row shows how far along it is instead of the countdown.
  const learning = taught(view);
  const open = () => {
    if (active && mode === "logs") {
      setMode("agent");
      return;
    }
    if (view.unread) setMode("agent");
    setOpening(true);
    setError(null);
    rpc
      .call("open", null)
      .then(({ threadId: id }) => navigate.toThread(id), (cause: unknown) => setError(message(cause)))
      .finally(() => setOpening(false));
  };

  // The row is lit from the left in the Director's color, and fades into the sidebar (David, 2026-11-27).
  const tint = config.color || "var(--primary)";
  const ink = `color-mix(in oklab, ${tint} 65%, var(--foreground))`;
  const glow = (share: string) => `color-mix(in oklab, ${tint} var(${share}), var(--sidebar))`;
  const lit = "[--director-near:46%] [--director-mid:20%]";

  return (
    <>
      {createPortal(
        // The mark puts the row inside the plugin's own stylesheet scope.
        // 10px below: the sticky label under it paints a 10px sidebar-colored strip above itself.
        <div className="mb-2.5" data-room-plugin="director">
          <div
            className={`room-sidebar-hover-actions-row group/director relative flex h-[var(--room-sidebar-row-height)] items-center rounded-md text-sm text-sidebar-foreground max-md:pointer-coarse:h-[var(--room-sidebar-row-height-coarse)] ${active || settings ? lit : "[--director-near:34%] [--director-mid:12%] hover:[--director-near:46%] hover:[--director-mid:20%]"}`}
            style={{ backgroundImage: `linear-gradient(90deg, ${glow("--director-near")} 0%, ${glow("--director-mid")} 55%, var(--sidebar) 100%)` }}
          >
            <button type="button" onClick={open} disabled={opening} aria-label="Open the Director" className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md pl-2 pr-2.5">
              <span className="flex shrink-0 items-center text-sm leading-none" style={{ color: ink }} aria-hidden="true">
                <Glyph icon={config.icon} size={16} />
              </span>
              <span className="min-w-0 flex-1 truncate text-left font-medium text-foreground">Director</span>
              <span className={`flex shrink-0 items-center group-hover/director:opacity-0 max-md:pointer-coarse:mr-9 ${settings ? "opacity-0" : ""}`}>
                {view.running ? (
                  <Icon name="Loading" className="size-3.5 animate-spin max-md:pointer-coarse:size-4" style={{ color: ink }} aria-label="Director is working" />
                ) : view.unread && !active ? (
                  <span className="size-1.5 rounded-full" style={{ background: ink }} aria-label="New from the Director" />
                ) : !config.ping && !opening ? (
                  // Off: say so, so nobody waits on a Director that is not running (David, 2026-11-27).
                  <span className="rounded-full bg-state-active px-2 py-0.5 text-[11px] font-medium text-muted-foreground">Paused</span>
                ) : (
                  <span className="font-mono text-[11px] tabular-nums" style={{ color: ink }}>{opening ? "…" : learning.asking ? `${learning.done}/${learning.goal}` : timeLeft(view.nextAt)}</span>
                )}
              </span>
            </button>
            {/* The same three dots a thread row shows on hover; here they open the settings. */}
            <span className="room-sidebar-hover-actions absolute inset-y-0 right-0.5 flex items-center" data-sidebar-hover-actions-open={settings ? "true" : undefined} data-sidebar-hover-actions-mobile="always">
              <button
                type="button"
                aria-label="Director settings"
                onClick={() => setSettings(true)}
                className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-subtle-foreground outline-none hover:bg-state-hover hover:text-muted-foreground active:bg-state-active max-md:pointer-coarse:h-9 max-md:pointer-coarse:w-9"
              >
                <Icon name="MoreHorizontal" className="size-4" />
              </button>
            </span>
          </div>
          {error ? (
            <p className="px-2 pt-1 text-xs leading-snug text-destructive" role="alert">
              The Director could not start: {error}
            </p>
          ) : null}
        </div>,
        slot,
      )}
      {settings ? <DirectorModal onClose={() => setSettings(false)} /> : null}
      {byline}
      {logsHost}
    </>
  );
}

/** Puts the Director's icon and name above each of its messages, in its color (David, 2026-11-28, option 2 of 8). */
function Byline({ threadId, icon, color }: { threadId: string; icon: string; color: string }) {
  const glyph = useRef<HTMLSpanElement>(null);
  const [css, setCss] = useState("");
  useEffect(() => {
    const svg = glyph.current?.querySelector("svg");
    // An emoji icon goes in the text; an svg icon is drawn in the Director's color.
    const ink = color || getComputedStyle(document.documentElement).getPropertyValue("--primary").trim() || "currentColor";
    const image = svg ? `url("data:image/svg+xml,${encodeURIComponent(svg.outerHTML.replace(/^<svg(?![^>]*xmlns=)/, '<svg xmlns="http://www.w3.org/2000/svg"').replaceAll("currentColor", ink))}") left center / 15px 15px no-repeat` : "none";
    const label = svg ? "Director" : `${glyph.current?.textContent ?? ""}  Director`;
    const tint = color || "var(--primary)";
    setCss(
      `[data-thread-view="${threadId}"] [data-message-column]:not(:has([data-user-message-bubble]))::before{content:${JSON.stringify(label)};display:flex;align-items:center;height:18px;margin-bottom:6px;padding-left:${svg ? 21 : 0}px;font-size:12.5px;font-weight:600;color:color-mix(in oklab,${tint} 80%,var(--foreground));background:${image}}`,
    );
  }, [threadId, icon, color]);
  return (
    <>
      <span ref={glyph} hidden>
        <Glyph icon={icon} size={15} />
      </span>
      <style>{css}</style>
    </>
  );
}

function Field({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return (
    <div>
      <h3 className="text-sm font-medium text-foreground">{title}</h3>
      {hint ? <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{hint}</p> : null}
      <div className="mt-2">{children}</div>
    </div>
  );
}

function Settings() {
  const { view, save, run, scan, forget, busy, switching, error } = useSettings();
  const navigate = useRoomNavigate();
  if (view === null) return <p className="text-sm text-muted-foreground">Loading…</p>;
  const { config } = view;
  const watched = config.projectIds;
  const toggleProject = (id: string, on: boolean) => {
    const ids = watched ?? view.projects.map((project) => project.id);
    save({ projectIds: on ? [...new Set([...ids, id])] : ids.filter((each) => each !== id) });
  };

  return (
    <div className="w-full space-y-6">
      <Field title="Ping" hint="Each ping wakes the Director with stopped threads in your focus so it chooses what to unblock. When nothing changed, no model runs.">
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={config.ping} onCheckedChange={(ping) => save({ ping })} aria-label="Wake the Director on a timer" />
          Wake the Director on a timer
        </label>
        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {INTERVALS.map(([label, minutes]) => (
            <Button key={minutes} size="sm" variant={config.minutes === minutes ? "secondary" : "outline"} onClick={() => save({ minutes })}>
              {label}
            </Button>
          ))}
          <Minutes key={config.minutes} value={config.minutes} onSave={(minutes) => save({ minutes })} />
          <span className="text-xs text-muted-foreground">minutes</span>
          <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={() => run("pingNow")}>
            Ping now
          </Button>
        </div>
        <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
          <span>Unblock up to</span>
          <MaxThreads value={config.maxThreads} onSave={(maxThreads) => save({ maxThreads })} />
          <span>{config.maxThreads === 1 ? "thread" : "threads"} per ping</span>
        </div>
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          {view.last ? `Last ping ${new Date(view.last.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}: ${view.last.text}. ` : "No ping yet. "}
          {config.ping ? `Next in ${timeLeft(view.nextAt)}.` : "The timer is off."}
        </p>
      </Field>

      <Field title="Agent" hint="The harness, model and effort the Director runs on. Changes apply to the Director's thread right away.">
        {view.resolvingAgent ? (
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
        )}
      </Field>

      <Field
        title="Auto-compact"
        hint={
          view.supportsAutoCompact
            ? `Automatically compacts the Director's thread once context usage hits this threshold (${COMPACT_MIN}%–${COMPACT_MAX}%).`
            : "Not supported by this harness."
        }
      >
        <label className={`flex items-center gap-3 text-sm ${view.supportsAutoCompact ? "" : "opacity-40"}`}>
          <Switch checked={config.autoCompact} disabled={!view.supportsAutoCompact} onCheckedChange={(autoCompact) => save({ autoCompact })} aria-label="Auto-compact Director context" />
          Auto-compact Director context
        </label>
        <div className={`mt-3 flex flex-wrap items-center gap-1.5 transition-opacity ${view.supportsAutoCompact && config.autoCompact ? "" : "opacity-40"}`}>
          {COMPACT_PRESETS.map((percent) => (
            <Button key={percent} size="sm" disabled={!view.supportsAutoCompact} variant={view.supportsAutoCompact && config.autoCompact && config.autoCompactPercent === percent ? "secondary" : "outline"} onClick={() => save({ autoCompact: true, autoCompactPercent: percent })}>
              {percent}%
            </Button>
          ))}
          <CompactPercent key={config.autoCompactPercent} value={config.autoCompactPercent} disabled={!view.supportsAutoCompact} onSave={(autoCompactPercent) => view.supportsAutoCompact && save({ autoCompact: true, autoCompactPercent })} />
          <span className="text-xs text-muted-foreground">%</span>
        </div>
      </Field>

      <Field title="Focus" hint="Choose which threads are in the Director's focus. Sub-agents and threads waiting on a prompt or a form are always skipped.">
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={config.pinnedOnly} onCheckedChange={(on) => save({ pinnedOnly: on === true })} />
          Pinned threads only
        </label>
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={watched === null} onCheckedChange={(all) => save({ projectIds: all === true ? null : view.projects.map((project) => project.id) })} />
          All projects
        </label>
        {watched !== null
          ? view.projects.map((project) => (
              <label key={project.id} className="flex items-center gap-3 py-1 pl-6 text-sm">
                <Checkbox checked={watched.includes(project.id)} onCheckedChange={(on) => toggleProject(project.id, on === true)} />
                <span className="truncate">{project.name}</span>
              </label>
            ))
          : null}
        <label className="flex items-center gap-3 py-1 text-sm">
          <Checkbox checked={config.watchLoops} onCheckedChange={(on) => save({ watchLoops: on === true })} />
          Also threads that loops started
        </label>
      </Field>

      <Field title="Learning" hint="Until it is taught, the Director asks before it acts. It remembers each correction with the place it applies to. Lessons are saved with your Cloudroom account, so they work on every computer and from your phone.">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-3 text-sm">
            <Switch checked={config.learning} onCheckedChange={(learning) => save({ learning })} aria-label="Learn from my corrections" />
            Learn from my corrections
          </label>
          <Button size="sm" variant="outline" className="ml-auto" disabled={busy || !config.learning} onClick={() => scan((id) => navigate.toThread(id))}>
            Scan threads
          </Button>
        </div>
        <Meter view={view} onSkip={() => run("skip")} onAskFirst={() => save({ autonomous: false })} />
        {view.learned?.lessons.length ? (
          <ul className="mt-3 space-y-2">
            {[...view.learned.lessons].reverse().map((lesson) => (
              <li key={lesson.id} className="flex items-start gap-3 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="text-foreground">“{lesson.words}”</p>
                  <p className="text-xs text-muted-foreground">
                    {lesson.scope === "general" ? "Always" : lesson.scope === "project" ? `Project ${lesson.target}` : "One thread"}
                    {lesson.meaning ? ` · ${lesson.meaning}` : ""}
                  </p>
                </div>
                <Button size="sm" variant="outline" onClick={() => forget(lesson.id)}>
                  Forget
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </Field>

      <Field title="Role" hint="The Director's standing instructions. An edit reaches it with its next ping.">
        <Prompt key={config.role} value={config.role} fallback={view.defaults.role} rows={12} max={4096} onSave={(role) => save({ role })} />
      </Field>

      <Field title="Ping message" hint="What each ping asks. The stopped threads in your focus are added below it.">
        <Prompt key={config.prompt} value={config.prompt} fallback={view.defaults.prompt} rows={2} max={2000} onSave={(prompt) => save({ prompt })} />
      </Field>

      <Field title="Look" hint="The icon and color of the Director's row in the sidebar. Type an emoji to use your own icon.">
        <div className="flex flex-wrap items-center gap-1.5">
          {ICONS.map((icon) => (
            <button key={icon} type="button" aria-label={icon} aria-pressed={config.icon === icon} onClick={() => save({ icon })} className="cursor-pointer rounded-md p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <Tile icon={icon} color={config.color} size={22} />
            </button>
          ))}
          <Input
            key={config.icon}
            aria-label="Emoji icon"
            placeholder="Emoji"
            className="h-8 w-20"
            defaultValue={ICONS.includes(config.icon) ? "" : config.icon}
            onBlur={(event) => {
              const icon = event.target.value.trim();
              if (icon && icon !== config.icon) save({ icon: [...icon].slice(0, 4).join("") });
            }}
          />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {COLORS.map((color) => (
            <button key={color || "accent"} type="button" aria-label={color || "App color"} aria-pressed={config.color === color} onClick={() => save({ color })} className="cursor-pointer rounded-md p-1 hover:bg-state-hover aria-pressed:bg-state-active">
              <span className="block size-5 rounded-full" style={{ background: color || "var(--primary)" }} />
            </button>
          ))}
          <Input
            key={config.color}
            aria-label="Custom color"
            placeholder="#bfff00"
            className="h-8 w-28"
            defaultValue={COLORS.includes(config.color) ? "" : config.color}
            onBlur={(event) => {
              const color = event.target.value.trim();
              if (color && color !== config.color && CSS.supports("color", color)) save({ color });
            }}
          />
        </div>
      </Field>

      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "sidebar-row", component: Row });
  app.slots.settingsSection({ id: "director", component: Settings });
  app.slots.messageDirective({ id: "director-scan", component: DirectorScanCard });
  app.slots.messageDirective({ id: "director-mode", component: DirectorModeCard });
});
