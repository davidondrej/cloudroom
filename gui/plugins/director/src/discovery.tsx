import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useRealtime, useRoomContext } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import type { MOVED as MovedChannel } from "../server.js";
import { Glyph, message, observeSlots, useDirector } from "./parts.js";

const MOVED: typeof MovedChannel = "moved";
/** The app marks the end of each thread's timeline; the plugin never targets the timeline's own classes. */
const slotOf = (threadId: string) => `[data-thread-timeline-end-slot="${CSS.escape(threadId)}"]`;
/** Flipping through threads asks about none of them: only the one the user stays on. */
const SETTLE_MS = 600;

/** The line arrives quietly: the label fades in, the rules grow outward, then the matched rule. */
const OFFER_CSS = `@media (prefers-reduced-motion: no-preference) {
  @keyframes director-offer-fade { from { opacity: 0 } to { opacity: 1 } }
  @keyframes director-offer-grow { from { opacity: 0; transform: scaleX(0) } to { opacity: 1; transform: none } }
  [data-director-offer] [data-part="label"] { animation: director-offer-fade 360ms cubic-bezier(0.32, 0.72, 0, 1) both }
  [data-director-offer] [data-part="rule"] { animation: director-offer-grow 640ms cubic-bezier(0.32, 0.72, 0, 1) 120ms both }
  [data-director-offer] [data-part="why"] { animation: director-offer-fade 420ms cubic-bezier(0.32, 0.72, 0, 1) 420ms both }
}`;

type Offer = { threadId: string; key: string; rule: string };

/**
 * Discovery from other threads (docs/scopes/director-discovery.md): under the last message of the thread the user has
 * open, a quiet divider says the Director can handle it and shows the lesson that matched. Only Jev has run by then,
 * so it never shows or implies what the Director would say.
 */
export function Discovery() {
  const { rpc, view } = useDirector();
  const { threadId } = useRoomContext();
  const [offer, setOffer] = useState<Offer | null>(null);
  /** The thread just delegated, or what went wrong. */
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moved, setMoved] = useState(0);
  const [slot, setSlot] = useState<Element | null>(null);
  const shownThread = useRef(threadId);
  useEffect(() => {
    shownThread.current = threadId;
  }, [threadId]);
  useRealtime(MOVED, (payload) => {
    if ((payload as { threadId?: unknown } | null)?.threadId === shownThread.current) setMoved((count) => count + 1);
  });

  const on = view?.config.discovery === true && view.learned !== null && threadId !== null && threadId !== view.threadId;
  // Ask when the user settles on a thread, and again when that thread starts or stops a turn.
  useEffect(() => {
    setOffer(null);
    setSent(null);
    setError(null);
    setBusy(false);
    if (!on || !threadId) return;
    let live = true;
    const timer = window.setTimeout(() => {
      rpc.call("discover", { threadId }).then(
        (answer) => {
          if (live) setOffer(answer.offer ? { threadId, ...answer.offer } : null);
        },
        () => {},
      );
    }, SETTLE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [on, threadId, moved, rpc]);

  const target = offer?.threadId ?? sent;
  // The timeline remounts on its own, so follow its marker.
  useEffect(() => {
    if (!target) {
      setSlot(null);
      return;
    }
    let current: Element | null = null;
    const selector = slotOf(target);
    return observeSlots(() => {
      if (current?.isConnected) return true;
      const next = document.querySelector(selector);
      if (next !== current) {
        current = next;
        setSlot(next);
      }
      return current !== null;
    });
  }, [target]);

  if (slot === null || view === null || (offer === null && sent === null)) return null;
  const delegate = () => {
    if (offer === null || busy) return;
    const { threadId: id, key } = offer;
    // The answer only counts while the user is still on that thread: by then they may be reading another one.
    const here = () => shownThread.current === id;
    setBusy(true);
    setError(null);
    rpc
      .call("delegate", { threadId: id, key })
      .then(
        () => {
          if (!here()) return;
          setSent(id);
          setOffer(null);
        },
        (cause: unknown) => here() && setError(message(cause)),
      )
      .finally(() => here() && setBusy(false));
  };
  return createPortal(<OfferLine rule={offer?.rule ?? null} icon={view.config.icon} color={view.config.color} busy={busy} error={error} onDelegate={delegate} />, slot);
}

/** The line itself. `rule: null` is the quiet state after Delegate. */
export function OfferLine({ rule, icon, color, busy, error, onDelegate }: { rule: string | null; icon: string; color: string; busy: boolean; error: string | null; onDelegate(): void }) {
  const tint = color || "var(--primary)";
  // Neutral hairline: the default theme tints `--border` with electric lime.
  const line = "h-px min-w-4 flex-1 from-transparent to-foreground/18";
  return (
    <div data-director-offer="" data-room-plugin="director" role="separator" aria-label={rule === null ? "Delegated to the Director" : "The Director can handle this thread"} className="mt-3 px-2" style={{ "--director-tint": tint } as CSSProperties}>
      <style>{OFFER_CSS}</style>
      <div className="flex items-center gap-3 text-xs text-muted-foreground/70">
        <span data-part="rule" className={`${line} bg-gradient-to-r`} style={{ transformOrigin: "100% 50%" }} aria-hidden="true" />
        <span data-part="label" className="flex min-w-0 items-center gap-1.5">
          <span data-director-nudge={rule === null ? undefined : icon === "Rank" ? "rank" : "icon"} className="inline-flex shrink-0 items-center leading-none" style={{ color: `color-mix(in oklab, ${tint} 48%, var(--muted-foreground))` }} aria-hidden="true">
            <Glyph icon={icon} size={13} />
          </span>
          {rule === null ? (
            <span>Delegated to the Director</span>
          ) : (
            <>
              <span>Director can handle this</span>
              <span className="opacity-50" aria-hidden="true">
                ·
              </span>
              <button type="button" disabled={busy} onClick={onDelegate} className="inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none transition-opacity hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60" style={{ color: `color-mix(in oklab, ${tint} 62%, var(--foreground))` }}>
                {busy ? "Delegating…" : "Delegate"}
                <Icon name="ArrowRight" className="size-3" aria-hidden="true" />
              </button>
            </>
          )}
        </span>
        <span data-part="rule" className={`${line} bg-gradient-to-l`} style={{ transformOrigin: "0% 50%" }} aria-hidden="true" />
      </div>
      {error ? (
        <div className="mt-2 text-center text-[11.5px] leading-snug text-destructive">{error}</div>
      ) : rule === null ? null : (
        <div data-part="why" className="mx-auto mt-2 max-w-[36rem] text-center text-[11.5px] leading-snug text-muted-foreground/50">
          Your rule: “{rule}”
        </div>
      )}
    </div>
  );
}
