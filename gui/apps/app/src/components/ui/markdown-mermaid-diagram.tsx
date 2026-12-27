import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type PointerEventHandler,
} from "react";
import type { MermaidConfig } from "mermaid";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useAppThemeEpoch } from "@/hooks/useAppTheme";
import type { Theme } from "@/hooks/useTheme";
import { CopyButton } from "./copy-button.js";
import { loadMermaid } from "./markdown-mermaid-loader.js";
import {
  buildMermaidRenderCacheKey,
  MERMAID_SOURCE_RENDER_DEBOUNCE_MS,
  observeMermaidViewportEntry,
  peekMermaidRenderCache,
  readMermaidRenderCache,
  storeMermaidRenderCache,
  type RenderedMermaidDiagram,
} from "./markdown-mermaid-render-cache.js";

interface Point {
  x: number;
  y: number;
}

interface DiagramView {
  offset: Point;
  scale: number;
}

interface DragState {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startOffset: Point;
}

interface TouchPair {
  center: Point;
  distance: number;
}

interface PinchState {
  startCenter: Point;
  startDistance: number;
  startView: DiagramView;
}

interface GestureEventData {
  clientX: number;
  clientY: number;
  scale: number;
}

interface WheelZoomEvent {
  cancelable: boolean;
  clientX: number;
  clientY: number;
  deltaMode: number;
  deltaX: number;
  deltaY: number;
  deltaZ: number;
  preventDefault(): void;
  stopPropagation(): void;
}

type RenderResultState =
  | {
      cacheKey: string;
      diagram: RenderedMermaidDiagram;
      kind: "rendered";
      source: string;
      themeKey: string;
    }
  | { cacheKey: string; kind: "source"; source: string; themeKey: string };

type DisplayedState =
  | { kind: "loading" }
  | { diagram: RenderedMermaidDiagram; kind: "rendered" }
  | { kind: "source" };

const SCALE_MIN = 0.5;
const SCALE_MAX = 4;
const SCALE_STEP = 0.25;
const WHEEL_PX_BY_MODE = [1, 16, 800] as const;
const WHEEL_SENSITIVITY = 0.01;
const WHEEL_FACTOR_MIN = 0.82;
const WHEEL_FACTOR_MAX = 1.22;
const ORIGIN: Point = { x: 0, y: 0 };
const DEFAULT_VIEW: DiagramView = { offset: { x: 0, y: 0 }, scale: 1 };

const DIALOG_CONTENT_CLASS =
  "flex h-[min(84dvh,58rem)] w-full max-w-none gap-0 overflow-hidden border-border bg-background p-0 shadow-sm md:w-[min(96vw,88rem)] [&>button]:right-2 [&>button]:top-2 [&>button]:z-20 [&>button]:flex [&>button]:size-8 [&>button]:items-center [&>button]:justify-center [&>button]:rounded-md [&>button]:bg-surface-scrim/95 [&>button]:text-muted-foreground [&>button]:opacity-100 [&>button]:backdrop-blur-sm [&>button]:hover:bg-state-hover [&>button]:hover:text-foreground";

const MERMAID_THEME_TOKEN_KEYS = {
  "--secondary": ["actorBkg", "labelBoxBkgColor", "mainBkg", "primaryColor"],
  "--muted": ["clusterBkg", "noteBkgColor", "secondaryColor"],
  "--accent": ["tertiaryColor"],
  "--border": [
    "actorBorder",
    "clusterBorder",
    "labelBoxBorderColor",
    "nodeBorder",
    "noteBorderColor",
    "primaryBorderColor",
    "secondaryBorderColor",
    "tertiaryBorderColor",
  ],
  "--foreground": [
    "actorTextColor",
    "labelTextColor",
    "loopTextColor",
    "noteTextColor",
    "primaryTextColor",
    "secondaryTextColor",
    "signalTextColor",
    "tertiaryTextColor",
    "textColor",
  ],
  "--primary": ["lineColor", "signalColor"],
  "--background": ["background", "edgeLabelBackground"],
} as const;

let colorProbeCtx: CanvasRenderingContext2D | null | undefined;

