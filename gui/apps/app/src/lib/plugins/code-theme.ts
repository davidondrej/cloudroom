import { useEffect, useState } from "react";
import type {
  PluginCodeThemeData,
  PluginCodeThemeState,
} from "@cloudroom/plugin-sdk";
import { usePreferredTheme } from "@/hooks/useTheme";
import {
  registerResolvedCodeThemeFiles,
  useResolvedCodeTheme,
} from "@/lib/theme/code-theme";

const loaded = new Map<string, PluginCodeThemeData>();
const loading = new Map<string, Promise<void>>();

async function load(name: string): Promise<void> {
  try {
    const { registerCustomTheme, resolveTheme } = await import("@pierre/diffs");
    registerResolvedCodeThemeFiles(registerCustomTheme);
    const { type, fg, bg, colors, tokenColors, settings } =
      await resolveTheme(name);
    loaded.set(name, {
      name,
      type,
      fg,
      bg,
      colors: colors ?? {},
      tokenColors: tokenColors ?? settings,
    });
  } catch (error) {
    loading.delete(name);
    console.error(`Failed to resolve the code theme "${name}"`, error);
  }
}

function loadOnce(name: string): Promise<void> {
  const running = loading.get(name) ?? load(name);
  loading.set(name, running);
  return running;
}

export function useCodeTheme(): PluginCodeThemeState {
  const mode = usePreferredTheme();
  const name = useResolvedCodeTheme()[mode];
  // The previous document stays until the next one is there: never an unthemed frame.
  const [shown, setShown] = useState(() => loaded.get(name) ?? null);
  useEffect(() => {
    let current = true;
    void loadOnce(name).then(() => {
      const next = loaded.get(name);
      if (current && next !== undefined) setShown(next);
    });
    return () => {
      current = false;
    };
  }, [name]);
  return { mode, name, theme: shown };
}
