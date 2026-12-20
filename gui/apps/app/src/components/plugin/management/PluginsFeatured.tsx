import type { ReactNode } from "react";
import { ResourceInstallControl } from "@cloudroom/shared-ui/resource-list";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  BLUE,
  ORANGE,
  PAPER,
  PAPER_GRAIN,
  PINK,
  RED,
  TEAL,
  YELLOW,
  type PrintArt,
} from "../PluginPrint";
import type { AddPluginInitial } from "./AddPluginDialog";
import { usePluginEnabledToggle } from "./InstalledPluginsTab";
import type { PluginListRow } from "./plugin-browse-discovery";

import type { OpenPlugin } from "./BrowsePluginsTab";
type Actions = {
  onInstall: (initial: AddPluginInitial) => void;
  onOpenPlugin: OpenPlugin;
};
type Glyph =
  | "cloud"
  | "snippets"
  | "team"
  | "target"
  | "swap"
  | "crowd"
  | "mask"
  | "globe";

/** Director card's periodic purple border comet (David, 2026-12-03): fires 5s after opening Plugins, then every 60s. */
const DIRECTOR_ORBIT_CSS = `@property --director-orbit-angle {
  syntax: "<angle>";
  inherits: false;
  initial-value: -55deg;
}
@media (prefers-reduced-motion: no-preference) {
  @keyframes director-orbit-trace {
    0% { --director-orbit-angle: -55deg; opacity: 0; }
    0.5% { opacity: 1; }
    3.4% { --director-orbit-angle: 305deg; opacity: 1; }
    4%, 100% { --director-orbit-angle: 345deg; opacity: 0; }
  }
  @keyframes director-orbit-glow {
    0% { --director-orbit-angle: -55deg; opacity: 0; }
    0.6% { opacity: 0.65; }
    3.4% { --director-orbit-angle: 305deg; opacity: 0.65; }
    4%, 100% { --director-orbit-angle: 345deg; opacity: 0; }
  }
  [data-director-orbit="trace"] {
    animation: director-orbit-trace 60s cubic-bezier(0.45, 0.05, 0.55, 0.95) 5s infinite backwards;
  }
  [data-director-orbit="glow"] {
    animation: director-orbit-glow 60s cubic-bezier(0.45, 0.05, 0.55, 0.95) 5s infinite backwards;
  }
}`;

const DIRECTOR_ORBIT_GRADIENT =
  "conic-gradient(from var(--director-orbit-angle), transparent 0deg, transparent 240deg, rgba(167,139,250,0.4) 295deg, #8b5cf6 324deg, #a78bfa 342deg, #f5f3ff 356deg, transparent 360deg)";

/** The optional plugins we build ourselves, shown as cards on top of the Plugins page: two rows of four (David,
 *  2026-12-10). `inks` are the first and second ink of the card's picture; `label` replaces its N° number. A
 *  non-breaking space keeps a first line short, clear of the darker dots. */
const OURS: {
  id: string;
  text: string;
  glyph: Glyph;
  inks: [string, string];
  label?: ReactNode;
}[] = [
  {
    id: "director",
    text: "Unblocks stuck threads.",
    glyph: "target",
    inks: [RED, BLUE],
  },
  {
    id: "snippets",
    text: "Keyword in, full text out.",
    glyph: "snippets",
    inks: [TEAL, YELLOW],
  },
  {
    id: "provider-cloudroom-agent",
    text: "Keep going past plan limits.",
    glyph: "cloud",
    inks: [BLUE, PINK],
  },
  // Replaces RepoSync, to show Cloudroom works for teams (David's pick, 2026-12-05).
  {
    id: "organization",
    text: "Bring your teammates in.",
    glyph: "team",
    inks: [BLUE, YELLOW],
    label: "TEAM PLAN",
  },
  {
    id: "backup-login",
    text: "Switch accounts at a\u00a0plan\u00a0limit.",
    glyph: "swap",
    inks: [ORANGE, PINK],
  },
  // Takes Skill Cleanup's place. David's pick of eight robot swarms (2026-12-20).
  {
    id: "swarm",
    text: "Type /swarm, get a\u00a0team of\u00a0agents.",
    glyph: "crowd",
    inks: [TEAL, PINK],
  },
  // David's pick of six (2026-12-17): the mask in a camera frame, with a recording light.
  {
    id: "streamer-mode",
    text: "Hides secrets while\u00a0you\u00a0record.",
    glyph: "mask",
    inks: [RED, YELLOW],
    label: (
      <>
        <span className="mr-1.5 inline-block size-[7px] rounded-full bg-current align-[-0.5px]" />
        REC
      </>
    ),
  },
  // Takes RepoSync's place (David, 2026-12-19).
  {
    id: "sites",
    text: "Your sites and big\u00a0files.",
    glyph: "globe",
    inks: [BLUE, TEAL],
  },
];

