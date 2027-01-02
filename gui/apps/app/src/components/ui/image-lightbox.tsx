import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@cloudroom/shared-ui/button";
import { usePersistentOverlayFocus } from "@cloudroom/shared-ui/responsive-overlay";
import { usePortalScopeProps } from "@cloudroom/shared-ui/lib/portal-scope";
import { useBrowserDimmingOverlay } from "@/hooks/useBrowserDimmingModal";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { Icon } from "@cloudroom/shared-ui/icon";
import { GifTimeline } from "./gif-timeline";
import { useImageLightboxZoom } from "./image-lightbox-zoom";

type ImageLightboxKeyAction =
  | "close"
  | "next"
  | "previous"
  | "zoomIn"
  | "zoomOut"
  | "resetZoom";

const ZOOM_KEY_ACTIONS: Record<string, ImageLightboxKeyAction> = {
  "+": "zoomIn",
  "=": "zoomIn",
  "-": "zoomOut",
  "0": "resetZoom",
};

const IMAGE_TRANSPARENCY_CHECKER_BASE =
  "color-mix(in oklch, var(--ink) 5%, var(--canvas))";
const IMAGE_TRANSPARENCY_CHECKER_MARK =
  "color-mix(in oklch, var(--ink) 14%, var(--canvas))";

export const IMAGE_TRANSPARENCY_CHECKER_STYLE: CSSProperties = {
  backgroundColor: IMAGE_TRANSPARENCY_CHECKER_BASE,
  backgroundImage: `conic-gradient(${IMAGE_TRANSPARENCY_CHECKER_MARK} 25%, ${IMAGE_TRANSPARENCY_CHECKER_BASE} 0 50%, ${IMAGE_TRANSPARENCY_CHECKER_MARK} 0 75%, ${IMAGE_TRANSPARENCY_CHECKER_BASE} 0)`,
  backgroundSize: "16px 16px",
};

interface ImageLightboxKeyActionInput {
  event: Pick<
    KeyboardEvent,
    "altKey" | "ctrlKey" | "defaultPrevented" | "key" | "metaKey"
  >;
  hasNavigation: boolean;
}

interface WrappedImageIndexInput {
  currentIndex: number;
  direction: "next" | "previous";
  itemCount: number;
}

interface ImageLightboxProps {
  hasMultipleImages?: boolean;
  previousDisabled?: boolean;
  nextDisabled?: boolean;
  navigationStatus?: string;
  imageAlt: string;
  imageSrc: string | null;
  isOpen?: boolean;
  onClose: () => void;
  onNext?: () => void;
  onPrevious?: () => void;
  title: string;
}

export function getImageLightboxKeyAction({
  event,
  hasNavigation,
}: ImageLightboxKeyActionInput): ImageLightboxKeyAction | null {
  if (event.defaultPrevented || event.altKey) {
    return null;
  }

  // Cmd/Ctrl +, −, 0 zoom the image, since app zoom can't enlarge it.
  if (event.ctrlKey || event.metaKey) {
    return ZOOM_KEY_ACTIONS[event.key] ?? null;
  }

  if (event.key === "Escape") {
    return "close";
  }

  if (!hasNavigation) {
    return null;
  }

  if (event.key === "ArrowLeft") {
    return "previous";
  }

  if (event.key === "ArrowRight") {
    return "next";
  }

  return null;
}

export function getWrappedImageIndex({
  currentIndex,
  direction,
  itemCount,
}: WrappedImageIndexInput): number {
  if (itemCount <= 0) {
    return currentIndex;
  }
  if (direction === "previous") {
    return currentIndex === 0 ? itemCount - 1 : currentIndex - 1;
  }
  return currentIndex === itemCount - 1 ? 0 : currentIndex + 1;
}

