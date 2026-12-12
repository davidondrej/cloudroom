import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { PluginMessageDirectiveProps } from "@cloudroom/plugin-sdk/app";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { DEFAULT_GOAL, directorState, isAutonomous, qualifiesForPostScanAutonomous } from "./learn.js";
import { Glyph, message, useDirector } from "./parts.js";
import { isPackItem, ownCount, type ScanItem } from "./scan.js";

const DEFAULT_TINT = "#a78bfa";
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
const RANK_PATHS = [
  "M12 2.5L13.23 5.8L16.76 5.95L14 8.15L14.94 11.55L12 9.6L9.06 11.55L10 8.15L7.24 5.95L10.77 5.8Z",
  "m5 14.5 7 3.25 7-3.25",
  "m5 18.25 7 3.25 7-3.25",
] as const;

const MODAL_CSS = `
.director-gn { --ease: ${EASE}; --spring: cubic-bezier(0.34, 1.4, 0.5, 1); font-feature-settings: "ss01", "cv11"; -webkit-font-smoothing: antialiased; }
.director-gn-card { position: relative; isolation: isolate; overflow: hidden; color: var(--foreground);
  background: linear-gradient(180deg, color-mix(in oklab, var(--foreground) 5%, var(--composer)) 0%, var(--composer) 100%);
  border: 1px solid color-mix(in oklab, var(--foreground) 10%, transparent);
  box-shadow: inset 0 1px 0 color-mix(in oklab, #fff 9%, transparent), 0 0 0 1px rgba(0,0,0,.35), 0 30px 80px -16px rgba(0,0,0,.7), 0 10px 24px -10px rgba(0,0,0,.5); }
.director-gn-up { animation: director-gn-up 520ms var(--ease) both; animation-delay: calc(var(--i, 0) * 55ms + 90ms); }
@keyframes director-gn-up { from { opacity: 0; transform: translateY(8px); } }
@keyframes director-gn-pop { from { opacity: 0; transform: translateY(10px) scale(.96); filter: blur(4px); } }
@keyframes director-gn-fade { from { opacity: 0; } }
@keyframes director-gn-draw { from { stroke-dashoffset: 1; } to { stroke-dashoffset: 0; } }
@keyframes director-gn-ring { from { opacity: 0; transform: scale(.55); } }
@keyframes director-gn-sheen { from { transform: translateX(-120%); } to { transform: translateX(220%); } }
@keyframes director-gn-flash { 0% { box-shadow: 0 0 0 0 color-mix(in oklab, var(--v) 60%, transparent); } 100% { box-shadow: 0 0 0 14px transparent; } }
.director-gn-btn { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: 8px; cursor: pointer; white-space: nowrap; overflow: hidden;
  font-size: 14px; font-weight: 600; letter-spacing: -0.008em; color: #17122b; border-radius: 999px;
  background: linear-gradient(180deg, color-mix(in oklab, var(--v) 72%, #fff) 0%, var(--v) 52%, color-mix(in oklab, var(--v) 86%, #2b1866) 100%);
  box-shadow: inset 0 1px 0 rgba(255,255,255,.5), inset 0 -1px 0 rgba(40,20,110,.28), 0 1px 2px rgba(0,0,0,.45), 0 10px 28px -8px color-mix(in oklab, var(--v) 70%, transparent);
  transition: transform 130ms var(--ease), filter 130ms ease, box-shadow 160ms ease; }
.director-gn-btn:hover:not(:disabled) { filter: brightness(1.06); }
.director-gn-btn:active:not(:disabled) { transform: translateY(1px) scale(.975); filter: brightness(.96); }
.director-gn-btn > .director-gn-face { display: inline-flex; align-items: center; gap: 8px; transition: opacity 180ms ease, transform 320ms var(--ease); }
.director-gn-btn > .director-gn-face[data-face="done"] { position: absolute; inset: 0; justify-content: center; opacity: 0; transform: translateY(12px); }
.director-gn-btn[data-phase="confirm"] { animation: director-gn-flash 700ms ease-out; pointer-events: none; }
.director-gn-btn[data-phase="confirm"] > .director-gn-face[data-face="idle"] { opacity: 0; transform: translateY(-12px); }
.director-gn-btn[data-phase="confirm"] > .director-gn-face[data-face="done"] { opacity: 1; transform: none; }
.director-gn-btn[data-phase="confirm"]::after { content: ""; position: absolute; inset: 0; width: 45%; background: linear-gradient(100deg, transparent, rgba(255,255,255,.55), transparent); animation: director-gn-sheen 700ms var(--ease) 60ms both; }
.director-gn-tick path { stroke-dasharray: 1; stroke-dashoffset: 1; }
[data-phase="confirm"] .director-gn-tick path { animation: director-gn-draw 340ms var(--ease) 140ms forwards; }
.director-gn-ghost { display: inline-flex; align-items: center; justify-content: center; cursor: pointer; font-size: 13.5px; font-weight: 500; border-radius: 999px;
  color: color-mix(in oklab, var(--foreground) 55%, transparent); transition: color 140ms ease, background-color 140ms ease, opacity 220ms ease; }
.director-gn-ghost:hover:not(:disabled) { color: var(--foreground); background: color-mix(in oklab, var(--foreground) 6%, transparent); }
[data-phase="confirm"] .director-gn-ghost { opacity: 0; pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
  .director-gn *, .director-gn *::after { animation-duration: 1ms !important; animation-delay: 0ms !important; transition-duration: 1ms !important; }
}
`;

