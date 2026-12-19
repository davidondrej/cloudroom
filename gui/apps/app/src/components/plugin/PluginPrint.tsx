import { useState, type ReactNode } from "react";
import { DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PluginCompactIconMask } from "./PluginIcon";

// The two-ink print look: the cards on the Plugins page, and the popup below. Its colors are fixed, so a print looks
// the same in every theme.
export const PAPER = "#eee6d4";
export const BLUE = "#2f4bff";
export const PINK = "#ff4f9a";
export const TEAL = "#00957f";
export const YELLOW = "#ffc21a";
export const RED = "#ef3b2d";
export const ORANGE = "#ff5a1f";
export const PAPER_GRAIN = `url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='180' height='180'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='0.95' numOctaves='2' stitchTiles='stitch'/><feColorMatrix values='0 0 0 0 0.2  0 0 0 0 0.15  0 0 0 0 0.1  0 0 0 0.5 0'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>")`;
const BLACK = "#1b1a17";
/** First and second ink. The first one also prints the headline, so it has to read on paper. */
const INKS = [
  [RED, YELLOW],
  [TEAL, YELLOW],
  [BLUE, PINK],
  [RED, PINK],
] as const;

/** One plugin always gets the same pair. */
const inksFor = (name: string) =>
  INKS[
    [...name].reduce((sum, letter) => sum + letter.codePointAt(0)!, 0) %
      INKS.length
  ]!;

const DOTS_FADE =
  "radial-gradient(circle at 80% 58%, black 0%, black 20%, transparent 47%)";

/** An install reports no progress, so its drawing is printed again and again until it is done. */
const PRINTING_CSS = `
[data-print-sheet] { clip-path: inset(0 0 42% 0); }
[data-print-head] { transform: translateY(58%); }
@media (prefers-reduced-motion: no-preference) {
  @keyframes print-sheet { 0% { clip-path: inset(0 0 100% 0); } 80%, 100% { clip-path: inset(0); } }
  @keyframes print-head { 0% { transform: none; } 80%, 100% { transform: translateY(100%); } }
  [data-print-sheet] { animation: print-sheet 2.4s linear infinite; }
  [data-print-head] { animation: print-head 2.4s linear infinite; }
}`;

/** What the server says about a plugin an agent asked for (`DescribedPlugin` in human-click.ts). */
export interface PluginRequest {
  name: string;
  what: string | null;
  icon: string | null;
  iconUrl: string | null;
  source: string;
  reviewed: boolean | null;
}

/** One pass of the press: the plugin's icon in one ink. */
function Plate({
  plugin,
  ink,
  opacity,
  shift = "none",
}: {
  plugin: PluginRequest;
  ink: string;
  opacity?: number;
  shift?: string;
}) {
  return (
    <span
      className="absolute -right-4 -bottom-3.5 size-[212px] mix-blend-multiply [&_*]:[stroke-width:2.15]"
      style={{ color: ink, opacity, transform: shift }}
    >
      {plugin.iconUrl === null ? (
        <Icon
          name={plugin.icon ?? "Plug02"}
          fallback="Plug02"
          className="size-full"
        />
      ) : (
        <PluginCompactIconMask url={plugin.iconUrl} className="size-full" />
      )}
    </span>
  );
}

function Drawing({
  plugin,
  update,
  pending,
}: {
  plugin: PluginRequest;
  update: boolean;
  pending: boolean;
}) {
  const [first, second] = inksFor(plugin.name);
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {pending ? (
        <>
          <style>{PRINTING_CSS}</style>
          <Plate plugin={plugin} ink={BLACK} opacity={0.1} />
          <div data-print-head className="absolute inset-0">
            <div
              className="ml-auto h-[1.5px] w-1/2"
              style={{
                background: `linear-gradient(90deg, transparent, ${first} 14%)`,
              }}
            />
          </div>
        </>
      ) : null}
      <div
        className="absolute inset-0"
        data-print-sheet={pending ? "" : undefined}
      >
        <div
          className="absolute inset-0"
          style={{
            backgroundImage: `radial-gradient(${second} 1.5px, transparent 1.95px)`,
            backgroundSize: "7px 7px",
            maskImage: DOTS_FADE,
            WebkitMaskImage: DOTS_FADE,
          }}
        />
        {/* An update prints the new version over a faded old one. */}
        {update ? (
          <Plate
            plugin={plugin}
            ink={BLACK}
            opacity={0.12}
            shift="translate(-15px, -19px)"
          />
        ) : null}
        <Plate plugin={plugin} ink={second} shift="translate(7px, 6px)" />
        <Plate plugin={plugin} ink={first} />
      </div>
    </div>
  );
}

const FOCUS =
  "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1b1a17]";

