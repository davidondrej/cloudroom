import { useState, type ComponentProps, type ReactNode } from "react";
import type { DescribedPlugin, DetailRow } from "@cloudroom/server-contract";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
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
  "radial-gradient(circle at 80% var(--dots-y), black 0%, black 20%, transparent var(--dots-end))";

/**
 * What the press is doing. "printing": an install runs. It reports no progress, so its drawing is printed again and
 * again. "stopped": it failed halfway. "erased" and "erasing": the same for something a click removes.
 */
type Press = "still" | "printing" | "stopped" | "erased" | "erasing";
const PRESS_CSS = `
[data-press=printing] [data-print-sheet], [data-press=stopped] [data-print-sheet] { clip-path: inset(0 0 42% 0); }
[data-press=printing] [data-print-head], [data-press=stopped] [data-print-head] { transform: translateY(58%); }
[data-press=erased] [data-print-sheet], [data-press=erasing] [data-print-sheet] { clip-path: inset(56% 0 0 0); }
[data-press=erased] [data-print-head], [data-press=erasing] [data-print-head] { transform: translateY(56%); }
@media (prefers-reduced-motion: no-preference) {
  @keyframes print-sheet { 0% { clip-path: inset(0 0 100% 0); } 80%, 100% { clip-path: inset(0); } }
  @keyframes erase-sheet { 0% { clip-path: inset(0); } 80%, 100% { clip-path: inset(100% 0 0 0); } }
  @keyframes print-head { 0% { transform: none; } 80%, 100% { transform: translateY(100%); } }
  [data-press=printing] [data-print-sheet] { animation: print-sheet 2.4s linear infinite; }
  [data-press=erasing] [data-print-sheet] { animation: erase-sheet 2.4s linear infinite; }
  [data-press=printing] [data-print-head], [data-press=erasing] [data-print-head] { animation: print-head 2.4s linear infinite; }
}`;

/** The drawing of a card on the Plugins page, for a plugin that has one (PluginsFeatured.tsx). */
export interface PrintArt {
  inks: readonly [string, string];
  /** Printed in the corner, like "N°06". */
  label: ReactNode;
  /** The drawing in one ink, on a 100 x 100 canvas. */
  draw: (ink: string, knockout: string) => ReactNode;
}

interface Picture {
  /** Leaves room below for a field or a list. */
  small?: boolean;
  /** A card's drawing. Without one, the icon is printed. */
  art?: PrintArt | null;
  icon?: string | null;
  /** A one-color icon file, used before `icon`. */
  iconUrl?: string | null;
}

/** One pass of the press: the drawing, or else the icon, in one ink. On a phone it is small, under the text. */
function Plate({
  small,
  art,
  icon,
  iconUrl,
  ink,
  knockout = ink,
  opacity,
  shift = "none",
}: Picture & {
  ink: string;
  knockout?: string;
  opacity?: number;
  shift?: string;
}) {
  const style = { color: ink, opacity, transform: shift };
  if (art)
    return (
      <svg
        viewBox="0 0 100 100"
        className="absolute -right-2 -bottom-2.5 size-[150px] mix-blend-multiply @md:-right-3 @md:-bottom-[18px] @md:size-[250px]"
        style={style}
      >
        {art.draw(ink, knockout)}
      </svg>
    );
  return (
    <span
      className={cn(
        "absolute mix-blend-multiply [&_*]:[stroke-width:2.15]",
        small
          ? "right-3 -bottom-3 size-[168px] @max-md:hidden"
          : "-right-2.5 -bottom-2.5 size-[140px] @md:-right-4 @md:-bottom-4 @md:size-[232px]",
      )}
      style={style}
    >
      {iconUrl ? (
        <PluginCompactIconMask url={iconUrl} className="size-full" />
      ) : (
        <Icon name={icon ?? "Plug02"} fallback="Plug02" className="size-full" />
      )}
    </span>
  );
}

function Drawing({
  picture,
  inks: [first, second],
  press,
  update,
}: {
  picture: Picture;
  inks: readonly [string, string];
  press: Press;
  update: boolean;
}) {
  return (
    <div
      aria-hidden
      data-press={press}
      className="pointer-events-none absolute inset-0 overflow-hidden"
    >
      {press === "still" ? null : (
        <>
          <style>{PRESS_CSS}</style>
          <Plate {...picture} ink={BLACK} opacity={0.1} />
          <div data-print-head className="absolute inset-0">
            <div
              className="ml-auto h-[1.5px] w-1/2"
              style={{
                background: `linear-gradient(90deg, transparent, ${first} 14%)`,
              }}
            />
          </div>
        </>
      )}
      <div data-print-sheet className="absolute inset-0">
        <div
          className={cn(
            "absolute inset-0 [--dots-end:36%] @md:[--dots-end:47%] @md:[--dots-y:58%]",
            picture.small ? "[--dots-y:8%]" : "[--dots-y:86%]",
          )}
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
            {...picture}
            ink={BLACK}
            opacity={0.12}
            shift="translate(-6.5%, -8%)"
          />
        ) : null}
        <Plate
          {...picture}
          ink={second}
          shift={picture.art ? "translate(4.4%, 3.8%)" : "translate(3.4%, 3%)"}
        />
        <Plate {...picture} ink={first} knockout={PAPER} />
      </div>
      {picture.art ? (
        <span
          className="absolute top-6 right-6 font-mono text-[11px] leading-[14px] font-bold tracking-[0.18em]"
          style={{ color: first }}
        >
          {picture.art.label}
        </span>
      ) : null}
    </div>
  );
}

