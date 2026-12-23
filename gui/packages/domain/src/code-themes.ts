import dracula from "@shikijs/themes/dracula";
import nord from "@shikijs/themes/nord";
import type { JsonObject } from "./json.js";

/** Shiki ships Nord and Dracula in dark only. This makes the light version: swap the colors, keep the rest. */
function lighten(
  theme: object,
  names: { name: string; displayName: string },
  swap: Record<string, string>,
): JsonObject {
  const dark = JSON.stringify({ ...theme, ...names, type: "light" });
  return JSON.parse(
    dark.replace(
      /#[0-9a-f]{6}/gi,
      (color) => swap[color.toLowerCase()] ?? color,
    ),
  );
}

export const nordLight = lighten(
  nord,
  { name: "bb:nord:light", displayName: "Nord Light" },
  {
    "#2e3440": "#eceff4",
    "#3b4252": "#e5e9f0",
    "#434c5e": "#d8dee9",
    "#d8dee9": "#2e3440",
    "#e5e9f0": "#3b4252",
    "#eceff4": "#2e3440",
  },
);

export const draculaLight = lighten(
  dracula,
  { name: "bb:dracula:light", displayName: "Dracula Light" },
  {
    "#191a21": "#e8e8e2",
    "#21222c": "#eeeeea",
    "#282a36": "#f8f8f2",
    "#343746": "#e4e4de",
    "#424450": "#c8c8d2",
    "#44475a": "#cfcfde",
    "#50fa7b": "#14710a",
    "#6272a4": "#6c664b",
    "#69ff94": "#14710a",
    "#8be9fd": "#036a96",
    "#8be9fe": "#036a96",
    "#a4ffff": "#036a96",
    "#bd93f9": "#644ac9",
    "#d6acff": "#644ac9",
    "#e9f284": "#846e15",
    "#f1fa8c": "#846e15",
    "#f8f8f2": "#282a36",
    "#ff5555": "#cb3a2a",
    "#ff6e6e": "#cb3a2a",
    "#ff79c6": "#a3144d",
    "#ff92df": "#a3144d",
    "#ffb86c": "#a34d14",
    "#ffffa5": "#846e15",
    "#ffffff": "#282a36",
  },
);