/**
 * The popup for a plugin an agent wants to install or update (David, 2026-12-18): a print of the plugin's own icon,
 * with "Install plugin" and its name as the headline. The line on top says where it comes from; a click on it opens
 * everything the server knows (`details`).
 */
export function PluginRequestPrint({
  plugin,
  verb,
  pendingVerb,
  pending,
  answering,
  armed,
  details,
  onApprove,
  onDecline,
}: {
  plugin: PluginRequest;
  verb: string;
  pendingVerb: string;
  /** The install runs. */
  pending: boolean;
  /** Install or Decline was clicked: both are off until the server answers. */
  answering: boolean;
  armed: boolean;
  details: readonly { label: string; value: string }[];
  onApprove: () => void;
  onDecline: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [first] = inksFor(plugin.name);
  const fact = (text: ReactNode) => (
    <p className="text-[12px] leading-[1.4] opacity-60">{text}</p>
  );
  return (
    <div
      className="max-h-[calc(100dvh-2rem)] w-full overflow-x-hidden overflow-y-auto rounded-2xl shadow-[0_14px_34px_-10px_rgb(0_0_0/0.7),0_3px_8px_-2px_rgb(0_0_0/0.45)]"
      style={{ background: PAPER, color: BLACK }}
    >
      <div className="relative isolate">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 opacity-70 mix-blend-multiply"
          style={{ backgroundImage: PAPER_GRAIN }}
        />
        <div className="relative">
          <Drawing
            plugin={plugin}
            update={verb === "Update"}
            pending={pending}
          />
          <div className="relative z-20 flex min-h-[254px] flex-col items-start p-6">
            <button
              type="button"
              aria-expanded={open}
              aria-label={`${plugin.source}. Details`}
              onClick={() => setOpen(!open)}
              className={cn(
                "max-w-full cursor-pointer rounded-sm text-left font-mono text-[11px] leading-[14px] font-bold tracking-[0.02em] [overflow-wrap:anywhere] opacity-55 transition-opacity hover:opacity-90",
                FOCUS,
              )}
            >
              {plugin.source}
              <Icon
                name="ChevronDown"
                aria-hidden
                className={cn(
                  "ml-1 inline size-3 align-[-1.5px] transition-transform",
                  open && "rotate-180",
                )}
              />
            </button>
            <DialogTitle className="mt-2.5 max-w-[212px] text-[25px] leading-[1.06] font-bold tracking-[-0.035em] [overflow-wrap:anywhere]">
              <span
                className="block whitespace-nowrap"
                style={{ color: `color-mix(in oklab, ${first} 92%, black)` }}
              >
                {pending ? pendingVerb : verb} plugin
              </span>
              {plugin.name}
            </DialogTitle>
            <DialogDescription
              asChild
              className="mt-3 max-w-[200px] space-y-1.5 text-current"
            >
              <div>
                {plugin.what === null ? null : (
                  <p className="line-clamp-4 text-[14px] leading-[1.38] opacity-80">
                    {plugin.what}
                  </p>
                )}
                <div>
                  {plugin.reviewed === null
                    ? null
                    : fact(
                        plugin.reviewed
                          ? "Reviewed by Cloudroom."
                          : "Not reviewed.",
                      )}
                  {fact("Full access to your computer.")}
                </div>
              </div>
            </DialogDescription>
            <div className="mt-auto flex items-center gap-4 pt-5">
              <button
                type="button"
                disabled={answering || !armed}
                onClick={onApprove}
                className={cn(
                  "h-9 cursor-pointer rounded-md border px-4 text-[14px] font-semibold transition-opacity",
                  pending
                    ? "cursor-default border-[#1b1a17]/35"
                    : "border-transparent bg-[#1b1a17] text-[#eee6d4] hover:opacity-85",
                  FOCUS,
                )}
              >
                {pending ? `${pendingVerb}…` : verb}
              </button>
              {pending ? null : (
                <button
                  type="button"
                  disabled={answering}
                  onClick={onDecline}
                  className={cn(
                    "cursor-pointer rounded-sm text-[14px] font-medium opacity-65 transition-opacity hover:opacity-100",
                    FOCUS,
                  )}
                >
                  Decline
                </button>
              )}
            </div>
          </div>
        </div>
        {open ? (
          <dl className="relative z-20 mx-6 space-y-1 border-t border-dashed border-[#1b1a17]/30 py-4 font-mono text-[11px] leading-4">
            {details.map((row) => (
              <div key={row.label} className="flex gap-3">
                <dt className="w-24 shrink-0 opacity-55">{row.label}</dt>
                <dd className="min-w-0 [overflow-wrap:anywhere]">
                  {row.value}
                </dd>
              </div>
            ))}
          </dl>
        ) : null}
      </div>
    </div>
  );
}
