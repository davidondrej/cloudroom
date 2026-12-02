import { useEffect, useMemo, useRef, useState } from "react";
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import cloudUrl from "../../../../assets/room-cloud.png";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { getLocalStorage } from "@/lib/browser-storage";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";
import {
  drawWrappedCard,
  renderWrappedOgCanvas,
  wrappedMidMonth,
  wrappedMonthName,
  wrappedTokenModes,
  wrappedTokensHitRect,
  WRAPPED_CARD,
  type Wrapped as Month,
} from "@/lib/wrapped-card";
import { autoCreditWrappedAtom, useReferrals } from "@/components/settings/ReferralsSettingsSection";

// Monthly Wrapped (docs/scopes/wrapped.md): from the 1st, a small card at the top right says last month is wrapped.
// The corner module decides when that card may show (docs/scopes/corner-cards.md).
// A click opens the Story, a three-panel card to save, copy or share on X. Settings → Analytics opens it again.

const PATH = "/api/v1/cloudroom/wrapped";
/** The month whose card was opened or closed on this computer. */
const ANSWERED_KEY = "cloudroom.wrapped.answered";
/** The last month worked out, so it is read from thread history only once. */
const SAVED_KEY = "cloudroom.wrapped.saved";
/** Fewer agents than this is not a month worth wrapping. */
const MIN_AGENTS = 5;
/** The numbers take a few seconds on a big history, so the app starts first. */
const WAIT_MS = 20_000;
const wrappedAtom = atom<Month | null>(null);
const openAtom = atom(false);
const answeredAtom = atom(getLocalStorage()?.getItem(ANSWERED_KEY) ?? "");
/** Opening the Story, from the card or from Settings, or closing the card is the answer: the card is done for that month. */
const answerAtom = atom(null, (_get, set, answer: { month: string; open: boolean }) => {
  getLocalStorage()?.setItem(ANSWERED_KEY, answer.month);
  set(answeredAtom, answer.month);
  if (answer.open) set(openAtom, true);
});
let viewed = "";

