import { useSyncExternalStore } from "react";
import { atom, getDefaultStore } from "jotai";
import { parseNamespacedGlyph } from "@cloudroom/domain";

export type PluginLogoUrls = {
  icons: ReadonlyMap<string, string>;
} & Record<
  "compactIconUrl" | "displayName" | "icon" | "logoDarkUrl" | "logoUrl",
  string | null
>;
type LogosByPlugin = ReadonlyMap<string, PluginLogoUrls>;

const store = getDefaultStore();
const logosAtom = atom<LogosByPlugin>(new Map());

/** Every load of the plugin list brings the logos of all plugins. */
export function setPluginLogoUrls(next: LogosByPlugin): void {
  store.set(logosAtom, next);
}

const subscribe = (listener: () => void) => store.sub(logosAtom, listener);

/** Redraws only when what `read` returns changes, not on every load of the plugin list. */
function useLogos<T>(read: (logos: LogosByPlugin) => T): T {
  const get = () => read(store.get(logosAtom));
  return useSyncExternalStore(subscribe, get, get);
}

export const usePluginCompactBranding = (
  pluginId: string,
): Pick<PluginLogoUrls, "icon" | "compactIconUrl"> | null =>
  useLogos((logos) => logos.get(pluginId) ?? null);

export const usePluginDisplayName = (pluginId: string): string =>
  useLogos((logos) => logos.get(pluginId)?.displayName ?? pluginId);

/** The picture behind a plugin's own glyph name, `<plugin>/<name>`. */
export function usePluginIconUrl(
  glyph: string | undefined,
): string | undefined {
  const own = parseNamespacedGlyph(glyph ?? "");
  return useLogos((logos) =>
    own?.pluginId === undefined
      ? undefined
      : logos.get(own.pluginId)?.icons.get(own.name),
  );
}

export function resetPluginLogoStoreForTest(): void {
  setPluginLogoUrls(new Map());
}
