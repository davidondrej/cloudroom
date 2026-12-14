import { RU_MESSAGES } from "./ru";

export type UiLocale = "en" | "ru";
export type LanguagePreference = "system" | UiLocale;

export const UI_LOCALES: readonly UiLocale[] = ["en", "ru"];

/**
 * The desktop app runs in Electron, so `navigator.language` is the renderer
 * counterpart of the main process's `app.getLocale()`: both come from the same
 * Chromium locale (the OS locale unless the user overrode it).
 */
export function detectSystemLocale(): UiLocale {
  const raw =
    typeof navigator === "undefined" ? "en" : (navigator.language ?? "en");
  return raw.toLowerCase().startsWith("ru") ? "ru" : "en";
}

export function resolveLocale(preference: LanguagePreference): UiLocale {
  return preference === "system" ? detectSystemLocale() : preference;
}

/**
 * Translate by English source text. A missing entry returns the source text,
 * so untranslated screens keep working while the dictionary grows.
 */
export function translate(locale: UiLocale, text: string): string {
  return locale === "ru" ? (RU_MESSAGES[text] ?? text) : text;
}