/** Swarm's crowd: about 200 of the app's Bot icon, in rows that get 12% bigger toward the front. It is wider than the
 *  canvas: beside the card's text its left edge is steep, under it the crowd spreads out. */
const CROWD = Array.from({ length: 15 }, (_, row) => {
  const scale = 1.03 * 1.12 ** row;
  const y = 21.7 * scale - 20.5;
  const left = y < 45 ? -0.4 * y : 34.5 - 1.45 * y;
  const xs: number[] = [];
  for (let x = row % 2 ? -2 : 0; 110 + (x - 2) * scale > left; x -= 4)
    xs.push(x);
  return { transform: `translate(110 ${y}) scale(${scale})`, xs };
});

/** One drawing per plugin on a 100 x 100 canvas, in a single ink. `knockout` is the color of the cloud's face.
 *  A new card needs one more case here, no image file. */
function Drawing({
  glyph,
  ink,
  knockout,
}: {
  glyph: Glyph;
  ink: string;
  knockout: string;
}) {
  const line = {
    fill: "none",
    stroke: ink,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  const shape = { ...line, fill: ink, strokeWidth: 7 };
  switch (glyph) {
    case "cloud":
      return (
        <>
          <path
            d="M26 78H76A18 18 0 0 0 80 43A26 26 0 0 0 32 36A21.5 21.5 0 0 0 26 78Z"
            {...shape}
          />
          <circle cx={44} cy={57} r={3.4} fill={knockout} />
          <circle cx={62} cy={57} r={3.4} fill={knockout} />
          <path
            d="M48 65Q53 70 58 65"
            {...line}
            stroke={knockout}
            strokeWidth={3}
          />
        </>
      );
    case "snippets":
      // Scissors, the plugin's icon.
      return (
        <>
          <circle cx={27} cy={76} r={12} {...line} strokeWidth={9} />
          <circle cx={73} cy={76} r={12} {...line} strokeWidth={9} />
          <path d="M33 66L64 10M67 66L36 10" {...line} strokeWidth={9} />
        </>
      );
    case "team":
      // An avatar pile: two people and a "+" seat.
      return (
        <>
          {[18, 44].map((cx) => (
            <g key={cx}>
              <circle
                cx={cx}
                cy={60}
                r={17}
                fill={ink}
                stroke={knockout}
                strokeWidth={5}
              />
              <circle cx={cx} cy={55} r={5.5} fill={knockout} />
              <path
                d={`M${cx - 10} 71Q${cx} 60 ${cx + 10} 71`}
                {...line}
                stroke={knockout}
                strokeWidth={5}
              />
            </g>
          ))}
          <circle
            cx={70}
            cy={60}
            r={17}
            fill={ink}
            stroke={knockout}
            strokeWidth={5}
          />
          <path
            d="M70 51V69M61 60H79"
            {...line}
            stroke={knockout}
            strokeWidth={5.5}
          />
        </>
      );
    case "swap":
      // Backup Login's DataTransfer icon.
      return (
        <path
          d="M16 36H84M66 18L84 36L66 54M84 68H16M34 50L16 68L34 86"
          {...line}
          strokeWidth={10}
        />
      );
    case "crowd":
      return CROWD.map(({ transform, xs }) => {
        const heads = xs
          .map(
            (x) =>
              `M${x} 0h.65a1.05 1.05 0 0 1 0 2.1h-1.3a1.05 1.05 0 0 1 0-2.1h.65v-.65`,
          )
          .join("");
        const dots = xs.map((x) => `M${x}-.65h0m-.72 1.7h0m1.44 0h0`).join("");
        return (
          <g key={transform} transform={transform} {...line}>
            {/* Covers the row behind, with a thin gap around each robot. */}
            <path
              d={heads}
              fill={knockout}
              stroke={knockout}
              strokeWidth={knockout === ink ? 0.4 : 0.8}
            />
            <path d={heads} strokeWidth={0.4} />
            {/* The eyes and the tip of the antenna. */}
            <path d={dots} strokeWidth={0.6} />
          </g>
        );
      });
    case "mask":
      // Streamer mode's icon in a camera frame.
      return (
        <>
          <path
            d="M5 30V21A9 9 0 0 1 14 12H23M67 12H76A9 9 0 0 1 85 21V30M85 62V71A9 9 0 0 1 76 80H67M23 80H14A9 9 0 0 1 5 71V62"
            {...line}
            strokeWidth={8}
          />
          <path
            transform="translate(7.8 8.8) scale(3.1)"
            fill={ink}
            fillRule="evenodd"
            d="M12 8.8C9.6 7.2 6.3 6.6 3.2 7.2C2.5 7.35 2.1 7.95 2.15 8.6C2.5 13.3 4.4 17.2 7.9 17.2C10.1 17.2 10.8 14.8 12 14.8C13.2 14.8 13.9 17.2 16.1 17.2C19.6 17.2 21.5 13.3 21.85 8.6C21.9 7.95 21.5 7.35 20.8 7.2C17.7 6.6 14.4 7.2 12 8.8ZM5.4 11.2C6.4 10 8.8 10.1 9.8 11.9C8.8 13.3 6.3 13.2 5.4 11.2ZM18.6 11.2C17.6 10 15.2 10.1 14.2 11.9C15.2 13.3 17.7 13.2 18.6 11.2Z"
          />
        </>
      );
    case "globe":
      // The plugin's Globe icon.
      return (
        <>
          <circle cx={50} cy={50} r={38} {...line} strokeWidth={9} />
          <ellipse
            cx={50}
            cy={50}
            rx={16}
            ry={38}
            {...line}
            strokeWidth={8}
          />
          <path d="M14 38H86M14 62H86" {...line} strokeWidth={8} />
        </>
      );
    case "target":
      return (
        <>
          <circle cx={50} cy={50} r={40} {...line} strokeWidth={10} />
          <circle cx={50} cy={50} r={22} {...line} strokeWidth={10} />
          <circle cx={50} cy={50} r={6} {...shape} />
        </>
      );
  }
}

/** The dots fade out from the drawing; `--bloom` is where they end (44% at rest), so a hover can grow them. */
const HALFTONE_FADE =
  "radial-gradient(circle at 80% 62%, black 0%, black calc(var(--bloom, 44%) * 0.41), transparent var(--bloom, 44%))";

/** Ink bloom on hover (David's pick, 2026-12-04): the halftone spreads out and its dots swell, the drawing springs up
 *  and turns, and the second ink slips a little further off register. Swarm's crowd steps closer from its horizon
 *  instead, clear of the text and the number. */
const INK_BLOOM_CSS = `@property --bloom {
  syntax: "<percentage>";
  inherits: true;
  initial-value: 44%;
}
@property --dot {
  syntax: "<length>";
  inherits: true;
  initial-value: 1.15px;
}
@media (prefers-reduced-motion: no-preference) {
  [data-print-dots] { transition: --bloom 750ms cubic-bezier(.2,.8,.2,1), --dot 750ms cubic-bezier(.2,.8,.2,1); }
  [data-print-art] { transform-origin: 70% 80%; transition: transform 520ms cubic-bezier(.34,1.56,.64,1); }
  [data-print-plate] { transition: transform 600ms cubic-bezier(.34,1.56,.64,1) 60ms; }
  [data-plugin-card]:is(:hover, :has(:focus-visible)) [data-print-dots] { --bloom: 70%; --dot: 1.5px; }
  [data-plugin-card]:is(:hover, :has(:focus-visible)) [data-print-art] { transform: scale(1.16) rotate(-7deg); }
  [data-plugin-card]:is(:hover, :has(:focus-visible)) [data-print-plate] { transform: translate(3px, 2px); }
  [data-plugin-card] [data-print-art=crowd] { transform-origin: 100% 2%; }
  [data-plugin-card]:is(:hover, :has(:focus-visible)) [data-print-art=crowd] { transform: scale(1.08); }
}`;

/** The print behind a card's text: halftone dots in the second ink, the drawing in both inks with the second pass a
 *  little off register (multiply makes the overlap the dark third tone), its number or label, and paper grain on top. */
function Print({
  glyph,
  inks: [first, second],
  label,
}: {
  glyph: Glyph;
  inks: [string, string];
  label: ReactNode;
}) {
  // Its robots are small: no dots behind them, and the second ink stays close. The white between them never prints.
  const crowd = glyph === "crowd";
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      <div
        hidden={crowd}
        data-print-dots
        className="absolute inset-0"
        style={{
          backgroundImage: `radial-gradient(${second} var(--dot, 1.15px), transparent calc(var(--dot, 1.15px) + 0.45px))`,
          backgroundSize: "5.5px 5.5px",
          maskImage: HALFTONE_FADE,
          WebkitMaskImage: HALFTONE_FADE,
        }}
      />
      <svg
        data-print-art={glyph}
        viewBox="0 0 100 100"
        preserveAspectRatio="xMaxYMax"
        className={cn(
          "absolute -bottom-3 -right-1 size-[6.4rem]",
          crowd && "max-w-[44%] overflow-visible mix-blend-multiply",
        )}
      >
        <g
          transform={crowd ? "translate(1 .8)" : "translate(6 5)"}
          style={{ mixBlendMode: "multiply" }}
        >
          <g data-print-plate={crowd ? undefined : ""}>
            <Drawing glyph={glyph} ink={second} knockout={second} />
          </g>
        </g>
        <g style={{ mixBlendMode: "multiply" }}>
          <Drawing
            glyph={glyph}
            ink={first}
            knockout={crowd ? "#fff" : PAPER}
          />
        </g>
      </svg>
      <span
        className="absolute right-3 top-3 font-mono text-[9px] font-bold tracking-[0.18em]"
        style={{ color: first }}
      >
        {label}
      </span>
      <div
        className="absolute inset-0 opacity-70 mix-blend-multiply"
        style={{ backgroundImage: PAPER_GRAIN }}
      />
    </div>
  );
}

