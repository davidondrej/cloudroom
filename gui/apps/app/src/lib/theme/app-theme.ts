import { isBuiltInThemeId, type AppTheme } from "@cloudroom/domain";
import { withLocalStorage } from "@/lib/settings/storage";
import {
  catppuccinThemeCss,
  draculaThemeCss,
  gruvboxThemeCss,
  nordThemeCss,
  solarizedThemeCss,
} from "@/lib/theme/palettes";
import { defaultThemeCss } from "@/lib/themes/default";

/** index.html reads this key and makes this element before the first paint. */
export const APP_THEME_CSS_STORAGE_KEY = "room.appThemeCss";
const STYLE_ID = "room-app-theme";

const BUILT_IN_CSS = {
  default: defaultThemeCss,
  nord: nordThemeCss,
  dracula: draculaThemeCss,
  solarized: solarizedThemeCss,
  gruvbox: gruvboxThemeCss,
  catppuccin: catppuccinThemeCss,
};

let committedCss = "";
let previewing = false;
let epoch = 0;
const listeners = new Set<() => void>();

export const resolveAppThemeCss = ({ themeId, customCss }: AppTheme): string =>
  isBuiltInThemeId(themeId) ? BUILT_IN_CSS[themeId] : (customCss ?? "");

export const getAppThemeEpoch = (): number => epoch;

export function subscribeAppThemeChange(callback: () => void): () => void {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}

function showCss(css: string, moveLast = false): void {
  let style = document.getElementById(STYLE_ID);
  if (!style) {
    style = document.createElement("style");
    style.id = STYLE_ID;
    moveLast = true;
  }
  // Last in the head, so its variables win over the app's own stylesheet by source order. Later changes leave it there.
  if (moveLast && document.head.lastElementChild !== style) {
    document.head.append(style);
  }
  if (style.textContent === css) return;
  style.textContent = css;
  epoch += 1;
  for (const listener of listeners) listener();
}

export function applyAppThemeCss(css: string): void {
  committedCss = css;
  previewing = false;
  withLocalStorage(
    (s) =>
      css
        ? s.setItem(APP_THEME_CSS_STORAGE_KEY, css)
        : s.removeItem(APP_THEME_CSS_STORAGE_KEY),
    undefined,
  );
  showCss(css);
}

export function previewAppThemeCss(css: string): void {
  previewing = true;
  showCss(css);
}

export function clearAppThemePreview(): void {
  if (!previewing) return;
  previewing = false;
  showCss(committedCss);
}

/** Runs before React starts, so the first paint already has the last theme. */
export function applyCachedAppThemeCss(): void {
  const css =
    withLocalStorage((s) => s.getItem(APP_THEME_CSS_STORAGE_KEY), null) ||
    defaultThemeCss;
  showCss(css, true);
  applyAppThemeCss(css);
}
