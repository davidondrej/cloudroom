import { useAtomValue, useSetAtom } from "jotai";
import { useCallback } from "react";
import {
  resolveLocale,
  translate,
  type LanguagePreference,
} from "@/lib/i18n";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

export const LANGUAGE_STORAGE_KEY = "room.language";

const languagePreferenceAtom = createSyncedPreferenceAtom(
  "appearance.language",
  LANGUAGE_STORAGE_KEY,
);

export function useLanguage(): {
  readonly preference: LanguagePreference;
  readonly locale: "en" | "ru";
  readonly setPreference: (next: LanguagePreference) => void;
} {
  const preference = useAtomValue(languagePreferenceAtom);
  const setPreference = useSetAtom(languagePreferenceAtom);
  const locale = resolveLocale(preference);
  return {
    preference,
    locale,
    setPreference: (next) => setPreference(next),
  };
}

/**
 * Returns `t("English source text")`. Screens without a translation keep
 * rendering their English text, so this can be adopted one screen at a time.
 */
export function useT(): (text: string) => string {
  const { locale } = useLanguage();
  return useCallback((text: string) => translate(locale, text), [locale]);
}