const FOCUS =
  "outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#1b1a17]";

/** The popup around a print, which is its whole surface. */
export function PrintDialog({
  testId,
  children,
  ...props
}: ComponentProps<typeof Dialog> & { testId?: string }) {
  return (
    <Dialog {...props}>
      <DialogContent
        hideCloseButton
        data-testid={testId}
        // Focus lands on the popup, not a button: a key pressed mid-typing must not answer it unread.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (event.currentTarget instanceof HTMLElement)
            event.currentTarget.focus();
        }}
        className="max-w-[464px] gap-0 border-0 bg-transparent shadow-none outline-none focus-visible:outline-none md:p-0"
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}

const PAPER_BUTTON =
  "h-9 cursor-pointer rounded-md border border-transparent px-4 text-[14px] font-semibold text-[#eee6d4] transition-opacity hover:opacity-85 disabled:cursor-default disabled:hover:opacity-100";

/**
 * The popup for anything that installs, updates, or removes a plugin or a skill, and for what an agent asks a person to
 * allow (David, 2026-12-18 and 2026-12-19): a two-ink print of its drawing or icon. The headline says what happens in
 * the first ink, then to what in black. The line on top says where it comes from; a click on it opens the full account.
 */
export function Print({
  source,
  details = [],
  action,
  name,
  what = null,
  facts = [],
  children,
  error = null,
  update = false,
  removes = false,
  failed = false,
  pending = null,
  approve = null,
  decline,
  ...picture
}: Picture & {
  source: string;
  details?: readonly DetailRow[];
  action: string;
  name: string;
  what?: string | null;
  /** Small lines under it. */
  facts?: readonly string[];
  /** Takes the full width under the print, above the buttons: a field, or what a person has to read before they answer. */
  children?: ReactNode;
  error?: string | null;
  /** Prints the new version over a faded old one. */
  update?: boolean;
  /** A click takes something away: red, and the drawing is half erased. */
  removes?: boolean;
  failed?: boolean;
  /** What the button says while the action runs. */
  pending?: string | null;
  /** Null when there is nothing to do but close. */
  approve?: {
    label: string;
    onClick: () => void;
    disabled?: boolean;
    /** Not possible yet, and it shows: no source typed, or the version is still being looked up. */
    blocked?: boolean;
  } | null;
  decline: { label: string; onClick: () => void; disabled?: boolean };
}) {
  const [open, setOpen] = useState(false);
  const inks = picture.art?.inks ?? inksFor(name);
  const headline = removes || failed ? RED : inks[0];
  const press: Press = failed
    ? "stopped"
    : removes
      ? pending === null
        ? "erased"
        : "erasing"
      : pending === null
        ? "still"
        : "printing";
  const sourceClass =
    "max-w-full text-left font-mono text-[11px] leading-[14px] font-bold tracking-[0.02em] [overflow-wrap:anywhere] opacity-55";
  const buttons = (
    <div className="flex items-center gap-4">
      {approve === null ? null : (
        <button
          type="button"
          disabled={pending !== null || approve.disabled || approve.blocked}
          onClick={approve.onClick}
          className={cn(
            PAPER_BUTTON,
            pending !== null
              ? "border-[#1b1a17]/35 text-current"
              : removes
                ? "bg-[#c22a1f]"
                : "bg-[#1b1a17]",
            approve.blocked && "opacity-40 disabled:hover:opacity-40",
            FOCUS,
          )}
        >
          {pending ?? approve.label}
        </button>
      )}
      {pending !== null ? null : (
        <button
          type="button"
          disabled={decline.disabled}
          onClick={decline.onClick}
          className={cn(
            approve === null
              ? [PAPER_BUTTON, "bg-[#1b1a17]"]
              : "cursor-pointer rounded-sm text-[14px] font-medium opacity-65 transition-opacity hover:opacity-100",
            FOCUS,
          )}
        >
          {decline.label}
        </button>
      )}
    </div>
  );
  return (
    <div
      className="@container max-h-[calc(100dvh-2rem)] w-full overflow-x-hidden overflow-y-auto rounded-2xl shadow-[0_14px_34px_-10px_rgb(0_0_0/0.7),0_3px_8px_-2px_rgb(0_0_0/0.45)]"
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
            picture={{ ...picture, small: Boolean(children) }}
            inks={inks}
            press={press}
            update={update}
          />
          <div
            className={cn(
              "relative z-20 flex flex-col items-start p-6",
              children ? "@md:min-h-[176px]" : "min-h-[280px]",
            )}
          >
            {details.length === 0 ? (
              <p className={sourceClass}>{source}</p>
            ) : (
              <button
                type="button"
                aria-expanded={open}
                aria-label={`${source}. Details`}
                onClick={() => setOpen(!open)}
                className={cn(
                  sourceClass,
                  "cursor-pointer rounded-sm transition-opacity hover:opacity-90",
                  FOCUS,
                )}
              >
                {source}
                <Icon
                  name="ChevronDown"
                  aria-hidden
                  className={cn(
                    "ml-1 inline size-3 align-[-1.5px] transition-transform",
                    open && "rotate-180",
                  )}
                />
              </button>
            )}
            <DialogTitle className="mt-2.5 text-[27px] leading-[1.06] font-bold tracking-[-0.035em] [overflow-wrap:anywhere] @md:max-w-[212px]">
              <span
                className="block whitespace-nowrap"
                style={{ color: `color-mix(in oklab, ${headline} 92%, black)` }}
              >
                {action}
              </span>{" "}
              {name}
            </DialogTitle>
            <DialogDescription
              asChild
              className="mt-3 space-y-1.5 text-current @md:max-w-[196px]"
            >
              <div>
                {what === null ? null : (
                  <p className="line-clamp-4 text-[14px] leading-[1.38] opacity-80">
                    {what}
                  </p>
                )}
                <div>
                  {facts.map((fact) => (
                    <p
                      key={fact}
                      className="text-[12px] leading-[1.4] opacity-60"
                    >
                      {fact}
                    </p>
                  ))}
                </div>
              </div>
            </DialogDescription>
            {children ? null : (
              <div className="mt-auto pt-14 @md:pt-5">{buttons}</div>
            )}
          </div>
        </div>
        {children ? (
          <div className="relative z-20 space-y-5 px-6 pb-6">
            {children}
            {buttons}
          </div>
        ) : null}
        {error === null ? null : (
          <p
            role="alert"
            className="relative z-20 mx-6 max-h-40 overflow-y-auto border-t border-dashed border-[#1b1a17]/30 py-4 text-[12px] leading-[1.45] [overflow-wrap:anywhere] whitespace-pre-wrap"
            style={{ color: `color-mix(in oklab, ${RED} 72%, black)` }}
          >
            {error}
          </p>
        )}
        {open && details.length > 0 ? (
          <div className="relative z-20 mx-6 pb-4">
            <PrintRows rows={details} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Labels and values under a dashed line. A web address is a link to itself. */
export function PrintRows({ rows }: { rows: readonly DetailRow[] }) {
  return (
    <dl className="space-y-1 border-t border-dashed border-[#1b1a17]/30 pt-4 font-mono text-[11px] leading-4">
      {rows.map((row) => (
        <div key={row.label} className="flex gap-3">
          <dt className="w-24 shrink-0 opacity-55">{row.label}</dt>
          <dd className="min-w-0 [overflow-wrap:anywhere]">
            {row.value.startsWith("https://") ? (
              <a
                href={row.value}
                target="_blank"
                rel="noreferrer"
                className={cn("rounded-sm underline underline-offset-2", FOCUS)}
              >
                {row.value}
              </a>
            ) : (
              row.value
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A text field on paper. */
export function PrintField(props: ComponentProps<"input">) {
  return (
    <input
      type="text"
      autoComplete="off"
      spellCheck={false}
      className="h-10 w-full rounded-md border border-[#1b1a17]/30 bg-[#f8f3e6] px-3 font-mono text-[12.5px] text-[#1b1a17] outline-none placeholder:text-[#1b1a17]/40 focus:border-[#1b1a17]"
      {...props}
    />
  );
}

/** What a print says about a plugin that is installed or updated. */
export const pluginPrint = (plugin: DescribedPlugin) => ({
  source: plugin.source,
  name: plugin.name,
  what: plugin.what,
  icon: plugin.icon,
  iconUrl: plugin.iconUrl,
  facts: [
    ...(plugin.reviewed === null
      ? []
      : [plugin.reviewed ? "Reviewed by Cloudroom." : "Not reviewed."]),
    "Full access to your computer.",
  ],
});
