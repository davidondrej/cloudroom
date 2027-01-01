import { useEffect, useMemo, useRef, useState } from "react";
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { CompactViewportOverrideProvider, useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { useMediaQuery } from "@cloudroom/shared-ui/hooks/use-media-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import cloudUrl from "../../../../assets/room-cloud.png";
import paperUrl from "../../../../assets/wrapped-paper-cloud.webp";
import paperWideUrl from "../../../../assets/wrapped-paper-wide.webp";
import paperNightUrl from "../../../../assets/wrapped-paper-night.webp";
import paperCardUrl from "../../../../assets/wrapped-paper-card.webp";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { getLocalStorage } from "@/lib/settings/storage";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { wsManager } from "@/lib/net/socket";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import {
  drawWrappedCard,
  isWrappedYear,
  renderWrappedOgCanvas,
  wrappedMidMonth,
  wrappedMonthName,
  wrappedTokenModes,
  wrappedTokensHitRect,
  wrappedYearlyChartHitRect,
  wrappedYearlyChartModes,
  WRAPPED_CARD,
  YEARLY_SLIDE_COUNT,
  YEARLY_SUMMARY_SLIDE,
  type Wrapped as WrappedData,
  type WrappedCardState,
} from "@/lib/wrapped-card";
import { autoCreditWrappedAtom, useReferrals } from "@/components/settings/ReferralsSettingsSection";

// Monthly & Yearly Wrapped (docs/scopes/wrapped.md): from the 1st, a small card at the top right says last month
// (or on Jan 1st, the full year that just ended) is wrapped. The corner module decides when that card may show.
// Yearly Wrapped opens a 5-slide cut-paper story ending on the shareable 16:9 card, with a Year | December switch.

const PATH = "/api/v1/cloudroom/wrapped";
/** The period whose card was opened or closed on this computer. */
const ANSWERED_KEY = "cloudroom.wrapped.answered";
/** The last primary period worked out, so it is read from thread history only once. `.2`: commits were counted wrong before. */
const SAVED_KEY = "cloudroom.wrapped.saved.2";
/** Fewer agents than this is not a period worth wrapping. */
const MIN_AGENTS = 5;
/** The numbers take a few seconds on a big history, so the app starts first. */
const WAIT_MS = 20_000;
const wrappedAtom = atom<WrappedData | null>(null);
const openAtom = atom(false);
const answeredAtom = atom(getLocalStorage()?.getItem(ANSWERED_KEY) ?? "");
/** Opening the Story, from the card or from Settings, or closing the card is the answer: the card is done for that period. */
const answerAtom = atom(null, (_get, set, answer: { month: string; open: boolean }) => {
  getLocalStorage()?.setItem(ANSWERED_KEY, answer.month);
  set(answeredAtom, answer.month);
  if (answer.open) set(openAtom, true);
});
let viewed = "";

/** Resolves when the app is connected to its server: now, or on its next reconnect. */
const connected = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (wsManager.getConnectionState() === "connected") return resolve();
  const off = wsManager.onConnected(() => { off(); resolve(); });
  signal.addEventListener("abort", () => { off(); reject(signal.reason); }, { once: true });
});

/** On Jan 1st (all of January), default to the full year that just ended, with December as the secondary toggle. */
function currentPeriods(now = new Date()): { primary: string; secondary: string | null } {
  if (now.getMonth() === 0) {
    const prevYear = now.getFullYear() - 1;
    return { primary: String(prevYear), secondary: `${prevYear}-12` };
  }
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return { primary: `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, "0")}`, secondary: null };
}

function saved(period: string): WrappedData | null {
  try {
    const value = JSON.parse(getLocalStorage()?.getItem(SAVED_KEY) ?? "null") as WrappedData | null;
    if (value?.month !== period || typeof value.agents !== "number" || !Array.isArray(value.days) || !("tokens" in value)) {
      return null;
    }
    if (isWrappedYear(period) && !Array.isArray(value.monthly)) return null;
    return value;
  } catch { return null; }
}

