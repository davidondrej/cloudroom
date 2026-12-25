// The built-in palettes: colors only, no other CSS. The text must stay exactly the same, because it is cached.

const FILE_ACCENT = "  --file-accent: var(--timeline-accent);\n";
const mixInk = (name: string, percent: number) =>
  `  --${name}-foreground: color-mix(in oklch, var(--ink) ${percent}%, var(--canvas));\n`;

/** Writes the named variables, taking the next colors of the list. */
function painter(colors: string) {
  const left = colors.split(" ");
  return (names: string): string =>
    names
      .split(" ")
      .map((name) => `  --${name}: #${left.shift()};\n`)
      .join("");
}

function luminance(hex: string): number {
  const [red = 0, green = 0, blue = 0] = [0, 2, 4].map(
    (at) => (parseInt(hex.slice(at, at + 2), 16) / 255) ** 2.2,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The point where black and white text read equally well on a background. */
const BLACK_OR_WHITE = 0.179;

/** Colors in order: 14 for light mode, 16 terminal colors, 14 for dark mode. Dark keeps the light terminal colors. */
function compactTheme(light: string, ansi: string, dark: string): string {
  const mode = (colors: string, textTiers: string) => {
    const paint = painter(colors);
    return [
      paint("canvas ink primary primary-foreground"),
      textTiers,
      paint("timeline-accent"),
      FILE_ACCENT,
      paint(
        "destructive destructive-text warning warning-text attention success diff-added diff-removed pr-merged",
      ),
    ].join("");
  };
  const tiers =
    mixInk("muted", 70) + mixInk("subtle", 58) + mixInk("readback", 64);
  const terminal = ansi.split(" ");
  const backgrounds = terminal.map((hex, i) => `  --ansi-${i}: #${hex};\n`);
  const texts = terminal.map(
    (hex, i) =>
      `  --ansi-bg-fg-${i}: ${luminance(hex) < BLACK_OR_WHITE ? "#ffffff" : "#000000"};\n`,
  );
  return `
:root, .light {
${mode(light, tiers)}${backgrounds.join("")}  /* Readable text drawn on each ANSI background (black/white by contrast). */
${texts.join("")}}
.dark {
${mode(dark, "")}}
`;
}

export const nordThemeCss = compactTheme(
  "eceff4 2e3440 4a678b eceff4 5e81ac bf616a a1343d d08770 99543a ebcb8b 6f9655 5e8a52 bf616a 9d7cb8",
  "3b4252 bf616a a3be8c ebcb8b 81a1c1 b48ead 88c0d0 e5e9f0 4c566a bf616a a3be8c ebcb8b 81a1c1 b48ead 8fbcbb eceff4",
  "2e3440 d8dee9 88c0d0 2e3440 88c0d0 bf616a d6868d d08770 e0a48f ebcb8b a3be8c a3be8c bf616a b48ead",
);

export const draculaThemeCss = compactTheme(
  "f8f8f2 282a36 7d5bbe ffffff 1f6f8b c4314b b3243d b8762e 8f5a22 9a7d00 2c7a4b 2c7a4b c4314b 7d5bbe",
  "21222c ff5555 50fa7b f1fa8c bd93f9 ff79c6 8be9fd f8f8f2 6272a4 ff6e6e 69ff94 ffffa5 d6acff ff92df a4ffff ffffff",
  "282a36 f8f8f2 bd93f9 282a36 8be9fd ff5555 ff7b7b ffb86c ffb86c f1fa8c 50fa7b 50fa7b ff5555 bd93f9",
);

export const solarizedThemeCss = compactTheme(
  "fdf6e3 073642 1c6ea8 fdf6e3 268bd2 dc322f c12321 cb4b16 a53c12 b58900 718c00 718c00 dc322f 6c71c4",
  "073642 dc322f 859900 b58900 268bd2 d33682 2aa198 eee8d5 586e75 cb4b16 93a1a1 839496 657b83 6c71c4 2aa198 fdf6e3",
  "002b36 93a1a1 3c9ce5 002b36 2aa198 dc322f e8645f cb4b16 e07a4e b58900 859900 859900 dc322f 6c71c4",
);

export const gruvboxThemeCss = compactTheme(
  "fbf1c7 3c3836 076678 fbf1c7 076678 cc241d 9d0006 d65d0e af3a03 b57614 79740e 79740e 9d0006 8f3f71",
  "3c3836 cc241d 98971a d79921 458588 b16286 689d6a ebdbb2 928374 fb4934 b8bb26 fabd2f 83a598 d3869b 8ec07c fbf1c7",
  "282828 ebdbb2 83a598 282828 83a598 fb4934 fb4934 fe8019 fe8019 fabd2f b8bb26 b8bb26 fb4934 d3869b",
);

/** Catppuccin names every tier itself. `ansi` holds colors 0-8 and 15; 9-14 repeat 1-6. `texts` is dark, light. */
function catppuccinMode(
  colors: string,
  ansi: string,
  texts: readonly [string, string],
  notes: { timeline: string; semantic: string; terminal: string },
): string {
  const paint = painter(colors);
  const base = ansi.split(" ");
  const terminal = [...base.slice(0, 9), ...base.slice(1, 7), ...base.slice(9)];
  const terminalLines = terminal.map((hex, i) => {
    const text = texts[luminance(hex) < 0.3 ? 1 : 0];
    return `  ${`--ansi-${i}:`.padEnd(10)} #${hex};  ${`--ansi-bg-fg-${i}:`.padEnd(16)} #${text};\n`;
  });
  return `  /* Anchors: Base / Text */
${paint("canvas ink")}
  /* Accent: Mauve */
${paint("primary primary-foreground")}${paint("timeline-accent").trimEnd()} /* ${notes.timeline} */
${FILE_ACCENT}
  /* Text tiers: Subtext1 / Subtext0 / Overlay1 */
${paint("muted-foreground readback-foreground subtle-foreground")}
  /* Semantic — ${notes.semantic} */
${paint("destructive destructive-foreground destructive-text warning warning-text attention success diff-added diff-removed pr-merged")}
  /* Terminal — official Catppuccin ${notes.terminal} ANSI */
${terminalLines.join("")}`;
}

export const catppuccinThemeCss = `
:root, .light {
${catppuccinMode(
  "eff1f5 4c4f69 8839ef eff1f5 1e66f5 5c5f77 6c6f85 8c8fa1 d20f39 eff1f5 d20f39 df8e1d b8730a fe640b 40a02b 40a02b d20f39 8839ef",
  "5c5f77 d20f39 40a02b df8e1d 1e66f5 ea76cb 179299 acb0be 6c6f85 bcc0cc",
  ["11111b", "eff1f5"],
  {
    timeline: "Blue — the timeline tint",
    semantic: "Red / Yellow / Peach / Green / Mauve(merged)",
    terminal: "Latte",
  },
)}}
.dark {
${catppuccinMode(
  "1e1e2e cdd6f4 cba6f7 1e1e2e 89b4fa bac2de a6adc8 7f849c f38ba8 1e1e2e f38ba8 f9e2af f9e2af fab387 a6e3a1 a6e3a1 f38ba8 cba6f7",
  "45475a f38ba8 a6e3a1 f9e2af 89b4fa f5c2e7 94e2d5 bac2de 585b70 a6adc8",
  ["11111b", "cdd6f4"],
  {
    timeline: "Blue",
    semantic: "lighter pastels so they read on the dark base",
    terminal: "Mocha",
  },
)}}
`;