function groupItems(items: readonly ScanItem[]): { label: string; items: ScanItem[] }[] {
  const general = items.filter((item) => item.scope === "general");
  const byProject = new Map<string, ScanItem[]>();
  for (const item of items) {
    if (item.scope !== "project" || !item.target) continue;
    const list = byProject.get(item.target) ?? [];
    list.push(item);
    byProject.set(item.target, list);
  }
  const groups: { label: string; items: ScanItem[] }[] = [];
  if (general.length > 0) groups.push({ label: "Always", items: general });
  for (const label of [...byProject.keys()].sort((a, b) => a.localeCompare(b))) {
    groups.push({ label, items: byProject.get(label)! });
  }
  return groups;
}

const foldStyle = (open: boolean): CSSProperties => ({
  display: "grid",
  gridTemplateRows: open ? "1fr" : "0fr",
  opacity: open ? 1 : 0,
  transition: `grid-template-rows 460ms ${EASE}, opacity ${open ? 300 : 340}ms ease ${open ? 160 : 30}ms`,
});

/** Landscape "Good news" modal (Design 3, David 2026-12-08) shown after saving >= 10 and > 70% of scan learnings. */
function PostScanAutonomousModal({
  open,
  icon,
  tint,
  onGraduate,
  onClose,
}: {
  open: boolean;
  icon: string;
  tint: string;
  onGraduate(): Promise<void>;
  onClose(): void;
}) {
  const [phase, setPhase] = useState<"idle" | "saving" | "confirm">("idle");
  const [error, setError] = useState<string | null>(null);
  const closeTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
    },
    [],
  );

  const finishClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setPhase("idle");
    setError(null);
    onClose();
  };

  const mix = (pct: number, base = "transparent") => `color-mix(in oklab, ${tint} ${pct}%, ${base})`;
  const confirmed = phase === "confirm";

  const handleTurnOn = () => {
    if (phase !== "idle") return;
    setPhase("saving");
    setError(null);
    void onGraduate().then(
      () => {
        setPhase("confirm");
        closeTimer.current = window.setTimeout(finishClose, 950);
      },
      (cause: unknown) => {
        setPhase("idle");
        setError(message(cause));
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && phase === "idle") finishClose();
      }}
    >
      <DialogContent
        hideCloseButton
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => event.preventDefault()}
        overlayClassName="bg-black/55 backdrop-blur-[1.5px] duration-300"
        className="director-gn w-auto max-w-none gap-0 border-0 bg-transparent p-0 shadow-none outline-none duration-200 data-[state=open]:zoom-in-100 data-[state=open]:fade-in-100 sm:rounded-none"
      >
        <style>{MODAL_CSS}</style>
        <DialogDescription className="sr-only">
          Your Director is already better trained than most. Turn on Autonomous now, or keep learning.
        </DialogDescription>
        <div
          data-room-plugin="director"
          data-phase={phase}
          className="director-gn-card flex w-[min(600px,calc(100vw-32px))] rounded-[22px]"
          style={{ "--v": tint, animation: "director-gn-pop 440ms var(--ease) both" } as CSSProperties}
        >
          <div className="relative hidden w-[196px] shrink-0 overflow-hidden sm:block" style={{ background: "#0f0d18" }}>
            <div
              aria-hidden
              className="absolute inset-0"
              style={{
                background: `radial-gradient(85% 70% at 18% 8%, ${mix(78)} 0%, ${mix(30)} 38%, transparent 72%), radial-gradient(70% 60% at 95% 100%, color-mix(in oklab, ${tint} 42%, #2e1d7a) 0%, transparent 70%)`,
                animation: "director-gn-fade 800ms ease both",
              }}
            />
            {[250, 180, 112].map((size, i) => (
              <span
                key={size}
                aria-hidden
                className="absolute left-1/2 top-1/2 rounded-full"
                style={{
                  width: size,
                  height: size,
                  marginLeft: -size / 2,
                  marginTop: -size / 2,
                  border: `1px solid rgba(255,255,255,${[0.05, 0.08, 0.13][i]})`,
                  animation: `director-gn-ring 900ms var(--ease) ${(2 - i) * 120}ms both`,
                }}
              />
            ))}
            <div
              aria-hidden
              className="absolute inset-0"
              style={{ boxShadow: "inset -1px 0 0 rgba(255,255,255,.1), inset 0 1px 0 rgba(255,255,255,.14)" }}
            />
            <div
              className="absolute inset-0 flex items-center justify-center"
              style={{
                color: "#fff",
                filter: `drop-shadow(0 0 ${confirmed ? 26 : 16}px ${mix(confirmed ? 100 : 80)})`,
                transition: "filter 400ms ease, transform 500ms var(--spring)",
                transform: confirmed ? "scale(1.08)" : "none",
              }}
            >
              {icon === "Rank" ? (
                <svg
                  width={72}
                  height={72}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  {RANK_PATHS.map((d, i) => (
                    <path
                      key={d}
                      d={d}
                      pathLength={1}
                      style={{ strokeDasharray: 1, animation: `director-gn-draw 800ms var(--ease) ${520 - i * 170}ms both` }}
                    />
                  ))}
                </svg>
              ) : (
                <Glyph icon={icon} size={56} />
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-1 flex-col justify-center px-7 py-8 sm:py-9 sm:pl-9 sm:pr-8">
            <p
              className="director-gn-up text-[14px] font-medium"
              style={{ "--i": 1, color: mix(76, "var(--foreground)") } as CSSProperties}
            >
              Good news
            </p>
            <DialogTitle asChild>
              <h2
                className="director-gn-up mt-2 text-[23px] font-semibold leading-[1.18] tracking-[-0.024em] [text-wrap:balance]"
                style={{ "--i": 2 } as CSSProperties}
              >
                Your Director is already better trained than most.
              </h2>
            </DialogTitle>
            {error ? (
              <p className="mt-3 text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : null}
            <div className="director-gn-up mt-7 flex flex-wrap items-center gap-1.5" style={{ "--i": 3 } as CSSProperties}>
              <button
                type="button"
                data-phase={phase}
                disabled={phase !== "idle"}
                onClick={handleTurnOn}
                className="director-gn-btn h-[42px] px-5"
              >
                <span className="director-gn-face" data-face="idle">
                  {phase === "saving" ? "Turning on…" : "Turn on Autonomous"}
                </span>
                <span className="director-gn-face" data-face="done">
                  <svg
                    className="director-gn-tick"
                    width={16}
                    height={16}
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={2.2}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path pathLength={1} d="M3.2 8.4 6.6 11.6 12.8 4.8" />
                  </svg>
                  Autonomous is on
                </span>
              </button>
              <button
                type="button"
                disabled={phase !== "idle"}
                onClick={finishClose}
                className="director-gn-ghost h-[42px] px-4"
              >
                Not now
              </button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Inline scan checklist card (Design 3B, David 2026-11-28): stacked left-lit purple rows
 * grouped by Always / project. Once saved, collapses into a 1-line bar with a Show toggle,
 * and offers Autonomous via the Design 3 "Good news" modal when >= 10 and > 70% are kept.
 */
export function DirectorScanCard({ attributes }: PluginMessageDirectiveProps) {
  const { rpc, view, setView } = useDirector();
  const scanId = attributes.id?.trim() ?? "";
  const scan = view && scanId ? view.scans[scanId] ?? null : null;

  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [offerOpen, setOfferOpen] = useState(false);
  const [packOpen, setPackOpen] = useState(false);
  const offerTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (offerTimer.current !== null) window.clearTimeout(offerTimer.current);
    },
    [],
  );

  const groups = useMemo(() => (scan ? groupItems(scan.items.filter((item) => !isPackItem(item))) : []), [scan]);
  /** David's starter pack, when this card offers it (docs/scopes/director-lessons-pack.md). */
  const pack = useMemo(() => (scan ? scan.items.filter(isPackItem) : []), [scan]);

  if (view === null) {
    return (
      <div
        data-room-plugin="director"
        className="my-3 rounded-2xl border border-border/50 bg-composer/75 px-4 py-3 text-xs text-muted-foreground"
      >
        Loading scanned learnings…
      </div>
    );
  }

  if (scan === null) {
    return (
      <div
        data-room-plugin="director"
        className="my-3 rounded-2xl border border-border/50 bg-composer/75 px-4 py-3 text-xs text-muted-foreground"
      >
        This scan is no longer available. Run a new scan in Director settings.
      </div>
    );
  }

  const tint = view.config.color || DEFAULT_TINT;
  const ink = `color-mix(in oklab, ${tint} 72%, var(--foreground))`;
  const wash = (pct: number) => `color-mix(in oklab, ${tint} ${pct}%, transparent)`;

  const saved = scan.savedAt !== null;
  const keptSet = saved ? new Set(scan.keptIds) : null;
  const isKept = (id: string) => (keptSet ? keptSet.has(id) : !dropped.has(id));
  const keptIds = scan.items.filter((item) => isKept(item.id)).map((item) => item.id);
  const keptCount = keptIds.length;
  const compact = saved && !expanded;

  const toggle = (id: string) => {
    if (saved || saving) return;
    setError(null);
    setDropped((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const packKept = pack.filter((item) => isKept(item.id)).length;
  /** The pack's own row ticks or drops all of it. */
  const togglePack = () => {
    if (saved || saving) return;
    setError(null);
    setDropped((prev) => {
      const next = new Set(prev);
      for (const item of pack) {
        if (packKept > 0) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });
  };
  const rowStyle = (on: boolean): CSSProperties =>
    on
      ? { background: `linear-gradient(90deg, ${wash(15)} 0%, ${wash(6)} 60%, transparent 100%)`, borderColor: wash(30) }
      : { background: "transparent", borderColor: "var(--border)", opacity: 0.52 };
  const tick = (on: boolean) => (
    <span
      className="flex size-4.5 shrink-0 items-center justify-center rounded-full transition-colors"
      style={on ? { background: tint, color: "#141414" } : { background: "var(--state-hover)", color: "var(--muted-foreground)" }}
    >
      <Icon name={on ? "Check" : "X"} className="size-3 stroke-[2.75]" />
    </span>
  );
  const title = (on: boolean) => `block text-[13px] font-medium leading-tight ${on ? "text-foreground" : "text-muted-foreground line-through"}`;
  /** One learning: the rule with what the Director noticed, or the rule alone on one line. */
  const row = (item: ScanItem, slim = false) => {
    const on = isKept(item.id);
    return (
      <button
        key={item.id}
        type="button"
        disabled={saved || saving}
        aria-pressed={on}
        onClick={() => toggle(item.id)}
        className={`flex w-full items-center gap-3 rounded-xl border px-3.5 text-left transition-colors ${slim ? "py-1.5" : "py-2"} ${saved ? "cursor-default" : "cursor-pointer"}`}
        style={rowStyle(on)}
      >
        {tick(on)}
        <span className="min-w-0 flex-1">
          <span className={title(on)}>{item.lesson}</span>
          {slim ? null : <span className="mt-0.5 block text-[12px] leading-snug text-muted-foreground">{item.observation}</span>}
        </span>
      </button>
    );
  };

  const onSave = () => {
    if (saved || saving || keptCount === 0) return;
    setSaving(true);
    setError(null);
    const keptOwn = ownCount(keptIds.map((id) => ({ id })));
    const totalOwn = ownCount(scan.items);
    rpc
      .call("saveScan", { id: scan.id, keptIds })
      .then((nextView) => {
        setView(nextView);
        if (
          qualifiesForPostScanAutonomous(keptOwn, totalOwn) &&
          directorState(nextView.config, nextView.learned) !== "autonomous"
        ) {
          offerTimer.current = window.setTimeout(() => {
            offerTimer.current = null;
            setOfferOpen(true);
          }, 320);
        }
      }, (cause: unknown) => setError(message(cause)))
      .finally(() => setSaving(false));
  };

  const learned = view.learned;
  const goal = scan.savedMeter?.goal ?? learned?.goal ?? DEFAULT_GOAL;
  const currentReviewed = learned?.reviewed ?? 0;
  const currentLessons = learned?.lessons.length ?? 0;
  const showProgress = learned !== null && !isAutonomous(view.config, learned) && currentReviewed < goal && currentLessons < goal;
  const projected = showProgress ? Math.min(goal, currentReviewed + keptCount) : currentLessons + keptCount;

  return (
    <div data-room-plugin="director">
      <div style={foldStyle(saved)} aria-hidden={!saved}>
        <div className="min-h-0 overflow-hidden">
          <div
            className="mt-3 flex h-11 items-center gap-2.5 rounded-2xl border border-border/50 bg-composer/75 pl-3.5 pr-2 text-[13px]"
            style={{ marginBottom: compact ? 12 : 0 }}
          >
            <span
              className="flex size-[18px] shrink-0 items-center justify-center rounded-full"
              style={{ background: tint, color: "#141414" }}
            >
              <Icon name="Check" className="size-3 stroke-[2.75]" />
            </span>
            <span className="min-w-0 truncate text-muted-foreground">
              Saved <strong className="font-medium text-foreground">{keptCount}</strong> learning{keptCount === 1 ? "" : "s"}
              {scan.savedMeter && !isAutonomous(view.config, learned) && scan.savedMeter.reviewed < scan.savedMeter.goal ? (
                <>
                  {" "}·{" "}
                  <strong className="font-medium tabular-nums text-foreground">
                    {scan.savedMeter.reviewed} / {scan.savedMeter.goal}
                  </strong>
                </>
              ) : null}
            </span>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="ml-auto h-7 shrink-0 cursor-pointer rounded-lg px-2.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              {expanded ? "Hide" : "Show"}
            </button>
          </div>
        </div>
      </div>

      <div style={foldStyle(!compact)}>
        <div className="min-h-0 overflow-hidden">
          <div className="my-3 space-y-3 rounded-2xl border border-border/50 bg-composer/75 p-4">
            {groups.map((group) => (
              <div key={group.label} className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">
                  {group.label}
                </div>
                <div className="space-y-1.5">{group.items.map((item) => row(item))}</div>
              </div>
            ))}

            {pack.length > 0 ? (
              <div>
                <div className="mb-1.5 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground/80">
                  <span>David’s starter pack</span>
                  <span className="font-normal normal-case tracking-normal text-subtle-foreground">· what Cloudroom’s founder taught his Director</span>
                </div>
                <div className="flex items-center rounded-xl border transition-colors" style={rowStyle(packKept > 0)}>
                  <button
                    type="button"
                    disabled={saved || saving}
                    aria-pressed={packKept > 0}
                    onClick={togglePack}
                    className={`flex min-w-0 flex-1 items-center gap-3 py-1.5 pl-3.5 text-left ${saved ? "cursor-default" : "cursor-pointer"}`}
                  >
                    {tick(packKept > 0)}
                    <span className={`min-w-0 flex-1 truncate ${title(packKept > 0)}`}>
                      {packKept === 0 || packKept === pack.length ? pack.length : `${packKept} of ${pack.length}`} lessons to start with
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-expanded={packOpen}
                    onClick={() => setPackOpen((open) => !open)}
                    className="mr-1.5 h-7 shrink-0 cursor-pointer rounded-lg px-2.5 text-[12.5px] font-medium text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  >
                    {packOpen ? "Hide" : "Show"}
                  </button>
                </div>
                <div style={foldStyle(packOpen)} inert={!packOpen}>
                  <div className="min-h-0 space-y-1.5 overflow-hidden pl-7 pt-1.5">{pack.map((item) => row(item, true))}</div>
                </div>
              </div>
            ) : null}

            {error ? (
              <p className="text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : null}

            {!saved ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/40 pt-3">
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span style={{ color: ink }}>
                    <Glyph icon={view.config.icon} size={14} />
                  </span>
                  <span>
                    Click any row to toggle
                    {learned !== null ? (
                      <>
                        {" "}·{" "}
                        <strong className="font-medium text-foreground tabular-nums">
                          {showProgress ? `${projected} / ${goal}` : `${projected} learning${projected === 1 ? "" : "s"}`}
                        </strong>{" "}
                        on save
                      </>
                    ) : (
                      " · Sign in to save learnings"
                    )}
                  </span>
                </span>

                <button
                  type="button"
                  disabled={saving || keptCount === 0}
                  onClick={onSave}
                  className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full px-4 text-[12.5px] font-semibold transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-45"
                  style={{ background: tint, color: "#141414" }}
                >
                  {saving ? "Saving…" : `Save ${keptCount} learning${keptCount === 1 ? "" : "s"}`}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <PostScanAutonomousModal
        open={offerOpen}
        icon={view.config.icon}
        tint={tint}
        onGraduate={async () => {
          const nextView = await rpc.call("graduate", null);
          setView(nextView);
        }}
        onClose={() => setOfferOpen(false)}
      />
    </div>
  );
}
