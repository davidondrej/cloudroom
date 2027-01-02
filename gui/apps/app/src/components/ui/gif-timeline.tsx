import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
} from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { isGifDrawn, isGifOpen, openGif } from "@/lib/gif-player";

const GIF_URL = /\.gif(?:[?#&]|$)/i;

interface GifTimelineProps {
  /** The <img>. It keeps its clicks and its right-click menu. */
  children: ReactNode;
  className?: string;
  /** When the <img> had loaded. */
  loadedAt?: number;
  /** What moves the picture, like zoom. */
  pictureStyle?: CSSProperties;
  src: string;
}

/**
 * A thin line on a GIF's bottom edge while the mouse is over it. Click or drag it to jump around, like in a video player.
 * Other pictures and touch screens only get the <img>.
 */
export function GifTimeline(props: GifTimelineProps) {
  return GIF_URL.test(props.src) ? (
    <SeekableGif key={props.src} {...props} />
  ) : (
    props.children
  );
}

function SeekableGif({
  children,
  className,
  loadedAt,
  pictureStyle,
  src,
}: GifTimelineProps) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playerRef = useRef<ReturnType<typeof openGif> | null>(null);
  const [mountedAt] = useState(() => performance.now());
  const shownAtRef = useRef<number | null>(null);
  const [isOpen, setIsOpen] = useState(() => isGifOpen(src));
  const [isReady, setIsReady] = useState(false);
  // Full size opens with our picture, so the browser's own frame never flashes up first.
  const [isDrawn, setIsDrawn] = useState(() => isGifDrawn(src));
  const [isHeld, setIsHeld] = useState(false);

  // A browser starts a GIF once it has loaded and shows, and never tells which frame it is on. So we keep the time.
  // Out of sight, the <img> takes over again.
  useEffect(() => {
    let wasHidden = false;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) {
        shownAtRef.current ??= wasHidden ? entry.time : 0;
      } else {
        wasHidden = true;
        setIsOpen(false);
      }
    });
    observer.observe(rootRef.current!);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!isOpen) return;
    const startedAt = Math.max(loadedAt ?? mountedAt, shownAtRef.current ?? 0);
    const player = openGif(src, startedAt);
    const view = {
      canvas: canvasRef.current!,
      onReady: () => setIsReady(true),
      onDraw: () => setIsDrawn(true),
      onTime: (share: number) => {
        // Nobody sees the line otherwise, and moving it redraws the window.
        if (rootRef.current?.matches(":hover"))
          rootRef.current.style.setProperty("--at", `${share * 100}%`);
      },
    };
    player.add(view);
    playerRef.current = player;
    return () => {
      player.remove(view);
      setIsReady(false);
      setIsDrawn(false);
      setIsHeld(false);
    };
    // `loadedAt` and `mountedAt` only matter when it opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, src]);

  const holdAt = (event: PointerEvent) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    playerRef.current?.hold((event.clientX - left) / width);
  };

  return (
    <span
      ref={rootRef}
      className={cn(
        "group/gif relative",
        isDrawn && "[&>img]:[object-position:-99999px]",
        className,
      )}
      // Not "enter": React misses it when the full-size view swaps the picture under a resting mouse.
      onPointerOver={(event) => {
        if (event.pointerType === "mouse") setIsOpen(true);
      }}
    >
      {children}
      {isOpen ? (
        <>
          <canvas
            ref={canvasRef}
            aria-hidden
            data-over-picture=""
            className={cn(
              "pointer-events-none absolute inset-0 size-full",
              !isDrawn && "invisible",
            )}
            style={pictureStyle}
          />
          <span
            aria-hidden
            data-over-picture=""
            className={cn(
              "group/line absolute inset-x-0 bottom-0 flex h-[min(24px,25%)] cursor-pointer touch-none select-none items-end opacity-0 transition-opacity duration-150",
              isReady ? "group-hover/gif:opacity-100" : "pointer-events-none",
              isHeld && "opacity-100",
            )}
            // Keeps the cursor in the message box.
            onMouseDown={(event) => event.preventDefault()}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              setIsHeld(true);
              holdAt(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                holdAt(event);
            }}
            onLostPointerCapture={() => {
              setIsHeld(false);
              playerRef.current?.release();
            }}
          >
            {/* Gray with a soft shadow, so it shows on dark and on light pictures. */}
            <span className="relative h-[3px] w-full bg-neutral-500/60 shadow-[0_-1px_5px_rgb(0_0_0/.7)] transition-[height] duration-150 group-hover/line:h-[5px]">
              <span className="absolute inset-y-0 left-0 w-(--at) bg-white" />
              <span className="absolute left-(--at) top-1/2 size-[13px] -translate-x-1/2 -translate-y-1/2 scale-0 rounded-full bg-white shadow-[0_0_4px_rgb(0_0_0/.6)] transition-transform duration-150 group-hover/line:scale-100" />
            </span>
          </span>
        </>
      ) : null}
    </span>
  );
}