export function ImageLightbox({
  hasMultipleImages = false,
  previousDisabled = false,
  nextDisabled = false,
  navigationStatus,
  imageAlt,
  imageSrc,
  isOpen,
  onClose,
  onNext,
  onPrevious,
  title,
}: ImageLightboxProps) {
  const isVisible = isOpen ?? imageSrc !== null;
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  useLayoutEffect(() => {
    closeRef.current = onClose;
  }, [onClose]);
  const requestClose = useCallback(() => closeRef.current(), []);
  const titleId = useId();
  const scopeProps = usePortalScopeProps();
  useBrowserDimmingOverlay(isVisible);
  usePersistentOverlayFocus({
    open: isVisible,
    panelRef,
    requestClose,
  });
  const zoom = useImageLightboxZoom(panelRef, isVisible ? imageSrc : null);
  const { zoomByKey } = zoom;
  const hasNavigation =
    hasMultipleImages && onPrevious !== undefined && onNext !== undefined;

  // "Add to Chat" from the image context menu closes the preview so the user can keep typing.
  useEffect(() => {
    if (!isVisible) return;
    return getRoomDesktopInfo()?.onAddImageToChat?.(requestClose);
  }, [isVisible, requestClose]);

  useEffect(() => {
    if (!isVisible) {
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      const action = getImageLightboxKeyAction({
        event,
        hasNavigation,
      });
      if (!action) {
        return;
      }

      switch (action) {
        case "close":
          event.preventDefault();
          onClose();
          return;
        case "previous":
          if (!onPrevious || previousDisabled) {
            return;
          }
          event.preventDefault();
          onPrevious();
          return;
        case "next":
          if (!onNext || nextDisabled) {
            return;
          }
          event.preventDefault();
          onNext();
          return;
        case "zoomIn":
        case "zoomOut":
        case "resetZoom":
          if (zoomByKey(action)) event.preventDefault();
          return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [hasNavigation, isVisible, onClose, onNext, onPrevious, nextDisabled, previousDisabled, zoomByKey]);

  if (!isVisible) {
    return null;
  }

  return createPortal(
    <div
      ref={panelRef}
      {...scopeProps}
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex h-dvh w-full cursor-zoom-out items-center overflow-hidden justify-center bg-black/70 p-4 outline-none animate-in fade-in-0 duration-150 motion-reduce:animate-none"
      onClick={(event) => {
        if (zoom.consumeDragClick()) return;
        if (
          event.target === event.currentTarget ||
          (event.target instanceof HTMLImageElement && !zoom.isZoomed)
        ) {
          onClose();
        }
      }}
    >
      <h2 id={titleId} className="sr-only">
        {title}
      </h2>
      {imageSrc ? (
        <GifTimeline
          className="max-w-full"
          pictureStyle={zoom.imageStyle}
          src={imageSrc}
        >
          <img
            data-streamer-mode-hide="Picture"
            ref={zoom.imageRef}
            src={imageSrc}
            alt={imageAlt}
            draggable={zoom.isZoomed ? false : undefined}
            style={{ ...IMAGE_TRANSPARENCY_CHECKER_STYLE, ...zoom.imageStyle }}
            className="max-h-[82dvh] max-w-full object-contain"
            {...zoom.imageHandlers}
          />
        </GifTimeline>
      ) : (
        <div
          role="status"
          aria-label="Loading image"
          className="flex size-32 flex-col items-center justify-center gap-2 rounded-xl bg-black/35 text-sm text-white/60 sm:size-48"
        >
          <Icon name="Loading" className="size-5 animate-spin" />
          <span>Loading image…</span>
        </div>
      )}

      {hasNavigation ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="absolute left-[max(0.5rem,env(safe-area-inset-left))] top-1/2 size-11 -translate-y-1/2 rounded-full bg-black/45 text-white hover:bg-black/60 hover:text-white disabled:pointer-events-auto"
            onClick={onPrevious}
            disabled={previousDisabled}
            aria-label="Previous image"
          >
            <Icon name="ChevronLeft" className="size-5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-1/2 size-11 -translate-y-1/2 rounded-full bg-black/45 text-white hover:bg-black/60 hover:text-white disabled:pointer-events-auto"
            onClick={onNext}
            disabled={nextDisabled}
            aria-label="Next image"
          >
            <Icon name="ChevronRight" className="size-5" />
          </Button>
        </>
      ) : null}

      {navigationStatus ? (
        <p
          role="status"
          className="absolute bottom-[max(1rem,env(safe-area-inset-bottom))] max-w-full px-4 text-center text-sm text-white"
        >
          {navigationStatus}
        </p>
      ) : null}

      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-[max(0.5rem,env(safe-area-inset-top))] size-11 rounded-full bg-black/45 text-white hover:bg-black/60 hover:text-white"
        onClick={onClose}
        aria-label="Close image preview"
      >
        <Icon name="X" className="size-5" />
      </Button>
    </div>,
    document.body,
  );
}
