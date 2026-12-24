import { useEffect, useMemo } from "react";
import { z } from "zod";
import { createLastKnownCache } from "@/lib/settings/caches";
import {
  usePluginFrontendBootComplete,
  usePluginFrontendsSettled,
} from "./boot-state";
import { usePluginSlots, type PluginNavPanelSlot } from "./slots";

const chromeSchema = z.object({
  pluginId: z.string(),
  id: z.string(),
  path: z.string(),
  title: z.string(),
  icon: z.string(),
});
export type PluginNavPanelChrome = z.infer<typeof chromeSchema>;

interface NavPanelEntry {
  chrome: PluginNavPanelChrome;
  panel: PluginNavPanelSlot | null;
}

const cache = createLastKnownCache({
  prefix: "room.plugin-nav-panels",
  version: "1",
  schema: z.array(chromeSchema),
});
const CACHE_KEY = cache.key("all");

const keyOf = (panel: { pluginId: string; id: string }) =>
  `${panel.pluginId}/${panel.id}`;

function chromeOf(panel: PluginNavPanelSlot): PluginNavPanelChrome {
  const { pluginId, id, path, title, icon } = panel;
  return { pluginId, id, path, title, icon };
}

export function writeLastKnownPluginNavPanelChrome(
  chrome: readonly PluginNavPanelChrome[],
): void {
  cache.write(CACHE_KEY, [...chrome]);
}

/** Until the plugins have settled, saved entries hold their place, so the sidebar doesn't jump. */
export function usePluginNavPanelChrome(): NavPanelEntry[] {
  const settled = usePluginFrontendsSettled();
  const saved = useMemo(
    () => (settled ? [] : (cache.read(CACHE_KEY) ?? [])),
    [settled],
  );
  const live = new Map(
    usePluginSlots().navPanels.map((panel) => [keyOf(panel), panel]),
  );
  const held = saved.map((chrome): NavPanelEntry => {
    const panel = live.get(keyOf(chrome)) ?? null;
    live.delete(keyOf(chrome));
    return { chrome: panel ? chromeOf(panel) : chrome, panel };
  });
  return [
    ...held,
    ...[...live.values()].map((panel) => ({ chrome: chromeOf(panel), panel })),
  ];
}

export function useRememberPluginNavPanelChrome(): void {
  const { navPanels } = usePluginSlots();
  const complete = usePluginFrontendBootComplete();
  useEffect(() => {
    if (complete) writeLastKnownPluginNavPanelChrome(navPanels.map(chromeOf));
  }, [complete, navPanels]);
}
