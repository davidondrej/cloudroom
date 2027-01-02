/** The first-use tour: one card next to the Director's row, then into its thread (docs/scopes/director.md, First-use tour). */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@cloudroom/shared-ui/button";
import { Glyph, Tile, message, taught, useTrack, type View } from "./parts.js";

const WIDTH = 352;

/** The row can be pointed at. A collapsed sidebar keeps its width but is invisible and off-screen; phones have no room.
 *  A blocking dialog hides the app behind it (`aria-hidden`), so the tour waits its turn. */
function shown(row: HTMLElement): boolean {
  const box = row.getBoundingClientRect();
  return window.innerWidth >= 768 && box.width > 0 && box.right > 0 && row.closest('[inert], [aria-hidden="true"]') === null && row.checkVisibility?.({ visibilityProperty: true }) !== false;
}

export function DirectorTour({ view, row, onTurnOn, onEnd }: { view: View; row: HTMLElement; onTurnOn(): Promise<void>; onEnd(): void }) {
  const track = useTrack();
  useEffect(() => track("tour_1"), [track]);
  const [box, setBox] = useState<DOMRect | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const { asking, goal } = taught(view);
  const tint = view.config.color || "var(--primary)";
  const ink = `color-mix(in oklab, ${tint} 65%, var(--foreground))`;

  useLayoutEffect(() => {
    const measure = () => setBox(shown(row) ? row.getBoundingClientRect() : null);
    measure();
    // Opening or closing the sidebar flips its data-state, then slides it in or out.
    const observer = new MutationObserver(measure);
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-state", "aria-hidden"], subtree: true });
    const events = ["resize", "scroll", "transitionend"];
    for (const name of events) window.addEventListener(name, measure, true);
    return () => {
      observer.disconnect();
      for (const name of events) window.removeEventListener(name, measure, true);
    };
  }, [row]);
  const visible = box !== null;
  // The trial (docs/scopes/director.md#trial) shows the tour by itself, maybe mid-sentence. So it never takes the keyboard
  // from a text box, and it focuses the card, not "Turn it on": a stray space or Enter can't start an agent.
  useEffect(() => {
    const typing = document.activeElement instanceof HTMLElement && document.activeElement.matches("input, textarea, [contenteditable]:not([contenteditable=false])");
    if (visible && !typing) card.current?.focus();
  }, [visible]);
  // Escape only ends a tour the user can see, and not while it is starting.
  useEffect(() => {
    if (!visible || busy) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onEnd();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [visible, busy, onEnd]);

  // A hidden sidebar or a phone has no row to point at: wait, and show the tour when there is one.
  if (box === null) return null;

  const spot = { left: box.left - 4, top: box.top - 4, width: box.width + 8, height: box.height + 8 };
  const left = Math.max(8, Math.min(box.right + 18, window.innerWidth - WIDTH - 8));
  const top = Math.max(8, Math.min(box.top - 18, window.innerHeight - 260));
  const turnOn = () => {
    setBusy(true);
    setError(null);
    onTurnOn().catch((cause: unknown) => {
      setError(message(cause));
      setBusy(false);
    });
  };

  return createPortal(
    <div data-room-plugin="director" className="fixed inset-0 z-[100] motion-safe:animate-in motion-safe:fade-in">
      {/* The light on the row: everything else is dimmed by its shadow. */}
      <div
        className="fixed rounded-[9px]"
        style={{ ...spot, boxShadow: `0 0 0 200vmax rgba(0,0,0,.62), 0 0 0 1.5px color-mix(in oklab, ${tint} 90%, transparent), 0 0 22px 2px color-mix(in oklab, ${tint} 45%, transparent)` }}
      />
      <div
        ref={card}
        role="dialog"
        aria-modal="true"
        aria-label="This is your Director"
        tabIndex={-1}
        className="fixed rounded-[14px] bg-composer px-[18px] pb-3.5 pt-4 shadow-message outline-none"
        style={{ left, top, width: WIDTH }}
      >
        <i className="absolute -left-1.5 size-3 rotate-45 rounded-[2px] bg-composer" style={{ top: Math.max(14, Math.min(box.top + box.height / 2 - top - 6, 200)) }} aria-hidden="true" />
        <div className="flex items-center gap-2.5">
          <Tile icon={view.config.icon} color={view.config.color} size={26} />
          <h2 className="min-w-0 flex-1 text-[15px] font-semibold tracking-[-0.01em] text-foreground">This is your Director</h2>
        </div>
        <p className="mt-2.5 text-[13.5px] leading-normal text-muted-foreground">It tells stopped agents the obvious next step.</p>
        {/* What a Director message looks like in a thread: lit from the left, like its row. */}
        <div
          className="mt-3 flex h-[34px] items-center gap-2 rounded-md px-2.5 text-[13.5px]"
          style={{ backgroundImage: `linear-gradient(90deg, color-mix(in oklab, ${tint} 36%, var(--composer)) 0%, color-mix(in oklab, ${tint} 14%, var(--composer)) 55%, transparent 100%)` }}
        >
          <span className="flex" style={{ color: ink }}>
            <Glyph icon={view.config.icon} size={15} />
          </span>
          <span className="font-medium" style={{ color: ink }}>Director</span>
          <span className="truncate text-foreground">Tests pass. Commit it.</span>
        </div>
        <p className="mt-3 text-[13.5px] leading-normal text-muted-foreground">
          {asking ? `It asks first for ${goal} turns, then acts on its own.` : "It acts on its own. Real decisions stay with you."}
        </p>
        {error ? (
          <p className="mt-3 text-xs leading-snug text-destructive" role="alert">
            The Director could not start: {error}
          </p>
        ) : null}
        <div className="mt-3.5 flex items-center justify-end gap-3.5">
          <button type="button" onClick={onEnd} disabled={busy} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground disabled:cursor-default">
            Not now
          </button>
          <Button size="sm" onClick={turnOn} disabled={busy}>
            {busy ? "Starting…" : error ? "Try again" : "Turn it on"}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
