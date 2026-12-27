import {
  defaultFaviconColor,
  faviconColorPreferenceSchema,
  type FaviconColor,
  type FaviconColorPreference,
} from "@cloudroom/domain";
import {
  DARK_COLOR_SCHEME_QUERY,
  getMediaQuerySnapshot,
  subscribeMediaQuery,
} from "@cloudroom/shared-ui/hooks/use-media-query";
import { useEffect } from "react";
import { useUpdateAppearance } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { withLocalStorage } from "@/lib/settings/storage";

type FaviconBadge = "none" | "unread";

/** index.html reads this key and the link ids below before the app starts. */
const FAVICON_COLOR_STORAGE_KEY = "room.faviconColor";
const FAVICON_COLOR_SERVER_SYNCED_STORAGE_KEY =
  "room.faviconColor.serverSynced";
export const FAVICON_COLOR_VALUES: Record<FaviconColor, string> = {
  red: "#e5484d",
  orange: "#f76b15",
  yellow: "#ffba18",
  green: "#30a46c",
  teal: "#12a594",
  blue: "#0090ff",
  purple: "#8e4ec6",
  pink: "#d6409f",
};

const UNREAD_DOT_COLOR = "#e00000";
/** Drawn for a 32px icon and scaled to the others. */
const UNREAD_DOT = { x: 28, y: 6, radius: 3.5 };
const ICON_SIZES = [32, 16];

let color: FaviconColorPreference = defaultFaviconColor;
let badge: FaviconBadge = "none";
let started = false;
let moveUpTried = false;
/** Counts the requests to show icons. Only the newest may change the page. */
let latestRequest = 0;
const glyphs = new Map<string, Promise<HTMLImageElement>>();
const drawnIcons = new Map<string, Promise<string>>();

/** Shares one load per key. A failure is forgotten, so the next request tries again. */
function loadOnce<T>(
  cache: Map<string, Promise<T>>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  const known = cache.get(key);
  if (known) return known;
  const loading = load();
  cache.set(key, loading);
  loading.catch(() => cache.delete(key));
  return loading;
}

const loadGlyph = (src: string) =>
  loadOnce(glyphs, src, async () => {
    const image = new Image();
    await new Promise<unknown>((onload, onerror) => {
      Object.assign(image, { onload, onerror, src });
    }).catch(() => {
      throw new Error(`Failed to load favicon image: ${src}`);
    });
    return image;
  });

function plainHref(size: number, dark: boolean): string {
  const isDevelopment = import.meta.env.MODE === "development";
  const suffix = isDevelopment ? "-dev" : dark ? "-dark" : "";
  return `/favicon-${size}x${size}${suffix}.png?v=room`;
}

/** The settings page tints this one itself. */
export const getFaviconGlyphHref = (): string => plainHref(32, false);

async function drawIcon(
  size: number,
  src: string,
  tint: string | null,
  withDot: boolean,
): Promise<string> {
  const glyph = await loadGlyph(src);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D context unavailable");
  context.drawImage(glyph, 0, 0, size, size);
  if (tint) {
    context.globalCompositeOperation = "source-in";
    context.fillStyle = tint;
    context.fillRect(0, 0, size, size);
    context.globalCompositeOperation = "source-over";
  }
  if (withDot) {
    const scale = size / 32;
    const { x, y, radius } = UNREAD_DOT;
    context.fillStyle = UNREAD_DOT_COLOR;
    context.beginPath();
    context.arc(x * scale, y * scale, radius * scale, 0, Math.PI * 2);
    context.fill();
  }
  return canvas.toDataURL("image/png");
}

function iconHref(size: number): string | Promise<string> {
  const src = plainHref(size, getMediaQuerySnapshot(DARK_COLOR_SCHEME_QUERY));
  const tint = color === "default" ? null : FAVICON_COLOR_VALUES[color];
  const withDot = badge === "unread";
  if (!tint && !withDot) return src;
  return loadOnce(drawnIcons, `${badge}:${color}:${src}`, () =>
    drawIcon(size, src, tint, withDot),
  );
}

function setLink(id: string, href: string): void {
  const link = document.getElementById(id);
  if (link && link.getAttribute("href") !== href)
    link.setAttribute("href", href);
}

async function showIcons(): Promise<void> {
  started = true;
  const suffix = color === "default" ? "" : `-${color}`;
  setLink("app-manifest", `/manifest${suffix}.webmanifest?v=room`);
  setLink("apple-touch-icon", `/apple-touch-icon${suffix}.png?v=room`);
  // An installed app shows its own icon, never the favicon.
  if (getMediaQuerySnapshot("(display-mode: standalone)")) return;
  latestRequest += 1;
  const request = latestRequest;
  const hrefs = await Promise.all(ICON_SIZES.map(iconHref)).catch(() => null);
  if (request !== latestRequest) return;
  hrefs?.forEach((href, i) => setLink(`favicon-${ICON_SIZES[i]}`, href));
}

const readCachedColor = (): FaviconColorPreference =>
  faviconColorPreferenceSchema.safeParse(
    withLocalStorage((s) => s.getItem(FAVICON_COLOR_STORAGE_KEY), null),
  ).data ?? defaultFaviconColor;

function applyServerColor(next: FaviconColorPreference): void {
  withLocalStorage((storage) => {
    if (next === defaultFaviconColor) {
      storage.removeItem(FAVICON_COLOR_STORAGE_KEY);
    } else {
      storage.setItem(FAVICON_COLOR_STORAGE_KEY, next);
    }
  }, undefined);
  color = next;
  // Before the favicon started, only the color is noted.
  if (started) void showIcons();
}

/** Runs before React starts, with the last known color. */
export function initializeFavicon(): void {
  color = readCachedColor();
  void showIcons();
  subscribeMediaQuery(DARK_COLOR_SCHEME_QUERY, () => void showIcons());
}

export function useFaviconBadge(next: FaviconBadge): void {
  useEffect(() => {
    badge = next;
    void showIcons();
  }, [next]);
  useEffect(
    () => () => {
      badge = "none";
      void showIcons();
    },
    [],
  );
}

const markColorSynced = () =>
  withLocalStorage(
    (s) => s.setItem(FAVICON_COLOR_SERVER_SYNCED_STORAGE_KEY, "true"),
    undefined,
  );

/**
 * Follows the server's color. A color chosen before it lived on the server moves up first. If that fails, the old
 * color stays in use and the next app start tries again.
 */
export function useFaviconColorSync(): void {
  const appearance = useSystemConfig().data?.appearance;
  const { mutateAsync } = useUpdateAppearance();
  const themeId = appearance?.themeId;
  const serverColor = appearance?.faviconColor;

  useEffect(() => {
    if (!themeId || !serverColor) return;
    const synced = withLocalStorage(
      (s) => s.getItem(FAVICON_COLOR_SERVER_SYNCED_STORAGE_KEY),
      null,
    );
    const oldColor = readCachedColor();
    if (
      synced === "true" ||
      serverColor !== defaultFaviconColor ||
      oldColor === defaultFaviconColor
    ) {
      markColorSynced();
      applyServerColor(serverColor);
    } else if (!moveUpTried) {
      moveUpTried = true;
      mutateAsync({ themeId, faviconColor: oldColor }).then(
        markColorSynced,
        // The mutation shows its own error message.
        () => {},
      );
    }
  }, [mutateAsync, serverColor, themeId]);
}