/** The month that just ended, in local time: `2026-10`. */
function lastMonth(): string {
  const now = new Date(), first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${first.getFullYear()}-${String(first.getMonth() + 1).padStart(2, "0")}`;
}

function saved(month: string): Month | null {
  try {
    const value = JSON.parse(getLocalStorage()?.getItem(SAVED_KEY) ?? "null") as Month | null;
    return value?.month === month && typeof value.agents === "number" && Array.isArray(value.days) && "tokens" in value ? value : null;
  } catch { return null; }
}

const report = (month: string, action: "viewed" | "opened" | "closed" | "saved" | "copied" | "shared") =>
  void fetchWithAppSurface(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ month, action }) }).catch(() => {});

let cloud: Promise<HTMLImageElement> | null = null;
function loadCloud(): Promise<HTMLImageElement> {
  cloud ??= new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = cloudUrl;
  });
  return cloud;
}

const pngOf = (canvas: HTMLCanvasElement) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("The image could not be made.")), "image/png"));

/** Renders a clean, non-hovered copy of the card for saving or sharing, keeping the user's chosen token view. */
async function exportCanvas(wrapped: Month, tokensMode: number): Promise<HTMLCanvasElement> {
  const [image] = await Promise.all([loadCloud(), document.fonts.load('800 118px "Inter Variable"')]);
  const offscreen = document.createElement("canvas");
  drawWrappedCard(offscreen, wrapped, image, { tokensMode });
  return offscreen;
}
const exportPng = async (wrapped: Month, tokensMode: number): Promise<Blob> => pngOf(await exportCanvas(wrapped, tokensMode));
const copyPng = (wrapped: Month, tokensMode: number) =>
  navigator.clipboard.write([new ClipboardItem({ "image/png": exportPng(wrapped, tokensMode) })]);
const pasteShortcut = () => (typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.userAgent) ? "⌘V" : "Ctrl+V");

function hitTokensRow(canvas: HTMLCanvasElement, clientX: number, clientY: number, wrapped: Month): boolean {
  const hit = wrappedTokensHitRect(wrapped);
  if (!hit) return false;
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const x = ((clientX - rect.left) / rect.width) * WRAPPED_CARD.width;
  const y = ((clientY - rect.top) / rect.height) * WRAPPED_CARD.height;
  return x >= hit.x && x <= hit.x + hit.width && y >= hit.y && y <= hit.y + hit.height;
}

function Story({ wrapped, onClose }: { wrapped: Month; onClose: () => void }) {
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shareStage, setShareStage] = useState<"idle" | "preparing" | "copied">("idle");
  const uploadedRef = useRef<{ key: string; url: string } | null>(null);
  const autoCreditWrapped = useAtomValue(autoCreditWrappedAtom);
  const referralLink = useReferrals().data?.link ?? null;
  const name = wrappedMonthName(wrapped.month);
  const pasteKey = pasteShortcut();
  const tokenModeCount = useMemo(() => wrappedTokenModes(wrapped.tokens).length, [wrapped.tokens]);
  const [tokensMode, setTokensMode] = useState(0);
  const [tokensHover, setTokensHover] = useState(false);
  const animRef = useRef({ hover: 0, flash: 0, targetHover: 0, mode: 0, cloud: null as HTMLImageElement | null, raf: 0 });
  useEffect(() => {
    const anim = animRef.current;
    anim.targetHover = tokensHover ? 1 : 0;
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
          tokensMode: anim.mode,
          tokensHoverProgress: anim.hover,
          tokensFlash: anim.flash,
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
      void Promise.all([loadCloud(), document.fonts.load('800 118px "Inter Variable"')]).then(([image]) => {
        if (!live) return;
        anim.cloud = image;
        start();
      }, () => {});
    }
    return () => {
      live = false;
      if (anim.raf) { cancelAnimationFrame(anim.raf); anim.raf = 0; }
    };
  }, [canvas, wrapped, tokensHover, tokensMode]);

  // What the last button did, shown in the Story itself: a toast would cover these buttons.
  const [status, setStatus] = useState<string | null>(null);
  const act = (action: "saved" | "copied" | "shared", work: () => Promise<void>, done?: string) => {
    if (!canvas) return;
    report(wrapped.month, action);
    void work().then(() => { if (done !== undefined) setStatus(done); }, () => setStatus("That didn't work. Try again."));
  };
  const save = async () => {
    const link = document.createElement("a"), url = URL.createObjectURL(await exportPng(wrapped, tokensMode));
    link.href = url;
    link.download = `cloudroom-wrapped-${wrapped.month}.png`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  // X can't pre-attach a native photo via URL: upload a 2:1 card so the link renders the image automatically,
  // and copy the full 16:9 PNG to the clipboard so pressing Cmd+V/Ctrl+V replaces the card with a native photo.
  const share = async () => {
    if (sharing) return;
    const copiedPromise = copyPng(wrapped, tokensMode).then(() => true, () => false);
    const ref = autoCreditWrapped && referralLink ? referralLink : null;
    const cacheKey = `${wrapped.month}\n${wrapped.top ?? ""}\n${tokensMode}\n${ref ?? ""}`;
    const uploadPromise = uploadedRef.current?.key === cacheKey
      ? Promise.resolve(uploadedRef.current.url)
      : exportCanvas(wrapped, tokensMode).then((clean) => fetchWithAppSurface(`${PATH}/share`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ month: wrapped.month, image: renderWrappedOgCanvas(clean).toDataURL("image/png"), ref }),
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
      // In the desktop app, pause briefly so the user sees the paste hint before the browser takes focus.
      if (copied && getRoomDesktopInfo() !== null) {
        setShareStage("copied");
        await new Promise((resolve) => setTimeout(resolve, 650));
      }
      const fallbackUrl = ref ? ref.replace(/^https?:\/\//, "") : "cloudroom.dev/wrapped";
      const shareUrl = uploadedUrl ?? fallbackUrl;
      const text = `My ${name} in Cloudroom: ${wrapped.agents.toLocaleString("en-US")} agents started${wrapped.hours > 0 ? `, ${wrapped.hours} hours` : ""}.\n\n${shareUrl}`;
      openUrlInExternalBrowser(`https://x.com/intent/post?text=${encodeURIComponent(text)}`);
    } finally {
      setSharing(false);
      setShareStage("idle");
    }
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* Sized by the window's height too: zoomed in (Cmd+=), a short window cut off the title and the buttons.
          184px = 54 title + 80 buttons + 2 border + 48 margin. The scroll is only for a window too short even for that. */}
      <DialogContent aria-describedby={undefined} className="max-h-[calc(100vh_-_24px)] max-w-[min(1168px,calc(100vw_-_48px),calc((100vh_-_184px)_*_16_/_9))] gap-0 overflow-x-hidden overflow-y-auto p-0">
        <div className="flex h-[54px] items-center px-6">
          <DialogTitle className="text-[15px] font-semibold">Your {name} in Cloudroom</DialogTitle>
        </div>
        <canvas
          ref={setCanvas}
          role="img"
          aria-label={`Your ${name} in Cloudroom: ${wrapped.agents} agents started`}
          className={cn("block w-full bg-[#111111]", tokensHover && tokenModeCount > 1 && "cursor-pointer")}
          style={{ aspectRatio: `${WRAPPED_CARD.width} / ${WRAPPED_CARD.height}` }}
          onPointerMove={(event) => {
            if (!canvas || tokenModeCount === 0) return;
            setTokensHover(hitTokensRow(canvas, event.clientX, event.clientY, wrapped));
          }}
          onPointerLeave={() => setTokensHover(false)}
          onClick={(event) => {
            if (!canvas || tokenModeCount <= 1) return;
            if (!hitTokensRow(canvas, event.clientX, event.clientY, wrapped)) return;
            animRef.current.flash = 1;
            setTokensMode((mode) => (mode + 1) % tokenModeCount);
          }}
        />
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <p role="status" className={cn("text-xs", status ? "font-medium text-primary-text" : "text-muted-foreground")}>
            {status ?? "Made on this computer. Nothing is uploaded until you share."}
          </p>
          <div className="flex items-center gap-6">
            {/* Saving and copying stay quiet text links: sharing is the point of the Story, so it gets the only button. */}
            {([["Save image", () => act("saved", save)], ["Copy image", () => act("copied", () => copyPng(wrapped, tokensMode), "Image copied.")]] as const).map(([label, run]) => (
              <button key={label} type="button" onClick={run} className="cursor-pointer text-[13px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">{label}</button>
            ))}
            {/* The X logo is the name, so the label never spells it out. */}
            <Button aria-label="Share on X" disabled={sharing} className="h-12 gap-1.5 px-7 text-base font-semibold" onClick={() => act("shared", share)}>
              {shareStage === "preparing" ? "Preparing..."
                : shareStage === "copied" ? `Copied · Paste (${pasteKey})`
                : <>Share on<svg viewBox="0 0 24 24" fill="currentColor" className="size-4" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" /></svg></>}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function Wrapped() {
  const compact = useIsCompactViewport();
  const [month, setMonth] = useState(lastMonth);
  const answered = useAtomValue(answeredAtom);
  const answer = useSetAtom(answerAtom);
  const [waited, setWaited] = useState(false);
  const [open, setOpen] = useAtom(openAtom);
  const setWrapped = useSetAtom(wrappedAtom);
  const pending = answered !== month && !compact;
  // An app left open over the 1st notices the new month when its window is shown again.
  useEffect(() => {
    const check = () => { if (document.visibilityState === "visible") setMonth(lastMonth()); };
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setWaited(true), WAIT_MS);
    return () => clearTimeout(timer);
  }, [pending]);
  const stored = useMemo(() => saved(month), [month]);
  // Worked out once per month for the card, or when the Story opens and this app run has no answer yet.
  const { data, refetch } = useQuery<Month>({
    queryKey: ["cloudroom-wrapped", month], staleTime: Infinity, retry: false,
    enabled: open || (pending && waited && stored === null),
    queryFn: async ({ signal }) => {
      // That month's own UTC offset: a clock change since then would shift every hour by one.
      const response = await fetchWithAppSurface(`${PATH}?month=${month}&utcOffsetMinutes=${-wrappedMidMonth(month).getTimezoneOffset()}`, { signal });
      if (!response.ok) throw new Error("Wrapped is unavailable.");
      const wrapped = await response.json() as Month;
      getLocalStorage()?.setItem(SAVED_KEY, JSON.stringify(wrapped));
      return wrapped;
    },
  });
  // Opening the Story asks again for a rank it missed: the website was slow or offline, or the month wasn't over everywhere.
  const missing = data?.top === null;
  useEffect(() => {
    if (open && missing) void refetch();
    // oxlint-disable-next-line react/exhaustive-deps -- once per opening, never again for the answer it brings
  }, [open]);
  const wrapped = data ?? stored;
  const worth = wrapped !== null && wrapped.agents >= MIN_AGENTS ? wrapped : null;
  useEffect(() => { setWrapped(worth); }, [setWrapped, worth]);
  const corner = useCorner("wrapped", pending && worth !== null && !open ? month : null);
  const card = corner !== null;
  useEffect(() => {
    if (!card || viewed === month) return;
    viewed = month;
    report(month, "viewed");
  }, [card, month]);
  const name = wrappedMonthName(month);
  return (
    <>
      {corner ? (
        <div data-testid="wrapped-card" style={corner.style} className={cn(corner.className, "h-[176px] w-[340px] overflow-hidden rounded-[10px] bg-[#BFFF00] text-[#0a0a0a] shadow-[0_18px_50px_rgba(0,0,0,.65),0_2px_8px_rgba(0,0,0,.5)]")}>
          <button type="button" onClick={() => { report(month, "opened"); corner.answer("opened"); answer({ month, open: true }); }}
            className="absolute inset-0 flex cursor-pointer flex-col px-4 pt-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[#0a0a0a] focus-visible:ring-inset">
            <span className="flex gap-[3px]">
              {[0, 1, 2].map((step) => <span key={step} className={step === 0 ? "h-[3px] flex-1 bg-[#0a0a0a]" : "h-[3px] flex-1 bg-[#0a0a0a]/20"} />)}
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
      {open && wrapped ? <Story wrapped={wrapped} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

/** Last month's Wrapped and how to open it, once that month has been worked out. */
function useOpenWrapped() {
  const wrapped = useAtomValue(wrappedAtom);
  const answer = useSetAtom(answerAtom);
  return wrapped && { wrapped, open: () => { report(wrapped.month, "opened"); answer({ month: wrapped.month, open: true }); } };
}

/** Settings → Analytics: opens last month's Wrapped again. */
export function WrappedButton() {
  const wrapped = useOpenWrapped();
  if (!wrapped) return null;
  return (
    <button type="button" onClick={wrapped.open} className="shrink-0 rounded-md px-2.5 py-1 text-sm text-primary-text hover:bg-accent">
      {wrappedMonthName(wrapped.wrapped.month)} Wrapped
    </button>
  );
}

/** Settings → Account: a small copy of the card at the bottom, to open last month's Wrapped any time. */
export function WrappedCover() {
  const wrapped = useOpenWrapped();
  const answered = useAtomValue(answeredAtom);
  if (!wrapped) return null;
  const { month, agents } = wrapped.wrapped;
  return (
    <div className="flex justify-center pt-1">
      <button type="button" onClick={wrapped.open}
        className="relative flex h-[58px] w-[300px] cursor-pointer flex-col overflow-hidden rounded-[9px] bg-[#BFFF00] px-3.5 pt-2.5 text-left text-[#0a0a0a] outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex w-[150px] gap-[3px]">
          {[0, 1, 2].map((step) => <span key={step} className={step === 0 ? "h-[2px] flex-1 bg-[#0a0a0a]" : "h-[2px] flex-1 bg-[#0a0a0a]/20"} />)}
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
