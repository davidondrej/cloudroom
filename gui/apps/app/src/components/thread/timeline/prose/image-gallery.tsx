import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ImageLightbox } from "@/components/ui/image-lightbox";
import { InlineImageGalleryContext } from "@/components/ui/inline-image-gallery-context";

interface GalleryEntry {
  key: string;
  src: string;
  alt: string;
}

interface GallerySnapshot {
  entries: GalleryEntry[];
  index: number;
}

const OBSERVED_ATTRS = [
  "src",
  "srcset",
  "alt",
  "hidden",
  "inert",
  "aria-hidden",
  "data-image-gallery-clipped",
  "data-timeline-row-id",
  "data-markdown-image-offset",
];

function isVisibleInTimeline(img: HTMLImageElement): boolean {
  if (img.closest('[aria-hidden="true"], [hidden], [inert]')) return false;
  const clipHost = img.closest("[data-image-gallery-clipped]");
  if (!clipHost) return true;
  const hostBox = clipHost.getBoundingClientRect();
  const imgBox = img.getBoundingClientRect();
  return imgBox.top >= hostBox.top && imgBox.bottom <= hostBox.bottom;
}

function mergeGallerySnapshot(
  prev: GallerySnapshot,
  fresh: GalleryEntry[],
): GallerySnapshot {
  const current = prev.entries[prev.index]!;
  const entries = fresh.slice();
  let nextIdx = entries.findIndex((item) => item.key === current.key);
  if (nextIdx >= 0) {
    entries[nextIdx] = current;
  } else {
    const posByKey = new Map(entries.map((item, i) => [item.key, i]));
    nextIdx = Math.min(prev.index, entries.length);
    for (let i = prev.index + 1; i < prev.entries.length; i++) {
      const hit = posByKey.get(prev.entries[i]!.key);
      if (hit !== undefined) {
        nextIdx = hit;
        break;
      }
    }
    entries.splice(nextIdx, 0, current);
  }

  if (
    nextIdx === prev.index &&
    entries.length === prev.entries.length &&
    entries.every((e, i) => {
      const old = prev.entries[i]!;
      return e.key === old.key && e.src === old.src && e.alt === old.alt;
    })
  ) {
    return prev;
  }
  return { entries, index: nextIdx };
}

export function TimelineImageGallery({ children }: { children: ReactNode }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<GallerySnapshot | null>(null);
  const isOpen = snapshot !== null;

  const scanImages = useCallback(() => {
    const found = new Map<HTMLImageElement, GalleryEntry>();
    const seenCounts = new Map<string, number>();
    const nodes =
      rootRef.current?.querySelectorAll<HTMLImageElement>(
        "img[data-markdown-image]",
      ) ?? [];
    for (const img of nodes) {
      const rowId = img
        .closest("[data-timeline-row-id]")
        ?.getAttribute("data-timeline-row-id");
      const offsetOrSrc = img.getAttribute("data-markdown-image-offset") ?? [
        img.getAttribute("src"),
        img.alt,
      ];
      const baseId = JSON.stringify([rowId, offsetOrSrc]);
      const ordinal = seenCounts.get(baseId) ?? 0;
      seenCounts.set(baseId, ordinal + 1);
      if (isVisibleInTimeline(img)) {
        found.set(img, {
          key: `${baseId}:${ordinal}`,
          src: img.currentSrc || img.src,
          alt: img.alt,
        });
      }
    }
    return found;
  }, []);

  const openFromElement = useCallback(
    (img: HTMLImageElement) => {
      const found = scanImages();
      const target = found.get(img);
      if (!target) return;
      const entries = [...found.values()];
      setSnapshot({ entries, index: entries.indexOf(target) });
    },
    [scanImages],
  );

  useEffect(() => {
    const root = rootRef.current;
    if (!isOpen || !root) return;
    let rafId: number | null = null;
    const sync = () => {
      const entries = [...scanImages().values()];
      setSnapshot((prev) => (prev ? mergeGallerySnapshot(prev, entries) : null));
    };
    const schedule = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        sync();
      });
    };
    const mo = new MutationObserver(schedule);
    mo.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRS,
    });
    root.addEventListener("load", schedule, true);
    window.addEventListener("resize", schedule);
    sync();
    return () => {
      mo.disconnect();
      root.removeEventListener("load", schedule, true);
      window.removeEventListener("resize", schedule);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [isOpen, scanImages]);

  const step = (delta: -1 | 1) => {
    const live = [...scanImages().values()];
    setSnapshot((prev) => {
      if (!prev) return null;
      const synced = mergeGallerySnapshot(prev, live);
      const clamped = Math.max(
        0,
        Math.min(synced.entries.length - 1, synced.index + delta),
      );
      return mergeGallerySnapshot({ entries: synced.entries, index: clamped }, live);
    });
  };

  const active = snapshot?.entries[snapshot.index];
  const multiple = snapshot !== null && snapshot.entries.length > 1;

  return (
    <InlineImageGalleryContext.Provider value={openFromElement}>
      <div ref={rootRef} className="contents">
        {children}
      </div>
      <ImageLightbox
        imageSrc={active?.src ?? null}
        imageAlt={active?.alt ?? "Image"}
        title="Timeline image preview"
        hasMultipleImages={multiple}
        previousDisabled={snapshot?.index === 0}
        nextDisabled={
          snapshot !== null && snapshot.index === snapshot.entries.length - 1
        }
        navigationStatus={
          multiple ? `${snapshot.index + 1} / ${snapshot.entries.length}` : undefined
        }
        onClose={() => setSnapshot(null)}
        onPrevious={() => step(-1)}
        onNext={() => step(1)}
      />
    </InlineImageGalleryContext.Provider>
  );
}