const report = (month: string, action: "viewed" | "opened" | "closed" | "saved" | "copied" | "shared") =>
  void fetchWithAppSurface(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month, action }) }).catch(() => {});

/** The background picture of each Yearly slide. */
const PAPERS = [paperUrl, paperWideUrl, paperWideUrl, paperNightUrl, paperCardUrl];
const images: Record<string, Promise<HTMLImageElement>> = {};
function loadImage(src: string): Promise<HTMLImageElement> {
  images[src] ??= new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
  return images[src];
}

const pngOf = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("The image could not be made.")), "image/png"));

type Shown = Required<Pick<WrappedCardState, "slide" | "tokensMode" | "chartMode">>;
/** Renders a clean, non-hovered copy of the slide on screen, for saving, copying or sharing. */
async function exportCanvas(wrapped: WrappedData, shown: Shown): Promise<HTMLCanvasElement> {
  const [image, paper] = await Promise.all([loadImage(cloudUrl), loadImage(PAPERS[shown.slide]!), document.fonts.load('800 118px "Inter Variable"')]);
  const offscreen = document.createElement("canvas");
  drawWrappedCard(offscreen, wrapped, image, { ...shown, paper });
  return offscreen;
}
const exportPng = async (wrapped: WrappedData, shown: Shown): Promise<Blob> => pngOf(await exportCanvas(wrapped, shown));
/** Async, so a browser without a clipboard rejects instead of throwing: Share then still makes its link. */
const copyPng = async (wrapped: WrappedData, shown: Shown) =>
  navigator.clipboard.write([new ClipboardItem({ "image/png": exportPng(wrapped, shown) })]);
/** Smaller in a narrow popup, like a zoomed-in window. */
const FOOTER_BUTTON = "h-12 gap-1.5 px-7 text-base font-semibold @max-[560px]:h-10 @max-[560px]:px-4 @max-[560px]:text-sm";
const pasteShortcut = () => (typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent) ? "⌘V" : "Ctrl+V");

function hitRect(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
  rectBox: { x: number; y: number; width: number; height: number } | null,
): boolean {
  if (!rectBox) return false;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const x = ((clientX - rect.left) / rect.width) * WRAPPED_CARD.width;
  const y = ((clientY - rect.top) / rect.height) * WRAPPED_CARD.height;
  return x >= rectBox.x && x <= rectBox.x + rectBox.width && y >= rectBox.y && y <= rectBox.y + rectBox.height;
}