function Toggle({
  row,
}: {
  row: PluginListRow & { plugin: NonNullable<PluginListRow["plugin"]> };
}) {
  const { toggle, enabled } = usePluginEnabledToggle(row.plugin);
  return (
    <Switch
      checked={enabled}
      disabled={toggle.isPending}
      onCheckedChange={(next) => toggle.mutate(next)}
      aria-label={`${enabled ? "Disable" : "Enable"} ${row.title}`}
      // Black ink with a paper thumb, the same on every card.
      className="shadow-none data-[state=checked]:border-transparent data-[state=checked]:bg-[#1b1a17] data-[state=unchecked]:bg-[#1b1a17]/25 [&>span]:bg-[#eee6d4]!"
    />
  );
}
/** An on/off switch when installed, Install when not, like a row of the list below. */
function Control({
  row,
  onInstall,
}: {
  row: PluginListRow;
  onInstall: Actions["onInstall"];
}) {
  if (row.plugin !== null)
    return <Toggle row={{ ...row, plugin: row.plugin }} />;
  const entry = row.entry;
  if (entry === null || row.installed) return null;
  return (
    <ResourceInstallControl
      accessibleLabel={`Install ${row.title}`}
      className="h-7 border-[#1b1a17]/50 bg-transparent px-2.5 text-xs text-[#1b1a17] hover:bg-[#1b1a17]/10 hover:text-[#1b1a17]"
      onAction={() => onInstall(entry)}
    />
  );
}

