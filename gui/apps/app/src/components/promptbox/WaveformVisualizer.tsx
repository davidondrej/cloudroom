import { useEffect, useRef } from "react";
import { usePrefersReducedMotion } from "@cloudroom/shared-ui/hooks/use-media-query";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { cn } from "@cloudroom/shared-ui/lib/utils";

interface WaveformVisualizerProps {
  stream: MediaStream | null;
  active: boolean;
  className?: string;
}

const BAR_WIDTH = 3;
const BAR_GAP = 2;
const BAR_PITCH = BAR_WIDTH + BAR_GAP;
// One bar per ~33 ms (150 px/s), the old 60 Hz speed, at any frame rate.
const BAR_INTERVAL_MS = 1000 / 30;
const NOISE_FLOOR = 0.006;
const AMPLITUDE_GAIN = 8;
const AMPLITUDE_GAMMA = 0.6;
const IDLE_AMPLITUDE = 0.06;

// One context for all recordings: a new one per recording reopens the audio device, slowly on Windows (#3570).
let sharedAudioContext: AudioContext | null = null;
let audioContextUsers = 0;

function acquireAudioContext(): AudioContext {
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioContext();
    // Waveforms still holding the closed context no longer count toward this one.
    audioContextUsers = 0;
  }
  audioContextUsers += 1;
  return sharedAudioContext;
}

/** The last waveform suspends it, so it stops rendering until the next recording resumes it. */
function releaseAudioContext(audioCtx: AudioContext): void {
  if (audioCtx !== sharedAudioContext) return;
  audioContextUsers -= 1;
  if (audioContextUsers === 0 && audioCtx.state !== "closed") {
    void audioCtx.suspend().catch(() => {});
  }
}

export function WaveformVisualizer({
  stream,
  active,
  className,
}: WaveformVisualizerProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const barsRef = useRef<number[]>([]);
  const prefersReducedMotion = usePrefersReducedMotion();
  const isPointerCoarse = usePointerCoarse();

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let color = "currentColor";
    let cssWidth = 0;
    let cssHeight = 0;
    let barCount = 1;
    let midY = 0;
    let maxHalf = 0;
    let edgeFade = 0;
    let scrollOffset = 0;

    const measure = () => {
      const dpr = window.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      cssWidth = rect.width;
      cssHeight = rect.height;
      canvas.width = Math.max(1, Math.round(cssWidth * dpr));
      canvas.height = Math.max(1, Math.round(cssHeight * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      color = getComputedStyle(canvas).color || color;
      ctx.strokeStyle = color;
      ctx.lineCap = "round";
      ctx.lineWidth = BAR_WIDTH;
      midY = cssHeight / 2;
      maxHalf = Math.max(0, (cssHeight * 0.95 - BAR_WIDTH) / 2);
      edgeFade = cssWidth * 0.15;
      barCount = Math.max(1, Math.floor(cssWidth / BAR_PITCH));
      if (barsRef.current.length > barCount) {
        barsRef.current = barsRef.current.slice(
          barsRef.current.length - barCount,
        );
      }
    };

    const draw = () => {
      ctx.clearRect(0, 0, cssWidth, cssHeight);
      const bars = barsRef.current;
      for (let i = 0; i < bars.length; i++) {
        const amp = bars[bars.length - 1 - i];
        const cx = cssWidth - BAR_WIDTH / 2 - i * BAR_PITCH - scrollOffset;
        if (cx + BAR_WIDTH < 0) break;
        const half = amp * maxHalf;
        ctx.globalAlpha = cx < edgeFade ? Math.max(0.15, cx / edgeFade) : 1;
        ctx.beginPath();
        ctx.moveTo(cx, midY - half);
        ctx.lineTo(cx, midY + half);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    const observeResize = (onResize: () => void): ResizeObserver | null => {
      if (typeof ResizeObserver === "undefined") return null;
      const observer = new ResizeObserver(onResize);
      observer.observe(canvas);
      return observer;
    };

    const redrawOnResize = () => {
      measure();
      draw();
    };

    measure();

    const audioTrack = stream?.getAudioTracks()[0] ?? null;
    const canAnimate =
      active &&
      audioTrack !== null &&
      typeof window.AudioContext !== "undefined" &&
      !prefersReducedMotion;

    if (!canAnimate || audioTrack === null) {
      if (barsRef.current.length === 0) {
        barsRef.current = Array.from(
          { length: barCount },
          () => IDLE_AMPLITUDE,
        );
      }
      draw();
      const observer = observeResize(redrawOnResize);
      return () => observer?.disconnect();
    }

    if (isPointerCoarse && barsRef.current.length === 0) {
      barsRef.current = Array.from({ length: barCount }, () => IDLE_AMPLITUDE);
    }

    const audioCtx = acquireAudioContext();
    void audioCtx.resume().catch(() => {});
    const analysisTrack = audioTrack.clone();
    const source = audioCtx.createMediaStreamSource(
      new MediaStream([analysisTrack]),
    );
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);

    const timeData = new Uint8Array(analyser.fftSize);
    let rafId = 0;
    let lastBarAt: number | undefined;
    let peak = 0;

    const tick = (now: number) => {
      if (audioCtx.state === "suspended") void audioCtx.resume();
      analyser.getByteTimeDomainData(timeData);
      let sumSquares = 0;
      for (let i = 0; i < timeData.length; i++) {
        const centered = (timeData[i] - 128) / 128;
        sumSquares += centered * centered;
      }
      const rms = Math.sqrt(sumSquares / timeData.length);
      const boosted = Math.max(0, rms - NOISE_FLOOR) * AMPLITUDE_GAIN;
      const amp = Math.min(1, boosted ** AMPLITUDE_GAMMA);
      const ambient = isPointerCoarse
        ? IDLE_AMPLITUDE * (1.5 + 0.5 * Math.sin(now / 400))
        : 0;
      peak = Math.max(peak, amp, ambient);
      // After a long gap (hidden tab), resume instead of catching up.
      if (lastBarAt === undefined || now - lastBarAt > 1000) lastBarAt = now;
      const due = Math.floor((now - lastBarAt) / BAR_INTERVAL_MS);
      if (due > 0) {
        lastBarAt += due * BAR_INTERVAL_MS;
        const bars = barsRef.current;
        for (let i = Math.min(due, barCount); i > 0; i--) bars.push(peak);
        if (bars.length > barCount) bars.splice(0, bars.length - barCount);
        peak = 0;
      }
      scrollOffset = ((now - lastBarAt) / BAR_INTERVAL_MS) * BAR_PITCH;
      draw();
      rafId = requestAnimationFrame(tick);
    };

    const observer = observeResize(redrawOnResize);
    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      source.disconnect();
      analyser.disconnect();
      analysisTrack.stop();
      releaseAudioContext(audioCtx);
    };
  }, [stream, active, prefersReducedMotion, isPointerCoarse]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden
      className={cn("block h-full w-full text-foreground", className)}
    />
  );
}