function Story({
  wrapped,
  primaryPeriod,
  secondaryPeriod,
  selectedPeriod,
  loadingPeriod,
  onSelectPeriod,
  onClose,
}: {
  wrapped: WrappedData;
  primaryPeriod: string;
  secondaryPeriod: string | null;
  selectedPeriod: string;
  loadingPeriod: boolean;
  onSelectPeriod: (period: string) => void;
  onClose: () => void;
}) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shareStage, setShareStage] = useState<"idle" | "preparing" | "copied">("idle");
  const uploadedRef = useRef<{ key: string; url: string } | null>(null);
  const autoCreditWrapped = useAtomValue(autoCreditWrappedAtom);
  const referralLink = useReferrals().data?.link ?? null;
  const isYear = isWrappedYear(wrapped.month);
  const name = wrappedMonthName(wrapped.month);
  const pasteKey = pasteShortcut();

  const tokenModeCount = useMemo(() => wrappedTokenModes(wrapped.tokens).length, [wrapped.tokens]);
  const chartModeCount = useMemo(() => wrappedYearlyChartModes(wrapped).length, [wrapped]);
  const [tokensMode, setTokensMode] = useState(0);
  const [tokensHover, setTokensHover] = useState(false);
  const [chartMode, setChartMode] = useState(0);
  const [chartHover, setChartHover] = useState(false);
  const [slide, setSlide] = useState(0);
  // What happened belongs to the slide it happened on.
  const [status, setSlideStatus] = useState<{ slide: number; text: string } | null>(null);
  const setStatus = (text: string | null) => setSlideStatus(text === null ? null : { slide, text });
  const message = status?.slide === slide ? status.text : null;
  const onSummary = !isYear || slide === YEARLY_SUMMARY_SLIDE;
  const shown: Shown = { slide, tokensMode, chartMode };
  /** The other period is still loading, so the picture on screen is not the one picked. */
  const stale = wrapped.month !== selectedPeriod;

  const selectPeriod = (period: string) => {
    if (period === selectedPeriod) return;
    setSlide(0);
    setChartMode(0);
    setTokensMode(0);
    setTokensHover(false);
    setChartHover(false);
    setStatus(null);
    onSelectPeriod(period);
  };

  // Arrow-key / spacebar navigation through the 5-slide Yearly story.
  useEffect(() => {
    if (!isYear) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "ArrowRight" || event.key === " ") {
        event.preventDefault();
        setSlide((current) => Math.min(YEARLY_SUMMARY_SLIDE, current + 1));
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setSlide((current) => Math.max(0, current - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isYear]);

  const animRef = useRef({ hover: 0, flash: 0, targetHover: 0, mode: 0, cloud: null as HTMLImageElement | null, papers: [] as HTMLImageElement[], raf: 0 });
  useEffect(() => {
    const anim = animRef.current;
    anim.targetHover = !isYear && tokensHover ? 1 : 0;
    anim.mode = tokensMode;
    if (!canvas) return;
    let live = true;
    const render = (lastTime: number) => (now: number) => {
      if (!live) return;
      const dt = Math.min(64, Math.max(0, now - lastTime));
      const step = dt / 140;
      if (anim.hover < anim.targetHover) anim.hover = Math.min(anim.targetHover, anim.hover + step);
      else if (anim.hover > anim.targetHover) anim.hover = Math.max(anim.targetHover, anim.hover - step);
      if (anim.flash > 0) anim.flash = Math.max(0, anim.flash - dt / 220);
      if (anim.cloud) {
        drawWrappedCard(canvas, wrapped, anim.cloud, {
          paper: anim.papers[slide],
          tokensMode: anim.mode,
          tokensHoverProgress: anim.hover,
          tokensFlash: anim.flash,
          slide,
          chartMode,
          chartHover: isYear && slide === YEARLY_SUMMARY_SLIDE && chartHover,
        });
      }
      if (anim.hover !== anim.targetHover || anim.flash > 0) {
        anim.raf = requestAnimationFrame(render(now));
      } else {
        anim.raf = 0;
      }
    };
    const start = () => {
      if (!live) return;
      if (anim.raf) cancelAnimationFrame(anim.raf);
      anim.raf = requestAnimationFrame(render(performance.now()));
    };
    if (anim.cloud) {
      start();
    } else {
      // Every weight the card uses comes from the one variable font file.
      void Promise.all([loadImage(cloudUrl), Promise.all(PAPERS.map(loadImage)), document.fonts.load('800 118px "Inter Variable"')]).then(([image, papers]) => {
        if (!live) return;
        anim.cloud = image;
        anim.papers = papers;
        start();
      }, () => {});
    }
    return () => {
      live = false;
      if (anim.raf) { cancelAnimationFrame(anim.raf); anim.raf = 0; }
    };
  }, [canvas, wrapped, isYear, tokensHover, tokensMode, slide, chartMode, chartHover]);

  const act = (action: "saved" | "copied" | "shared", work: () => Promise<void>, done?: string) => {
    if (!canvas) return;
    report(wrapped.month, action);
    void work().then(() => { if (done !== undefined) setStatus(done); }, () => setStatus("That didn't work. Try again."));
  };
  const save = async () => {
    const link = document.createElement("a"), url = URL.createObjectURL(await exportPng(wrapped, shown));
    link.href = url;
    link.download = `cloudroom-wrapped-${wrapped.month}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  // X can't pre-attach a native photo via URL: upload a 2:1 card so the link renders the image automatically,
  // and copy the full 16:9 PNG to the clipboard so pressing Cmd+V/Ctrl+V replaces the card with a native photo.
  const share = async () => {
    if (sharing) return;
    const copiedPromise = copyPng(wrapped, shown).then(() => true, () => false);
    const ref = autoCreditWrapped && referralLink ? referralLink : null;
    const cacheKey = `${wrapped.month}\n${wrapped.top ?? ""}\n${slide}\n${tokensMode}\n${chartMode}\n${ref ?? ""}`;
    const uploadPromise = uploadedRef.current?.key === cacheKey
      ? Promise.resolve(uploadedRef.current.url)
      : exportCanvas(wrapped, shown).then((clean) => fetchWithAppSurface(`${PATH}/share`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ month: wrapped.month, image: renderWrappedOgCanvas(clean).toDataURL("image/png"), ref, ...(onSummary ? {} : { slide: slide + 1 }) }),
          signal: AbortSignal.timeout(4_000),
        })).then(async (response) => {
          if (!response.ok) return null;
          const payload = await response.json() as { url?: unknown };
          if (typeof payload.url !== "string" || !payload.url) return null;
          uploadedRef.current = { key: cacheKey, url: payload.url };
          return payload.url;
        }).catch(() => null);
    setSharing(true);
    setShareStage("preparing");
    try {
      const [copied, uploadedUrl] = await Promise.all([copiedPromise, uploadPromise]);
      setStatus(
        copied && uploadedUrl ? `Image copied — press ${pasteKey} in X for a full photo, or just post the link.`
          : copied ? `Image copied — press ${pasteKey} in X to attach it.`
          : uploadedUrl ? "Card link ready — X will show your image automatically."
          : "Copy the image and paste it into your post on X.",
      );
      if (copied && getRoomDesktopInfo() !== null) {
        setShareStage("copied");
        await new Promise((resolve) => setTimeout(resolve, 650));
      }
      const fallbackUrl = ref ? ref.replace(/^https?:\/\//, "") : "cloudroom.dev/wrapped";
      const shareUrl = uploadedUrl ?? fallbackUrl;
      const secondStat = isYear && (wrapped.commits ?? 0) > 0
        ? `, ${(wrapped.commits ?? 0).toLocaleString("en-US")} commits`
        : wrapped.hours > 0 ? `, ${wrapped.hours} hours` : "";
      const text = `My ${name} in Cloudroom: ${wrapped.agents.toLocaleString("en-US")} agents started${secondStat}.\n\n${shareUrl}`;
      openUrlInExternalBrowser(`https://x.com/intent/post?text=${encodeURIComponent(text)}`);
    } finally {
      setSharing(false);
      setShareStage("idle");
    }
  };

  const links: [string, () => void][] = [
    onSummary ? ["Save image", () => act("saved", save)] : ["Skip to share card", () => setSlide(YEARLY_SUMMARY_SLIDE)],
    ["Copy image", () => act("copied", () => copyPng(wrapped, shown), "Image copied.")],
  ];
  const clickableCanvas = (isYear && !onSummary)
    || (isYear && onSummary && chartHover && chartModeCount > 1)
    || (!isYear && tokensHover && tokenModeCount > 1);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* Sized by the window's height too: zoomed in (Cmd+=), a short window cut off the title and the buttons.
          192px = 54 title + 80 buttons + 2 border + 56 margin, which leaves room for a second footer row. Never narrower
          than its controls (340px). The scroll is only for a window too short even for that. */}
      <DialogContent aria-describedby={undefined} className="@container max-h-[calc(100vh_-_24px)] max-w-[min(1168px,calc(100vw_-_48px),max(340px,calc((100vh_-_192px)_*_16_/_9)))] gap-0 overflow-x-hidden overflow-y-auto p-0">
        <div className="flex h-[54px] items-center justify-between gap-4 border-b border-border/60 px-6 pr-12">
          <DialogTitle className={cn("min-w-0 truncate text-[15px] font-semibold", isYear && "@max-[680px]:sr-only")}>Your {name} in Cloudroom</DialogTitle>
          {isYear ? (
            <div className="flex min-w-0 items-center gap-2.5">
              <button
                type="button"
                aria-label="Previous slide"
                disabled={slide === 0}
                onClick={() => setSlide((current) => Math.max(0, current - 1))}
                className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded border border-border/80 text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-35"
              >
                <Icon name="ChevronLeft" className="size-3.5" />
              </button>
              <div className="flex w-44 min-w-0 items-center gap-1.5" role="tablist" aria-label="Yearly Wrapped slides">
                {Array.from({ length: YEARLY_SLIDE_COUNT }, (_, step) => (
                  <button
                    key={step}
                    type="button"
                    role="tab"
                    aria-selected={step === slide}
                    aria-label={`Slide ${step + 1} of ${YEARLY_SLIDE_COUNT}`}
                    onClick={() => setSlide(step)}
                    className="flex h-4 flex-1 cursor-pointer items-center"
                  >
                    <span className={cn("h-[3px] w-full transition-colors", step <= slide ? "bg-primary" : "bg-muted-foreground/25")} />
                  </button>
                ))}
              </div>
              {onSummary ? (
                <button
                  type="button"
                  aria-label="Replay story"
                  onClick={() => setSlide(0)}
                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded border border-border/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Icon name="RotateCcw" className="size-3" />
                </button>
              ) : (
                <button
                  type="button"
                  aria-label="Next slide"
                  onClick={() => setSlide((current) => Math.min(YEARLY_SUMMARY_SLIDE, current + 1))}
                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded border border-border/80 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Icon name="ChevronRight" className="size-3.5" />
                </button>
              )}
            </div>
          ) : null}
          {secondaryPeriod ? (
            <div className="inline-flex shrink-0 items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs">
              {[primaryPeriod, secondaryPeriod].map((period) => (
                <button
                  key={period}
                  type="button"
                  disabled={loadingPeriod && selectedPeriod === period}
                  onClick={() => selectPeriod(period)}
                  className={cn(
                    "cursor-pointer rounded-[5px] px-2.5 py-1 transition-colors",
                    selectedPeriod === period
                      ? "bg-background font-semibold text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {wrappedMonthName(period)}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <canvas
          ref={setCanvas}
          role="img"
          aria-label={`Your ${name} in Cloudroom: ${wrapped.agents} agents started`}
          className={cn("block w-full bg-[#111111]", clickableCanvas && "cursor-pointer")}
          style={{ aspectRatio: `${WRAPPED_CARD.width} / ${WRAPPED_CARD.height}` }}
          onPointerMove={(event) => {
            if (!canvas) return;
            if (isYear) {
              setChartHover(onSummary && chartModeCount > 1 && hitRect(canvas, event.clientX, event.clientY, wrappedYearlyChartHitRect(wrapped)));
            } else if (tokenModeCount > 0) {
              setTokensHover(hitRect(canvas, event.clientX, event.clientY, wrappedTokensHitRect(wrapped)));
            }
          }}
          onPointerLeave={() => { setTokensHover(false); setChartHover(false); }}
          onClick={(event) => {
            if (!canvas) return;
            if (isYear && !onSummary) {
              const rect = canvas.getBoundingClientRect();
              const goBack = rect.width > 0 && event.clientX - rect.left < rect.width * 0.25 && slide > 0;
              setSlide((current) => goBack ? Math.max(0, current - 1) : Math.min(YEARLY_SUMMARY_SLIDE, current + 1));
              return;
            }
            if (isYear && onSummary && chartModeCount > 1 && hitRect(canvas, event.clientX, event.clientY, wrappedYearlyChartHitRect(wrapped))) {
              setChartMode((mode) => (mode + 1) % chartModeCount);
              return;
            }
            if (!isYear && tokenModeCount > 1 && hitRect(canvas, event.clientX, event.clientY, wrappedTokensHitRect(wrapped))) {
              animRef.current.flash = 1;
              setTokensMode((mode) => (mode + 1) % tokenModeCount);
            }
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <p role="status" className={cn("text-xs", message ? "font-medium text-primary-text" : "text-muted-foreground @max-[560px]:hidden")}>
            {message ?? (onSummary ? "Made on this computer. Nothing is uploaded until you share." : `Slide ${slide + 1} of ${YEARLY_SLIDE_COUNT} · Click or press arrow keys to continue.`)}
          </p>
          <div className="ml-auto flex items-center gap-6 @max-[560px]:gap-3">
            {/* Every slide can be copied and shared (David, 2027-01-01). These stay quiet text links, so Share and Next stand out. */}
            {links.map(([label, run]) => (
              <button key={label} type="button" disabled={stale} onClick={run} className={cn("cursor-pointer text-[13px] whitespace-nowrap text-muted-foreground underline-offset-4 hover:text-foreground hover:underline disabled:pointer-events-none disabled:opacity-50", label === "Skip to share card" && "@max-[560px]:hidden")}>{label}</button>
            ))}
            <div className="flex items-center gap-3">
              {/* The X logo is the name, so the label never spells it out. */}
              <Button aria-label="Share on X" variant={onSummary ? "default" : "outline"} disabled={sharing || stale} className={FOOTER_BUTTON} onClick={() => act("shared", share)}>
                {shareStage === "preparing" ? "Preparing..."
                  : shareStage === "copied" ? `Copied · Paste (${pasteKey})`
                  : <>Share on<svg viewBox="0 0 24 24" fill="currentColor" className="size-4" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg></>}
              </Button>
              {onSummary ? null : (
                <Button className={FOOTER_BUTTON} onClick={() => setSlide((current) => Math.min(YEARLY_SUMMARY_SLIDE, current + 1))}>
                  Next<Icon name="ArrowRight" className="size-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function Wrapped() {
  const compact = useIsCompactViewport();
  // A bottom sheet suits a tall, narrow screen. A zoomed-in window is short and wide: a sheet would cut off the picture and the buttons.
  const sheet = useMediaQuery("(max-width: 767px) and (orientation: portrait)");
  const [periods, setPeriods] = useState(currentPeriods);
  const { primary: month, secondary } = periods;
  const [selectedPeriod, setSelectedPeriod] = useState(month);
  const answered = useAtomValue(answeredAtom);
  const answer = useSetAtom(answerAtom);
  const [waited, setWaited] = useState(false);
  const [open, setOpen] = useAtom(openAtom);
  const setWrapped = useSetAtom(wrappedAtom);
  const pending = answered !== month && !compact;

  // Keep selectedPeriod aligned when the month rolls over or when the Story closes.
  useEffect(() => {
    if (!open) setSelectedPeriod(month);
  }, [month, open]);

  // An app left open over the 1st notices the new period when its window is shown again.
  useEffect(() => {
    const check = () => { if (document.visibilityState === "visible") setPeriods(currentPeriods()); };
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setWaited(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, [pending]);

  const stored = useMemo(() => saved(month), [month]);
  const fetchPeriod = async (period: string, signal: AbortSignal): Promise<WrappedData> => {
    // That period's own UTC offset: a clock change since then would shift every hour by one. The period's real end
    // (the next month's or year's local midnight) tells the server when it is over, so its numbers can be kept (#3123).
    const [year, index = 12] = period.split("-").map(Number) as [number, number?];
    const url = `${PATH}?month=${period}&utcOffsetMinutes=${-wrappedMidMonth(period).getTimezoneOffset()}&monthEnd=${new Date(year, index, 1).getTime()}`;
    // A load cut off by a dropped connection (Connect's relay answers 504 after 30 s) is asked again once,
    // as soon as the app is connected again.
    let response = await fetchWithAppSurface(url, { signal }).catch((error: unknown) => { if (signal.aborted) throw error; return null; });
    if (response === null || response.status >= 502) { await connected(signal); response = await fetchWithAppSurface(url, { signal }); }
    if (!response.ok) throw new Error("Wrapped is unavailable.");
    const data = await response.json() as WrappedData;
    if (period === month) getLocalStorage()?.setItem(SAVED_KEY, JSON.stringify(data));
    return data;
  };

  // Worked out once per period for the card, or when the Story opens and this app run has no answer yet.
  const primaryQuery = useQuery<WrappedData>({
    queryKey: ["cloudroom-wrapped", month], staleTime: Infinity, retry: false,
    enabled: open || (pending && waited && stored === null),
    queryFn: ({ signal }) => fetchPeriod(month, signal),
  });

  // In January, December-only Wrapped loads on demand when the user flips the 2026 | December switch.
  const secondaryQuery = useQuery<WrappedData>({
    queryKey: ["cloudroom-wrapped", secondary], staleTime: Infinity, retry: false,
    enabled: open && secondary !== null && selectedPeriod === secondary,
    queryFn: ({ signal }) => fetchPeriod(secondary!, signal),
  });

  // Opening the Story asks again for a rank it missed: the website was slow or offline, or the period wasn't over everywhere.
  const missingPrimaryRank = primaryQuery.data?.top === null;
  useEffect(() => {
    if (open && missingPrimaryRank) void primaryQuery.refetch();
    // oxlint-disable-next-line react/exhaustive-deps -- once per opening, never again for the answer it brings
  }, [open]);

  const primaryWrapped = primaryQuery.data ?? stored;
  const activeWrapped = secondary !== null && selectedPeriod === secondary
    ? (secondaryQuery.data ?? primaryWrapped)
    : primaryWrapped;
  const worth = primaryWrapped !== null && primaryWrapped.agents >= MIN_AGENTS ? primaryWrapped : null;
  useEffect(() => { setWrapped(worth); }, [setWrapped, worth]);
  const corner = useCorner("wrapped", pending && worth !== null && !open ? month : null);
  const card = corner !== null;
  useEffect(() => {
    if (!card || viewed === month) return;
    viewed = month;
    report(month, "viewed");
  }, [card, month]);

  const name = wrappedMonthName(month);
  const cardSteps = isWrappedYear(month) ? YEARLY_SLIDE_COUNT : 3;
  return (
    <>
      {corner ? (
        <div data-testid="wrapped-card" style={corner.style} className={cn(corner.className, "h-[176px] w-[340px] overflow-hidden rounded-[10px] bg-[#BFFF00] text-[#0a0a0a] shadow-[0_18px_50px_rgba(0,0,0,.65),0_2px_8px_rgba(0,0,0,.5)]")}>
          <button type="button" onClick={() => { report(month, "opened"); corner.answer("opened"); answer({ month, open: true }); }}
            className="absolute inset-0 flex cursor-pointer flex-col px-4 pt-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[#0a0a0a] focus-visible:ring-inset">
            <span className="flex gap-[3px]">
              {Array.from({ length: cardSteps }, (_, step) => <span key={step} className={step === 0 ? "h-[3px] flex-1 bg-[#0a0a0a]" : "h-[3px] flex-1 bg-[#0a0a0a]/20"} />)}
            </span>
            <span className="mt-[11px] block font-mono text-[10px] tracking-[0.16em] uppercase">{name} · Wrapped</span>
            <span className="mt-2 block text-[27px] leading-[1.05] font-extrabold tracking-[-0.045em]">Your {name}<br />is wrapped.</span>
            <span className="absolute bottom-4 left-4 flex h-8 items-center gap-[7px] rounded-[7px] bg-[#0a0a0a] px-3.5 text-[13px] font-semibold text-[#BFFF00]">
              Open<Icon name="ArrowRight" className="size-3.5" aria-hidden="true" />
            </span>
            <img src={cloudUrl} alt="" aria-hidden="true" className="absolute -right-[30px] -bottom-[34px] w-[150px] max-w-none -rotate-[14deg]" />
          </button>
          <button type="button" aria-label="Dismiss" onClick={() => { report(month, "closed"); corner.answer("closed"); answer({ month, open: false }); }}
            className="absolute top-[22px] right-3 flex size-6 cursor-pointer items-center justify-center rounded hover:bg-[#0a0a0a]/10">
            <Icon name="X" className="size-3.5" aria-hidden="true" />
          </button>
        </div>
      ) : null}
      {open && activeWrapped ? (
        <CompactViewportOverrideProvider isCompactViewport={sheet}>
          <Story
            wrapped={activeWrapped}
            primaryPeriod={month}
            secondaryPeriod={secondary}
            selectedPeriod={selectedPeriod}
            loadingPeriod={secondaryQuery.isFetching}
            onSelectPeriod={setSelectedPeriod}
            onClose={() => setOpen(false)}
          />
        </CompactViewportOverrideProvider>
      ) : null}
    </>
  );
}

/** Current Wrapped period (full year in January, last month otherwise) and how to open it. */
function useOpenWrapped() {
  const wrapped = useAtomValue(wrappedAtom);
  const answer = useSetAtom(answerAtom);
  return wrapped && { wrapped, open: () => { report(wrapped.month, "opened"); answer({ month: wrapped.month, open: true }); } };
}

/** Settings → Analytics: opens Wrapped again. */
export function WrappedButton() {
  const wrapped = useOpenWrapped();
  if (!wrapped) return null;
  return (
    <button type="button" onClick={wrapped.open} className="shrink-0 rounded-md px-2.5 py-1 text-sm text-primary-text hover:bg-accent">
      {wrappedMonthName(wrapped.wrapped.month)} Wrapped
    </button>
  );
}

/** Settings → Account: a small copy of the card at the bottom, to open Wrapped any time. */
export function WrappedCover() {
  const wrapped = useOpenWrapped();
  const answered = useAtomValue(answeredAtom);
  if (!wrapped) return null;
  const { month, agents } = wrapped.wrapped;
  const steps = isWrappedYear(month) ? YEARLY_SLIDE_COUNT : 3;
  return (
    <div className="flex justify-center pt-1">
      <button type="button" onClick={wrapped.open}
        className="relative flex h-[58px] w-[300px] cursor-pointer flex-col overflow-hidden rounded-[9px] bg-[#BFFF00] px-3.5 pt-2.5 text-left text-[#0a0a0a] outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex w-[150px] gap-[3px]">
          {Array.from({ length: steps }, (_, step) => <span key={step} className={step === 0 ? "h-[2px] flex-1 bg-[#0a0a0a]" : "h-[2px] flex-1 bg-[#0a0a0a]/20"} />)}
        </span>
        <span className="mt-[7px] block font-mono text-[9px] tracking-[0.16em] uppercase">{wrappedMonthName(month)} · Wrapped</span>
        <span className="mt-0.5 block text-[15px] leading-tight font-extrabold tracking-[-0.03em]">
          {agents.toLocaleString("en-US")} agents. {answered === month ? "Open it again" : "Open it"}
        </span>
        <img src={cloudUrl} alt="" aria-hidden="true" className="absolute -right-[14px] -bottom-[18px] w-[72px] max-w-none -rotate-[14deg]" />
      </button>
    </div>
  );
}