const cardLabel = ({ label }: { label?: ReactNode }, number: number) =>
  label ?? `N°${String(number).padStart(2, "0")}`;

/** The print on a plugin's card, for the popup that installs it. Null for a plugin without a card. */
export function cardArt(pluginId: string): PrintArt | null {
  const index = OURS.findIndex((spec) => spec.id === pluginId);
  const spec = OURS[index];
  if (spec === undefined) return null;
  return {
    inks: spec.inks,
    label: cardLabel(spec, index + 1),
    draw: (ink, knockout) => (
      <Drawing glyph={spec.glyph} ink={ink} knockout={knockout} />
    ),
  };
}

/** The plugins with a card, so the list under the cards can leave them out. */
export const FEATURED_PLUGIN_IDS: ReadonlySet<string> = new Set(
  OURS.map((spec) => spec.id),
);

/** The cards on top of "Cloudroom plugins": one per featured plugin that this app knows. A card opens the plugin's
 *  details; its control installs it or turns it on. Null when none is known. */
export function PluginsFeatured({
  rows,
  onInstall,
  onOpenPlugin,
}: { rows: readonly PluginListRow[] } & Actions) {
  const ours = OURS.flatMap((spec, index) => {
    const row = rows.find((candidate) => candidate.pluginId === spec.id);
    return row ? [{ ...spec, row, label: cardLabel(spec, index + 1) }] : [];
  });
  if (ours.length === 0) return null;
  const hasDirector = ours.some(({ row }) => row.pluginId === "director");
  return (
    <div className="@container">
      <style>{INK_BLOOM_CSS}</style>
      {hasDirector ? <style>{DIRECTOR_ORBIT_CSS}</style> : null}
      <div className="grid grid-cols-2 gap-2.5 @3xl:grid-cols-4">
        {ours.map(({ row, text, glyph, inks, label }) => {
          const isDirector = row.pluginId === "director";
          const card = (
            <div
              data-testid={`plugin-card-${row.pluginId}`}
              data-plugin-card
              className={`group relative overflow-hidden p-3.5 text-[#1b1a17] transition-[filter] hover:brightness-105 ${
                isDirector
                  ? "h-full rounded-[10.5px]"
                  : "h-[7.25rem] rounded-xl"
              }`}
              style={{ background: PAPER }}
            >
              <Print glyph={glyph} inks={inks} label={label} />
              <button
                type="button"
                aria-label={`Open ${row.title} details`}
                onClick={(event) =>
                  onOpenPlugin(
                    row.pluginId,
                    event.currentTarget,
                    row.entry?.marketplace,
                  )
                }
                className="absolute inset-0 cursor-pointer rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <div className="pointer-events-none relative flex h-full flex-col justify-between">
                <div>
                  <p className="truncate text-sm font-bold">{row.title}</p>
                  <p className="mt-0.5 line-clamp-2 max-w-[56%] text-xs leading-snug opacity-70">
                    {text}
                  </p>
                </div>
                <div data-row-action className="pointer-events-auto w-fit">
                  <Control row={row} onInstall={onInstall} />
                </div>
              </div>
            </div>
          );

          if (!isDirector) return <div key={row.key}>{card}</div>;

          return (
            <div key={row.key} className="relative h-[7.25rem] rounded-xl">
              <div
                aria-hidden
                data-director-orbit="glow"
                className="pointer-events-none absolute -inset-[2px] rounded-[14px] opacity-0"
                style={{
                  background: DIRECTOR_ORBIT_GRADIENT,
                  filter: "blur(7px)",
                }}
              />
              <div
                className="relative h-full overflow-hidden rounded-xl p-[1.5px]"
                style={{
                  background: "rgba(167, 139, 250, 0.36)",
                  boxShadow: "0 0 0 1px rgba(167, 139, 250, 0.16)",
                }}
              >
                <div
                  aria-hidden
                  data-director-orbit="trace"
                  className="pointer-events-none absolute -inset-1 opacity-0"
                  style={{ background: DIRECTOR_ORBIT_GRADIENT }}
                />
                <div className="relative h-full">{card}</div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
