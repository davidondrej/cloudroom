import { useEffect, useRef } from "react";
import { useLocation } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { usePromptDraftHasInput } from "@/hooks/usePromptDraftStorage";
import { useOnboardingOpen, usePopup, usePopupState } from "@/lib/popups";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

/** The year-end half-price offer (ADR 20261222-084239). The website decides who gets it, and its page takes over from
 *  here. It opens only over an empty new-thread screen, so it never covers someone's work. */
export function HalfOffPopup() {
  const { data } = usePopupState();
  const composing = useLocation().pathname === getRootComposeRoutePath(), typed = usePromptDraftHasInput({ kind: "new-thread" });
  const onboarding = useOnboardingOpen(), compact = useIsCompactViewport();
  const popup = usePopup("half_off", data ? data.halfOff === true && composing && !typed && !onboarding && !compact : null);
  return <HalfOffDialog open={popup.open} onClose={() => popup.close()} onUpgrade={() => { popup.close("opened"); openUrlInExternalBrowser("https://www.cloudroom.dev/christmas"); }} />;
}

export function HalfOffDialog({ open, onClose, onUpgrade }: { open: boolean; onClose: () => void; onUpgrade: () => void }) {
  return (
    <Dialog open={open} onOpenChange={onClose}>
      <DialogContent data-testid="half-off-popup" overlayClassName="bg-black/45 backdrop-blur-[4px]"
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
        className="dark block h-[448px] w-[800px] max-w-[calc(100vw-72px)] overflow-hidden rounded-2xl border-foreground/10 bg-[#0c0c0c] p-0 text-[#F5F0E1] shadow-[0_40px_120px_rgba(0,0,0,.7)]">
        <Tree />
        <div className="relative flex h-full flex-col items-start bg-linear-to-r from-[#0c0c0c] from-44% to-transparent to-55% px-11 pt-11 pb-11">
          <p className="font-mono text-[12.5px] tracking-[.17em] text-[#BFFF00]">ENDS DEC 31</p>
          <DialogTitle className="mt-8 text-[78px] leading-none font-extrabold tracking-[-0.055em]">50% off</DialogTitle>
          <DialogDescription className="mt-4 text-[29px] leading-[1.2] font-semibold tracking-[-0.035em] text-[#F5F0E1]">your first month<br />when you upgrade</DialogDescription>
          <TooltipProvider delayDuration={300}><Tooltip>
            <TooltipTrigger asChild>
              <Button onClick={onUpgrade} className="mt-auto h-14 gap-2.5 rounded-[11px] bg-[#BFFF00] px-[30px] text-[18.5px] font-semibold text-black hover:bg-[#d2ff4d]">Upgrade<Icon name="ExternalLink" className="size-5" aria-hidden /></Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">Opens cloudroom.dev/christmas</TooltipContent>
          </Tooltip></TooltipProvider>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Half the width of each row of the tree, from the top, then its lights by row and column. */
const ROWS = [0, 1, 2, 3, 2, 3, 4, 5, 3, 4, 5, 6, 7];
const LIGHTS: Record<string, string> = Object.fromEntries([["#ff5a4a", "6,1 10,-3 11,4 14,2 16,-6 16,3 12,-1"], ["#ffc23d", "7,-2 11,0 14,-5 15,5"], ["#7fa2ff", "9,2 13,-3 16,-1 8,0"]]
  .flatMap(([color = "", at = ""]) => at.split(" ").map((key) => [key, color])));
const PITCH = 21, SIZE = 16, COLS = 21, MIDDLE = 11, LEFT = 366, GROUND = 19, STAR_AT = 2.45, PULSE = 1.55;
/** Seconds until the tree stands and its star has pulsed twice. Then drawing stops: v218 redrew all night when left open. */
const END = STAR_AT + 2 * PULSE;

/** Activity squares fall like snow and stack into a Christmas tree, then hold still. */
function Tree() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current, g = canvas?.getContext("2d");
    if (!canvas || !g) return;
    const scale = window.devicePixelRatio || 1, start = performance.now(), still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    canvas.width = 800 * scale; canvas.height = 448 * scale;
    g.scale(scale, scale); g.translate(LEFT, -6);
    const square = (x: number, y: number, color: string, alpha: number, glow = 0, size = SIZE) => {
      g.globalAlpha = alpha; g.fillStyle = g.shadowColor = color; g.shadowBlur = glow * scale;
      g.beginPath(); g.roundRect(x * PITCH + (SIZE - size) / 2, y * PITCH + (SIZE - size) / 2, size, size, 3.4); g.fill();
    };
    const squares = ROWS.flatMap((half, row) => Array.from({ length: 2 * half + 1 }, (_, i) => ({ x: MIDDLE + i - half, y: row + 4, light: LIGHTS[`${row + 4},${i - half}`], shade: 0.42 + 0.19 * Math.floor(Math.random() * 4), phase: Math.random() })))
      .sort((a, b) => b.y - a.y || a.phase - b.phase).map((one, i, all) => ({ ...one, at: 0.35 + (i / all.length) * 1.75 + one.phase * 0.12 }));
    const snow = Array.from({ length: COLS }, () => 0.72 + 0.28 * Math.random());
    const flakes = Array.from({ length: 34 }, (_, i) => ({ x: i % COLS, y: Math.random() * GROUND, speed: 5 + 5 * Math.random(), alpha: 0.16 + 0.34 * Math.random() }));
    let frame = 0;
    const paint = () => {
      const t = still ? END : Math.min(END, (performance.now() - start) / 1000), moving = t < END;
      g.clearRect(-LEFT, 0, 800, 460);
      for (let y = 0; y < 22; y++) for (let x = 0; x < COLS; x++) square(x, y, y < GROUND ? "#F5F0E1" : "#f2f6fa", y < GROUND ? 0.075 : snow[x] ?? 1);
      for (const { x, y, speed, alpha } of flakes) { const row = Math.floor((y + t * speed) % GROUND); square(x, row, "#fff", alpha); if (row) square(x, row - 1, "#fff", alpha * 0.35); }
      for (const x of [-1, 0, 1]) for (const y of [1, 2]) square(MIDDLE + x, GROUND - y, "#b07a4a", 0.85);
      for (const { x, y, at, light, shade, phase } of squares) {
        const left = at - t, twinkle = 0.5 + 0.5 * Math.sin((t * 1.25 + phase) * 6.28);
        if (left > 0.34) continue;
        if (left > 0) { square(x, Math.round(y * (1 - left / 0.34)), "#d9ff66", 0.9); continue; }
        square(x, y, light ?? "#BFFF00", light ? 0.7 + 0.3 * twinkle : shade, light ? 14 * twinkle : 0);
        if (left > -0.32) square(x, y, "#fff", 0.85 * (1 + left / 0.32));
      }
      if (t > STAR_AT) {
        const ping = ((t - STAR_AT) % PULSE) / PULSE, ring = SIZE * (1 + 2.1 * (1 - (1 - ping) ** 3)), at = (n: number) => n * PITCH + (SIZE - ring) / 2;
        for (const [x, y] of [[1, 3], [-1, 3], [0, 2]] as const) square(MIDDLE + x, y, "#fff6cf", 0.5);
        square(MIDDLE, 3, "#fffbe6", 1, 26, 18);
        g.shadowBlur = 0; g.globalAlpha = 0.7 * (1 - ping) ** 1.6; g.strokeStyle = "#fff3b0"; g.lineWidth = 1.6;
        if (moving) { g.beginPath(); g.roundRect(at(MIDDLE), at(3), ring, ring, 6); g.stroke(); }
      }
      if (moving) frame = requestAnimationFrame(paint);
    };
    paint();
    return () => cancelAnimationFrame(frame);
  }, []);
  return <canvas ref={ref} aria-hidden className="absolute inset-0 h-[448px] w-[800px]" />;
}