function normalizeToSrgb(cssColor: string): string {
  if (colorProbeCtx === undefined) {
    colorProbeCtx =
      document
        .createElement("canvas")
        .getContext("2d", { willReadFrequently: true }) ?? null;
  }
  if (!colorProbeCtx) return cssColor;
  colorProbeCtx.clearRect(0, 0, 1, 1);
  colorProbeCtx.fillStyle = cssColor;
  colorProbeCtx.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = colorProbeCtx.getImageData(0, 0, 1, 1).data;
  return a === 255
    ? `rgb(${r}, ${g}, ${b})`
    : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

function buildMermaidThemeVariables(): Record<string, string> {
  const rootStyle = getComputedStyle(document.documentElement);
  const probe = document.createElement("span");
  probe.style.cssText =
    "position:absolute;visibility:hidden;pointer-events:none";
  document.body.appendChild(probe);

  try {
    const variables: Record<string, string> = {};
    for (const [token, keys] of Object.entries(MERMAID_THEME_TOKEN_KEYS)) {
      const raw = rootStyle.getPropertyValue(token).trim();
      probe.style.color = "currentColor";
      if (raw) probe.style.color = raw;
      const color = normalizeToSrgb(getComputedStyle(probe).color);
      for (const key of keys) {
        variables[key] = color;
      }
    }
    return variables;
  } finally {
    probe.remove();
  }
}

function createMermaidConfig(preferredTheme: Theme): MermaidConfig {
  return {
    darkMode: preferredTheme === "dark",
    fontFamily: "Inter, sans-serif",
    securityLevel: "strict",
    startOnLoad: false,
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: buildMermaidThemeVariables(),
  };
}

export function clampMermaidScale(scale: number): number {
  return Math.min(SCALE_MAX, Math.max(SCALE_MIN, scale));
}

export function getMermaidWheelZoomFactor({
  deltaMode,
  deltaY,
}: {
  deltaMode: number;
  deltaY: number;
}): number {
  const scalePx = WHEEL_PX_BY_MODE[deltaMode] ?? 1;
  const factor = Math.exp(-deltaY * scalePx * WHEEL_SENSITIVITY);
  return Math.min(WHEEL_FACTOR_MAX, Math.max(WHEEL_FACTOR_MIN, factor));
}

export function getMermaidWheelZoomDelta({
  deltaX,
  deltaY,
  deltaZ,
}: {
  deltaX: number;
  deltaY: number;
  deltaZ: number;
}): number {
  return deltaY !== 0 ? deltaY : deltaX !== 0 ? deltaX : deltaZ;
}

export function shouldHandleMermaidWheelZoom({
  zoomDelta,
}: {
  zoomDelta: number;
}): boolean {
  return zoomDelta !== 0;
}

export function getMermaidGestureEventData({
  event,
}: {
  event: Event;
}): GestureEventData | null {
  const gesture = event as Event & Partial<GestureEventData>;
  if (
    typeof gesture.clientX !== "number" ||
    typeof gesture.clientY !== "number" ||
    typeof gesture.scale !== "number"
  ) {
    return null;
  }
  return {
    clientX: gesture.clientX,
    clientY: gesture.clientY,
    scale: gesture.scale,
  };
}

export function zoomMermaidDiagramView({
  focalPoint,
  nextScale,
  view,
}: {
  focalPoint: Point;
  nextScale: number;
  view: DiagramView;
}): DiagramView {
  const scale = clampMermaidScale(nextScale);
  if (scale === view.scale) return view;
  const ratio = scale / view.scale;
  return {
    offset: {
      x: focalPoint.x - ratio * (focalPoint.x - view.offset.x),
      y: focalPoint.y - ratio * (focalPoint.y - view.offset.y),
    },
    scale,
  };
}

export function pinchMermaidDiagramView({
  pinchState,
  touchPair,
}: {
  pinchState: PinchState;
  touchPair: TouchPair;
}): DiagramView {
  if (pinchState.startDistance <= 0) return pinchState.startView;
  const zoomed = zoomMermaidDiagramView({
    focalPoint: pinchState.startCenter,
    nextScale:
      pinchState.startView.scale *
      (touchPair.distance / pinchState.startDistance),
    view: pinchState.startView,
  });
  return {
    offset: {
      x: zoomed.offset.x + touchPair.center.x - pinchState.startCenter.x,
      y: zoomed.offset.y + touchPair.center.y - pinchState.startCenter.y,
    },
    scale: zoomed.scale,
  };
}

function resolveFocalPoint(
  container: HTMLElement,
  clientX: number,
  clientY: number,
): Point {
  const rect = container.getBoundingClientRect();
  const inside =
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom;
  if (!inside) return ORIGIN;
  return {
    x: clientX - rect.left - rect.width / 2,
    y: clientY - rect.top - rect.height / 2,
  };
}

function readTouchPair(
  container: HTMLElement,
  touches: TouchList,
): TouchPair | null {
  const a = touches.item(0);
  const b = touches.item(1);
  if (!a || !b) return null;
  const rect = container.getBoundingClientRect();
  const midX = rect.left + rect.width / 2;
  const midY = rect.top + rect.height / 2;
  const ax = a.clientX - midX;
  const ay = a.clientY - midY;
  const bx = b.clientX - midX;
  const by = b.clientY - midY;
  return {
    center: { x: (ax + bx) / 2, y: (ay + by) / 2 },
    distance: Math.hypot(ax - bx, ay - by),
  };
}

function DiagramToolbarButton({
  ariaLabel,
  ariaPressed,
  icon,
  onClick,
}: {
  ariaLabel: string;
  ariaPressed?: boolean;
  icon: IconName;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-7 text-muted-foreground"
      onClick={onClick}
      aria-label={ariaLabel}
      aria-pressed={ariaPressed}
    >
      <Icon name={icon} />
    </Button>
  );
}

function MermaidDiagramDialogBody({
  diagram,
  open,
  source,
}: {
  diagram: RenderedMermaidDiagram;
  open: boolean;
  source: string;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const diagramRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<DiagramView>(DEFAULT_VIEW);
  const [drag, setDrag] = useState<DragState | null>(null);
  const svgHtml = useMemo(() => ({ __html: diagram.svg }), [diagram.svg]);
  const viewRef = useRef<DiagramView>(DEFAULT_VIEW);
  const pinchRef = useRef<PinchState | null>(null);
  const gestureRef = useRef<{
    startScale: number;
    startView: DiagramView;
  } | null>(null);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  useEffect(() => {
    if (!open || !diagramRef.current) return;
    diagram.bindFunctions?.(diagramRef.current);
  }, [diagram, open]);

  const applyWheelZoom = useCallback((event: WheelZoomEvent) => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const zoomDelta = getMermaidWheelZoomDelta(event);
    if (!shouldHandleMermaidWheelZoom({ zoomDelta })) return;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();

    const focalPoint = resolveFocalPoint(
      viewport,
      event.clientX,
      event.clientY,
    );
    const factor = getMermaidWheelZoomFactor({
      deltaMode: event.deltaMode,
      deltaY: zoomDelta,
    });
    setView((current) =>
      zoomMermaidDiagramView({
        focalPoint,
        nextScale: current.scale * factor,
        view: current,
      }),
    );
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!open || !viewport) return;

    const controller = new AbortController();
    const { signal } = controller;

    window.addEventListener("wheel", applyWheelZoom, {
      capture: true,
      passive: false,
      signal,
    });

    window.addEventListener(
      "gesturestart",
      (event) => {
        const data = getMermaidGestureEventData({ event });
        if (!data || data.scale <= 0) {
          gestureRef.current = null;
          return;
        }
        if (event.cancelable) event.preventDefault();
        if (pinchRef.current !== null) {
          gestureRef.current = null;
          return;
        }
        gestureRef.current = {
          startScale: data.scale,
          startView: viewRef.current,
        };
        setDrag(null);
      },
      { capture: true, passive: false, signal },
    );

    window.addEventListener(
      "gesturechange",
      (event) => {
        if (pinchRef.current !== null) {
          if (event.cancelable) event.preventDefault();
          return;
        }
        const state = gestureRef.current;
        const data = getMermaidGestureEventData({ event });
        if (!state || !data || state.startScale <= 0 || data.scale <= 0) return;
        if (event.cancelable) event.preventDefault();
        setView(
          zoomMermaidDiagramView({
            focalPoint: resolveFocalPoint(viewport, data.clientX, data.clientY),
            nextScale: state.startView.scale * (data.scale / state.startScale),
            view: state.startView,
          }),
        );
      },
      { capture: true, passive: false, signal },
    );

    window.addEventListener(
      "gestureend",
      () => {
        gestureRef.current = null;
      },
      { capture: true, signal },
    );

    viewport.addEventListener(
      "touchstart",
      (event) => {
        if (event.touches.length < 2) {
          pinchRef.current = null;
          return;
        }
        if (event.cancelable) event.preventDefault();
        const pair = readTouchPair(viewport, event.touches);
        if (!pair) return;
        gestureRef.current = null;
        pinchRef.current = {
          startCenter: pair.center,
          startDistance: pair.distance,
          startView: viewRef.current,
        };
        setDrag(null);
      },
      { passive: false, signal },
    );

    viewport.addEventListener(
      "touchmove",
      (event) => {
        const state = pinchRef.current;
        if (!state || event.touches.length < 2) return;
        if (event.cancelable) event.preventDefault();
        const pair = readTouchPair(viewport, event.touches);
        if (pair)
          setView(
            pinchMermaidDiagramView({ pinchState: state, touchPair: pair }),
          );
      },
      { passive: false, signal },
    );

    const endTouch = (event: TouchEvent) => {
      if (event.touches.length < 2) pinchRef.current = null;
    };
    viewport.addEventListener("touchend", endTouch, { signal });
    viewport.addEventListener("touchcancel", endTouch, { signal });

    return () => {
      controller.abort();
      pinchRef.current = null;
      gestureRef.current = null;
    };
  }, [applyWheelZoom, open]);

  const stepZoom = (delta: number) => {
    setView((current) =>
      zoomMermaidDiagramView({
        focalPoint: ORIGIN,
        nextScale: current.scale + delta,
        view: current,
      }),
    );
  };

  const resetView = () => {
    viewRef.current = DEFAULT_VIEW;
    setView(DEFAULT_VIEW);
    setDrag(null);
    pinchRef.current = null;
    gestureRef.current = null;
  };

  const onPointerDown: PointerEventHandler<HTMLDivElement> = (event) => {
    if (
      !event.isPrimary ||
      pinchRef.current !== null ||
      (event.pointerType === "mouse" && event.button !== 0)
    ) {
      return;
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startOffset: viewRef.current.offset,
    });
  };

  const onPointerMove: PointerEventHandler<HTMLDivElement> = (event) => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    setView((current) => ({
      offset: {
        x: drag.startOffset.x + event.clientX - drag.startClientX,
        y: drag.startOffset.y + event.clientY - drag.startClientY,
      },
      scale: current.scale,
    }));
  };

  const onPointerEnd: PointerEventHandler<HTMLDivElement> = (event) => {
    if (drag?.pointerId !== event.pointerId) return;
    setDrag(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  return (
    <>
      <div className="absolute right-2 top-8 z-10 flex h-8 items-center gap-1 rounded-md bg-surface-scrim/95 p-0.5 backdrop-blur-sm md:right-11 md:top-2">
        <DiagramToolbarButton
          ariaLabel="Zoom out"
          icon="ZoomOut"
          onClick={() => stepZoom(-SCALE_STEP)}
        />
        <DiagramToolbarButton
          ariaLabel="Zoom in"
          icon="ZoomIn"
          onClick={() => stepZoom(SCALE_STEP)}
        />
        <DiagramToolbarButton
          ariaLabel="Reset view"
          icon="RotateCcw"
          onClick={resetView}
        />
        <CopyButton
          text={source}
          label="Copy Mermaid source"
          className="size-7 rounded-md hover:bg-state-hover hover:text-foreground"
          iconClassName="size-4"
        />
      </div>
      <div
        ref={viewportRef}
        className={cn(
          "min-h-0 flex-1 touch-none overflow-hidden bg-surface-recessed",
          drag !== null ? "cursor-grabbing" : "cursor-grab",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onWheelCapture={applyWheelZoom}
      >
        <div className="flex h-full w-full items-center justify-center p-6">
          <div
            ref={diagramRef}
            className="flex h-full w-full select-none items-center justify-center [&_svg]:block [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
            role="img"
            aria-label="Mermaid diagram"
            style={{
              transform: `translate(${view.offset.x}px, ${view.offset.y}px) scale(${view.scale})`,
              transformOrigin: "center center",
            }}
            dangerouslySetInnerHTML={svgHtml}
          />
        </div>
      </div>
    </>
  );
}

export function MarkdownMermaidDiagram({
  preferredTheme,
  source,
}: {
  preferredTheme: Theme;
  source: string;
}) {
  const reactId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const diagramRef = useRef<HTMLDivElement>(null);
  const renderId = useMemo(
    () => `room-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/gu, "")}`,
    [reactId],
  );
  const appThemeEpoch = useAppThemeEpoch();
  const themeKey = `${preferredTheme}\0${appThemeEpoch}`;
  const cacheKey = buildMermaidRenderCacheKey({
    appThemeEpoch,
    preferredTheme,
    source,
  });

  const [initialCacheHit] = useState(() => peekMermaidRenderCache(cacheKey));
  const [settled, setSettled] = useState<RenderResultState | null>(() =>
    initialCacheHit === null
      ? null
      : {
          cacheKey,
          diagram: initialCacheHit,
          kind: "rendered",
          source,
          themeKey,
        },
  );
  const [inViewport, setInViewport] = useState(initialCacheHit !== null);
  const [sourceModeScope, setSourceModeScope] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [dialogSession, setDialogSession] = useState(0);
  const lastSourceRef = useRef<string | null>(
    initialCacheHit === null ? null : source,
  );
  const lastThemeKeyRef = useRef<string | null>(
    initialCacheHit === null ? null : themeKey,
  );

  useEffect(() => {
    const container = containerRef.current;
    if (inViewport || !container) return;
    return observeMermaidViewportEntry(container, () => setInViewport(true));
  }, [inViewport]);

  useEffect(() => {
    if (!inViewport) return;

    const cached = readMermaidRenderCache(cacheKey);
    const isSourceUpdate =
      lastSourceRef.current !== null && lastSourceRef.current !== source;
    const isThemeChange =
      lastThemeKeyRef.current !== null && lastThemeKeyRef.current !== themeKey;
    lastSourceRef.current = source;
    lastThemeKeyRef.current = themeKey;

    let active = true;
    if (cached !== null) {
      queueMicrotask(() => {
        if (!active) return;
        setSettled((current) =>
          current !== null &&
          current.cacheKey === cacheKey &&
          current.kind === "rendered" &&
          current.diagram === cached
            ? current
            : { cacheKey, diagram: cached, kind: "rendered", source, themeKey },
        );
        setSourceModeScope(null);
      });
      return () => {
        active = false;
      };
    }

    if (!isSourceUpdate || isThemeChange) {
      queueMicrotask(() => {
        if (active) setSourceModeScope(null);
      });
    }

    const executeRender = () => {
      loadMermaid()
        .then((mermaid) => {
          if (!active) return null;
          mermaid.initialize(createMermaidConfig(preferredTheme));
          return mermaid.render(renderId, source);
        })
        .then((result) => {
          if (!active || result === null) return;
          const diagram: RenderedMermaidDiagram = {
            bindFunctions: result.bindFunctions,
            svg: result.svg,
          };
          storeMermaidRenderCache(cacheKey, diagram);
          setSettled({
            cacheKey,
            diagram,
            kind: "rendered",
            source,
            themeKey,
          });
        })
        .catch(() => {
          if (!active) return;
          setSettled({ cacheKey, kind: "source", source, themeKey });
        });
    };

    if (!isSourceUpdate) {
      executeRender();
      return () => {
        active = false;
      };
    }

    const timer = window.setTimeout(
      executeRender,
      MERMAID_SOURCE_RENDER_DEBOUNCE_MS,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [cacheKey, inViewport, preferredTheme, renderId, source, themeKey]);

  let displayed: DisplayedState;
  if (settled !== null && settled.cacheKey === cacheKey) {
    displayed = settled;
  } else if (!inViewport) {
    displayed = { kind: "loading" };
  } else {
    const cached = peekMermaidRenderCache(cacheKey);
    if (cached !== null) {
      displayed = { diagram: cached, kind: "rendered" };
    } else if (
      settled !== null &&
      settled.themeKey === themeKey &&
      settled.source !== source
    ) {
      displayed = settled;
    } else {
      displayed = { kind: "loading" };
    }
  }

  const renderedDiagram =
    displayed.kind === "rendered" ? displayed.diagram : null;
  const inlineSvgHtml = useMemo(
    () => (renderedDiagram ? { __html: renderedDiagram.svg } : null),
    [renderedDiagram],
  );
  const sourceToggleActive = sourceModeScope === themeKey;
  const showPreview = renderedDiagram !== null && !sourceToggleActive;
  const showSource =
    displayed.kind === "source" ||
    (renderedDiagram !== null && sourceToggleActive);

  useEffect(() => {
    if (!renderedDiagram || !showPreview || !diagramRef.current) return;
    renderedDiagram.bindFunctions?.(diagramRef.current);
  }, [renderedDiagram, showPreview]);

  const setDialogVisibility = (nextOpen: boolean) => {
    if (nextOpen) setDialogSession((count) => count + 1);
    setDialogOpen(nextOpen);
  };

  return (
    <div
      ref={containerRef}
      className="my-2 overflow-hidden rounded-md border border-border bg-surface-recessed"
    >
      <div className="flex items-center justify-between pl-3 pr-1.5 pt-1.5">
        <span className="font-mono text-xs uppercase text-muted-foreground">
          mermaid
        </span>
        <div className="flex items-center gap-1">
          {renderedDiagram !== null ? (
            <>
              <DiagramToolbarButton
                ariaLabel="Show Mermaid source"
                ariaPressed={sourceToggleActive}
                icon="Code"
                onClick={() =>
                  setSourceModeScope((current) =>
                    current === themeKey ? null : themeKey,
                  )
                }
              />
              <DiagramToolbarButton
                ariaLabel="Open Mermaid diagram"
                icon="Maximize2"
                onClick={() => setDialogVisibility(true)}
              />
            </>
          ) : null}
          <CopyButton text={source} label="Copy Mermaid source" />
        </div>
      </div>
      {showPreview && inlineSvgHtml !== null ? (
        <div className="overflow-x-auto px-3 pb-3 pt-2">
          <div
            ref={diagramRef}
            className="min-w-0 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
            role="img"
            aria-label="Mermaid diagram"
            dangerouslySetInnerHTML={inlineSvgHtml}
          />
        </div>
      ) : null}
      {displayed.kind === "loading" ? (
        <div className="flex min-h-24 items-center justify-center px-3 pb-3 pt-2 text-xs text-muted-foreground">
          Rendering diagram...
        </div>
      ) : null}
      {showSource ? (
        <pre className="overflow-x-auto px-3 pb-3 pt-1">
          <code className="font-mono text-xs language-mermaid">{source}</code>
        </pre>
      ) : null}
      {renderedDiagram !== null ? (
        <Dialog open={dialogOpen} onOpenChange={setDialogVisibility}>
          <DialogContent className={DIALOG_CONTENT_CLASS}>
            <DialogTitle className="sr-only">Mermaid diagram</DialogTitle>
            <DialogDescription className="sr-only">
              Expanded Mermaid diagram preview with zoom and pan controls.
            </DialogDescription>
            <MermaidDiagramDialogBody
              key={dialogSession}
              diagram={renderedDiagram}
              open={dialogOpen}
              source={source}
            />
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}
