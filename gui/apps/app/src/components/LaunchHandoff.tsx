import { useEffect, useRef, useState } from "react";
import { inNativeApp, nativeHaptic } from "@/lib/native-app";
// Bundled under /assets/, so the relay's cloud copy and the service worker serve it with the Mac off.
import launchLogo from "@/assets/launch-logo.png";

// The native app's launch "pixel handoff" (Doop vwxL6aQxdm, design D2, calmer after Chris's phone test). On a cold
// start the page first draws a copy of the native launch screen (same background, the same 120 pt logo in the same
// place), so the native screen fades into it without a flash. The logo breathes once, settles into the 3×3 Working
// grid, and the grid ripples softly, at low contrast, for as long as the list takes to load: at least one full ripple
// once it does ripple. A warm start, whose list is there before the grid forms, skips the ripple. Then the pixels drift to the first rows' icons (about 900 ms) and
// fade, with one light haptic. Reduce Motion: a 150 ms crossfade. Page code only: the native app needs no rebuild.

const SEEN = "cloudroom-launch-shown";
const SOFT = "cubic-bezier(0.22, 1, 0.36, 1)";
const PIXEL = 22;
const GAP = 8;
/** One ripple of the grid: lit softly from the center out, then resting. */
const WAVE_MS = 1200;
const REST = 0.28;
const ring = (index: number) => Math.abs(Math.floor(index / 3) - 1) + Math.abs((index % 3) - 1);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PHONE_WIDTH = "(max-width: 767px)";

/** The first rows' icon spots once the list has them. None on a wide window, away from home, when home settles with an
 *  empty list (the composer there for 1.5 s, no rows), or after 8 s. */
async function iconSpots(): Promise<DOMRect[]> {
  let composerSince: number | null = null;
  for (let tries = 0; tries < 160; tries += 1) {
    if (!matchMedia(PHONE_WIDTH).matches || window.location.pathname !== "/") return [];
    const icons = [...document.querySelectorAll("[data-root-compose-mobile-recents] [data-launch-icon]")]
      .map((icon) => icon.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.top < window.innerHeight);
    if (icons.length > 0) return icons;
    if (document.querySelector("[data-testid='root-compose-compact-composer']")) {
      composerSince ??= performance.now();
      if (performance.now() - composerSince > 1500) return [];
    }
    await wait(50);
  }
  return [];
}

/** The Working wave, soft and endless, until the list is there and one full ripple has run. */
async function ripple(pixels: HTMLElement[], spots: Promise<DOMRect[]>) {
  const gridAt = performance.now();
  const ripples = pixels.map((pixel, index) =>
    pixel.animate(
      [
        { opacity: REST, transform: "scale(1)", offset: 0 },
        { opacity: 0.7, transform: "scale(1.12)", offset: 0.2 },
        { opacity: REST, transform: "scale(1)", offset: 0.5 },
        { opacity: REST, transform: "scale(1)", offset: 1 },
      ],
      { duration: WAVE_MS, delay: ring(index) * 140, iterations: Infinity, easing: "ease-in-out" },
    ),
  );
  await spots;
  // Leave between ripples, when every pixel rests.
  const elapsed = performance.now() - gridAt;
  await wait(Math.max(WAVE_MS, Math.ceil(elapsed / WAVE_MS) * WAVE_MS) - elapsed);
  for (const animation of ripples) animation.cancel();
}

async function play(overlay: HTMLDivElement) {
  const backdrop = overlay.firstElementChild as HTMLElement;
  const logo = overlay.querySelector("img")!;
  const pixels = [...overlay.querySelectorAll<HTMLElement>("[data-pixel]")];
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    await iconSpots();
    overlay.style.pointerEvents = "none";
    await overlay.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 150, fill: "forwards" }).finished;
    return;
  }
  let listReady = false;
  const spots = iconSpots().then((found) => {
    listReady = true;
    return found;
  });
  // One slow breath, then the logo settles into the grid.
  await logo.animate(
    [{ transform: "scale(1)" }, { transform: "scale(0.97)" }, { transform: "scale(1)" }],
    { duration: 900, easing: "ease-in-out" },
  ).finished;
  logo.animate([{ opacity: 1, transform: "scale(1)" }, { opacity: 0, transform: "scale(0.94)" }], { duration: 450, easing: SOFT, fill: "forwards" });
  await Promise.all(
    pixels.map((pixel, index) =>
      pixel.animate([{ opacity: 0, transform: "scale(0.6)" }, { opacity: REST, transform: "scale(1)" }], { duration: 400, delay: 100 + ring(index) * 50, easing: SOFT, fill: "forwards" }).finished,
    ),
  );
  // A warm start (the saved page, its list already there by now) skips the ripple and drifts at once.
  if (!listReady) await ripple(pixels, spots);
  const found = await spots;
  // Taps reach the app again once the screen starts to clear.
  overlay.style.pointerEvents = "none";
  backdrop.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 800, easing: SOFT, fill: "forwards" });
  const flights = pixels.map((pixel, index) => {
    const spot = found[index];
    if (!spot) return pixel.animate([{ opacity: REST }, { opacity: 0 }], { duration: 600, easing: SOFT, fill: "forwards" }).finished;
    const from = pixel.getBoundingClientRect();
    const dx = spot.left + spot.width / 2 - (from.left + from.width / 2);
    const dy = spot.top + spot.height / 2 - (from.top + from.height / 2);
    const scale = spot.width / from.width;
    return pixel.animate(
      [
        { transform: "translate(0, 0) scale(1)", opacity: REST, borderRadius: "3px" },
        { opacity: 0.45, offset: 0.4 },
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0.35, borderRadius: "5px", offset: 0.8 },
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0, borderRadius: "5px" },
      ],
      { duration: 900, delay: index * 30, easing: SOFT, fill: "forwards" },
    ).finished;
  });
  await Promise.all(flights);
  if (found.length > 0) nativeHaptic("light");
}

export function LaunchHandoff() {
  const [show] = useState(() => {
    if (!inNativeApp()) return false;
    try {
      if (sessionStorage.getItem(SEEN)) return false;
      sessionStorage.setItem(SEEN, "1");
    } catch {}
    return true;
  });
  const [done, setDone] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  useEffect(() => {
    // Once per launch, even when React runs the effect twice (Strict Mode).
    if (!show || !ref.current || started.current) return;
    started.current = true;
    void play(ref.current).catch(() => undefined).finally(() => setDone(true));
  }, [show]);
  if (!show || done) return null;
  return (
    // It takes taps while it covers the app, so none reach a control the user can't see yet.
    <div ref={ref} aria-hidden className="fixed inset-0 z-[100]">
      {/* The native launch screen's background: plain black or white with the phone's mode, not the app's theme. */}
      <div className="absolute inset-0 bg-white [@media(prefers-color-scheme:dark)]:bg-black" />
      <div className="absolute inset-0 flex items-center justify-center">
        <img src={launchLogo} alt="" width={120} height={120} className="size-[120px]" />
      </div>
      <div className="absolute inset-0 flex items-center justify-center">
        <div className="grid grid-cols-3" style={{ gap: GAP }}>
          {Array.from({ length: 9 }, (_, index) => (
            <span
              key={index}
              data-pixel=""
              className="rounded-[3px] bg-primary opacity-0"
              style={{ width: PIXEL, height: PIXEL }}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
