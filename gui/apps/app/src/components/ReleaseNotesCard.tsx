import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { useCornerState } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useIsComposing } from "@/components/ActivationChecklist";
import { getSettingsSectionRoutePath } from "@/components/settings/settings-sections";
import { useIsNativeBrowserViewShown } from "@/hooks/useBrowserDimmingModal";
import { useReleaseNotes } from "@/lib/popups";
import { getAppSurface } from "@/lib/shell/surface";

/** Seen for less than this, the card was a glimpse, and comes back. The clock starts at the first mouse move, click, or key. */
const READ_MS = 3_000;
const CLOSE_MS = 250;
const ROW = "text-[13px] leading-[18px] duration-300 animate-in fade-in-0 slide-in-from-bottom-1 fill-mode-backwards";

/**
 * "New in v222": three short lines that grow out of the version number after an update (docs/scopes/release-notes.md).
 * Fixes this account reported come first, under a lime marker. It shows only on the new-thread page, so it never covers
 * a chat, and leaves for good once closed or once the user moves on.
 */
export function ReleaseNotesCard() {
  const { notes, dismiss } = useReleaseNotes();
  const navigate = useNavigate();
  const composing = useIsComposing();
  const compact = useIsCompactViewport();
  const covered = useIsNativeBrowserViewShown();
  const corner = useCornerState().shown;
  const [closing, setClosing] = useState(false);
  const [gone, setGone] = useState(false);
  // Everyday notes wait while a card shows at the top right. The user's own fix never waits.
  const shows = notes !== null && !gone && composing && !compact && !covered && (corner === null || notes.fixed.length > 0) && getAppSurface() === "desktop";
  const leave = useCallback(() => { setGone(true); dismiss(); }, [dismiss]);
  useEffect(() => {
    if (!shows) return;
    let since = Infinity;
    const stop = new AbortController();
    const here = () => { since = Math.min(since, Date.now()); };
    for (const type of ["pointermove", "pointerdown", "keydown"]) window.addEventListener(type, here, { capture: true, once: true, signal: stop.signal });
    return () => { stop.abort(); if (Date.now() - since > READ_MS) leave(); };
  }, [shows, leave]);
  if (!shows) return null;
  const { version, fixed, lines } = notes;
  const delay = (ms: number) => ({ animationDelay: `${ms}ms` });
  return (
    <section aria-label={`New in ${version}`}
      className={cn("fixed right-3 bottom-[22px] z-[48] w-[306px] origin-[97%_104%] rounded-xl border border-border bg-surface-raised-solid pt-3 pr-3.5 pb-[15px] pl-[17px] shadow-[0_18px_50px_rgba(0,0,0,.18)] dark:shadow-[0_18px_50px_rgba(0,0,0,.55)]",
        closing ? "duration-250 ease-in-out animate-out fade-out-0 zoom-out-10 fill-mode-forwards" : "duration-500 ease-[cubic-bezier(.2,1.25,.4,1)] animate-in fade-in-0 zoom-in-10")}>
      <button type="button" aria-label="Dismiss" onClick={() => { setClosing(true); setTimeout(leave, CLOSE_MS); }}
        className="absolute top-2 right-2 flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground">
        <Icon name="X" className="size-3.5" aria-hidden="true" />
      </button>
      <button type="button" title="Open changelog" onClick={() => void navigate(getSettingsSectionRoutePath("changelog"))}
        className="block cursor-pointer text-[13.5px] leading-5 font-semibold text-foreground">
        New in {version}
      </button>
      <ul className="mt-2 grid gap-2 text-muted-foreground">
        {fixed.map((line, index) => (
          <li key={line} className={cn(ROW, "pl-[11px] text-foreground")} style={delay(170 + index * 75)}>
            <span className="relative inline-block">
              {line}
              <span aria-hidden="true" style={delay(1_000 + index * 350)}
                className="absolute -inset-x-1.5 -inset-y-[1.5px] rounded bg-primary px-1.5 py-[1.5px] text-primary-foreground motion-safe:animate-[release-mark_520ms_cubic-bezier(.65,0,.35,1)_backwards]">
                {line}
              </span>
            </span>
            {index === fixed.length - 1 ? (
              <span style={delay(1_500 + index * 350)}
                className="block h-[21px] overflow-hidden pt-[5px] text-[12.5px] leading-4 text-primary-text motion-safe:animate-[release-thanks_340ms_ease-out_backwards]">
                You found {fixed.length > 1 ? "these" : "this one"}. Thank you.
              </span>
            ) : null}
          </li>
        ))}
        {lines.map((line, index) => (
          <li key={line} style={delay(170 + (fixed.length + index) * 75)}
            className={cn(ROW, "flex gap-2 before:mt-2 before:size-[3px] before:shrink-0 before:rounded-full before:bg-current")}>
            {line}
          </li>
        ))}
      </ul>
    </section>
  );
}
