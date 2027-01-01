import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { COMPUTER } from "@cloudroom/domain/computer-name";
import { useSdk } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { TeamScript } from "./contract.js";
import { errorText } from "./settings.js";

// The popup has fixed colors, so it looks the same in every theme (docs/scopes/org-cloud-environment.md#the-script-popup).
const SURFACE: CSSProperties = {
  background: "linear-gradient(180deg,#2a2b2c,#1d1e1f 46%,#191a1a)",
  boxShadow: "inset 0 1px 0 rgb(255 255 255/.12), inset 0 0 0 1px rgb(255 255 255/.05), 0 40px 70px -20px rgb(0 0 0/.85)",
};
/** Brushed metal, top to bottom: the light on it, the brush marks, the metal. */
const METAL: CSSProperties = {
  backgroundImage: `linear-gradient(108deg,transparent 26%,rgb(255 255 255/.75) 38%,rgb(255 255 255/.12) 47%,transparent 56%),url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='600' height='300'><filter id='n' x='0' y='0' width='100%' height='100%'><feTurbulence type='fractalNoise' baseFrequency='0.004 0.85' numOctaves='3' seed='4'/><feColorMatrix values='0 0 0 0 0.25  0 0 0 0 0.25  0 0 0 0 0.24  0.45 0 0 0 -0.12'/></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>"),linear-gradient(116deg,#f8f8f6,#dadad7 24%,#f3f3f1 45%,#c6c6c2 71%,#e8e8e5)`,
  boxShadow: "inset 0 1.5px 0 #fff, inset 1px 0 0 rgb(255 255 255/.7), 0 22px 26px -10px rgb(0 0 0/.75)",
};
const TERMINAL: CSSProperties = {
  boxShadow: "0 0 0 1px rgb(255 255 255/.1), inset 0 1px 0 rgb(255 255 255/.05), 0 -8px 16px -4px rgb(0 0 0/.5), 0 16px 26px -12px rgb(0 0 0/.8)",
};
/** Cloudroom's cloud, on a 1024 canvas. */
const CLOUD = "M235 820A186 186 0 0 1 181 453A152 152 0 0 1 378 333A228 228 0 0 1 817 425A198 198 0 0 1 775 820Z";

/** The logo, and the cloud pressed into the metal. */
function CardArt() {
  return (
    <>
      <svg aria-hidden viewBox="0 0 1024 1024" className="absolute -top-6 -right-[62px] size-[156px]">
        <filter id="team-script-press" x="-10%" y="-10%" width="120%" height="120%">
          <feOffset in="SourceAlpha" dx="8" dy="13" />
          <feGaussianBlur stdDeviation="12" result="inner" />
          <feComposite in="SourceAlpha" in2="inner" operator="out" result="edge" />
          <feFlood floodOpacity=".5" />
          <feComposite in2="edge" operator="in" result="shade" />
          <feOffset in="SourceAlpha" dx="5" dy="8" result="lower" />
          <feComposite in="lower" in2="SourceAlpha" operator="out" result="rim" />
          <feFlood floodColor="#fff" floodOpacity=".95" />
          <feComposite in2="rim" operator="in" result="light" />
          <feFlood floodOpacity=".055" />
          <feComposite in2="SourceAlpha" operator="in" result="floor" />
          <feMerge><feMergeNode in="floor" /><feMergeNode in="light" /><feMergeNode in="shade" /></feMerge>
        </filter>
        <path d={CLOUD} filter="url(#team-script-press)" />
      </svg>
      <svg aria-hidden viewBox="0 0 1024 1024" className="relative size-8 shrink-0 rounded-[26%]"
        style={{ background: "linear-gradient(180deg,#c6ff1a,#b2ee00)", boxShadow: "inset 0 1px 2px rgb(60 80 0/.55), 0 1px 0 rgb(255 255 255/.95)" }}>
        <g transform="translate(112 90) scale(.78)" fill="#121210" stroke="#121210">
          <path d={CLOUD} fill="#f8f3e0" strokeWidth="58" />
          <circle cx="355" cy="583" r="40" stroke="none" /><circle cx="655" cy="581" r="40" stroke="none" />
          <path d="M455 618Q505 684 555 618" fill="none" strokeWidth="36" strokeLinecap="round" />
        </g>
      </svg>
    </>
  );
}

type Line = { mark: " " | "-" | "+"; text: string };
/** Every line of the script. After an edit, the lines that went or came are marked. */
function linesOf({ approved, text }: TeamScript): Line[] {
  const split = (script: string) => script.replace(/\n+$/, "").split("\n");
  const mark = (sign: Line["mark"], part: string[]) => part.map((line) => ({ mark: sign, text: line }));
  const next = split(text), old = approved === null ? next : split(approved);
  let head = 0, tail = 0;
  while (head < Math.min(old.length, next.length) && old[head] === next[head]) head++;
  while (tail < Math.min(old.length, next.length) - head && old[old.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  const gone = old.slice(head, old.length - tail), came = next.slice(head, next.length - tail), changes: Line[] = [];
  // shared[i][j]: how many lines the rest of both parts still has in common, in order. Huge rewrites skip it.
  const small = gone.length * came.length <= 1_000_000;
  const shared = small ? Array.from({ length: gone.length + 1 }, () => new Array<number>(came.length + 1).fill(0)) : [];
  if (small) for (let i = gone.length - 1; i >= 0; i--) for (let j = came.length - 1; j >= 0; j--)
    shared[i]![j] = gone[i] === came[j] ? shared[i + 1]![j + 1]! + 1 : Math.max(shared[i + 1]![j]!, shared[i]![j + 1]!);
  for (let i = 0, j = 0; i < gone.length || j < came.length;) {
    if (small && i < gone.length && gone[i] === came[j]) { changes.push({ mark: " ", text: gone[i]! }); i++; j++; }
    else if (i < gone.length && (!small || j === came.length || shared[i + 1]![j]! >= shared[i]![j + 1]!)) changes.push({ mark: "-", text: gone[i++]! });
    else changes.push({ mark: "+", text: came[j++]! });
  }
  return [...mark(" ", next.slice(0, head)), ...changes, ...mark(" ", next.slice(next.length - tail))];
}

function ScriptLine({ mark, text }: Line) {
  const note = /^\s*#/.test(text), [, indent, command, rest] = /^(\s*)(\S*)(.*)$/s.exec(text)!;
  return (
    // Long lines wrap: nothing may hide past the right edge.
    <p className={cn("flex min-h-[22px]", mark === "+" && "text-diff-added", mark === "-" && "text-diff-removed")}>
      <span className={cn("w-[2ch] shrink-0 select-none", mark === " " && "opacity-30")}>{mark === " " ? command && !note && "$" : mark}</span>
      <span className={cn("min-w-0 [tab-size:2] whitespace-pre-wrap wrap-anywhere", note && "opacity-50")}>
        {indent}<span className={cn(!note && "font-semibold", mark === " " && !note && "text-primary")}>{command}</span>{rest}
      </span>
    </p>
  );
}

/** Up to nine lines show whole. A longer script is cut and says so. After an edit, it shows only what changed. */
const FITS = 9, FITS_HEIGHT = 290;
function Terminal({ script }: { script: TeamScript }) {
  const [all, setAll] = useState(false), [tall, setTall] = useState(false), content = useRef<HTMLDivElement>(null);
  const lines = linesOf(script).map((line, index) => ({ ...line, index })), count = lines.filter(({ mark }) => mark !== "-").length;
  const changed = ({ mark }: Line) => mark !== " ", changes = lines.filter(changed).length, whole = all || lines.length <= FITS;
  const shown = whole ? lines : changes ? lines.filter((_, index) => lines.slice(Math.max(0, index - 1), index + 2).some(changed)).slice(0, 40) : lines.slice(0, 40);
  const cut = !all && (tall || shown.length < lines.length);
  useLayoutEffect(() => {
    const node = content.current!, measure = () => setTall(node.offsetHeight > FITS_HEIGHT);
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, []);
  return (
    // Only the script gives way on a small screen: the title and the buttons always show.
    <div className={cn("relative -mt-[54px] flex flex-col overflow-hidden rounded-[13px] bg-[#0b0b0b]", all || cut ? "min-h-[180px]" : "min-h-[88px]")} style={TERMINAL}>
      <div aria-hidden className="flex h-8 shrink-0 items-center gap-[7px] border-b border-white/8 bg-white/[.035] px-4">
        {[0, 1, 2].map((dot) => <span key={dot} className="size-[9px] rounded-full bg-white/20" />)}
      </div>
      <div tabIndex={all ? 0 : undefined} className={cn("min-h-0 outline-none", tall && !all ? "h-[262px] overflow-hidden" : "overflow-y-auto")}>
        <div ref={content} className="space-y-[7px] px-5 pt-4 pb-[18px] font-mono text-[15px] leading-[22px] text-white/92">
          {shown.map(({ index, ...line }, row) => (
            <Fragment key={index}>
              {index > (row ? shown[row - 1]!.index + 1 : 0) && <p className="text-white/30">⋯</p>}
              <ScriptLine {...line} />
            </Fragment>
          ))}
          {shown.at(-1)!.index < lines.length - 1 && <p className="text-white/30">⋯</p>}
        </div>
      </div>
      {cut && (
        <div className="relative shrink-0">
          {tall && <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-full h-[72px] bg-linear-to-t from-[#0b0b0b] to-transparent" />}
          <button type="button" onClick={() => setAll(true)}
            className="block h-[46px] w-full cursor-pointer border-t border-white/8 bg-white/[.035] text-[15px] font-medium text-white/80 outline-none hover:bg-white/[.07] hover:text-white focus-visible:bg-white/[.07]">
            {/* A change below the cut must not go unnoticed. */}
            Show all{tall && changes ? ` ${changes} changes` : count > 1 && ` ${count} lines`}
          </button>
        </div>
      )}
    </div>
  );
}

/** maty@acme.com is Maty. A click on the card shows the whole email: a name alone is easy to fake. */
const nameOf = (email: string) => (email.split("@")[0]!.split(/[._+-]/)[0] || email).replace(/^./, (first) => first.toUpperCase());

/** A team's new or changed setup script waits for this member's yes (ADR 20261226-235100): a corner card, then the
 *  script. Give access needs their own click (human-click.ts), so no agent can say yes. The website's /org asks the same. */
export function ScriptReview({ script, team, onAnswer }: { script: TeamScript; team: string; onAnswer: () => void }) {
  const { cloudroom } = useSdk();
  const corner = useCorner("invite", script.id); // An invite goes to people without a team, so the two never meet.
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [problem, setProblem] = useState<string | null>(null);
  const [showEmail, setShowEmail] = useState(false);
  const answer = async (approve: boolean) => {
    setBusy(true); setProblem(null);
    try { await cloudroom.answerTeamScript({ id: script.id, approve }); corner?.answer(approve ? "opened" : "closed"); onAnswer(); }
    catch (failure) { setProblem(errorText(failure).replace(/^HTTP \d+: /, "")); setBusy(false); }
  };
  return (
    <>
      {corner && !open && (
        <div style={corner.style} className={`${corner.className} w-80 space-y-3 rounded-xl border border-border bg-surface-raised-solid p-4 shadow-lg`}>
          <p className="text-sm">{script.approved ? "Your team's setup script changed" : "Review your team's setup script"}. It runs in your Cloud threads once you give it access.</p>
          <Button size="sm" className="ml-auto flex" onClick={() => setOpen(true)}>Review</Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        {/* Focus lands on the popup, not a button: a key pressed too soon must not answer it. */}
        <DialogContent hideCloseButton className="dark max-w-[440px] border-0 bg-transparent shadow-none outline-none md:p-0"
          onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}>
          <div className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-y-auto rounded-[26px] p-5 text-[#ededeb] md:p-7" style={SURFACE}>
            <DialogTitle className="text-[29px] leading-[1.1] tracking-[-0.035em] text-balance wrap-anywhere">
              Give {script.by ? nameOf(script.by) : "your team"}’s {script.approved && "edited "}script access to your {COMPUTER}?
            </DialogTitle>
            <DialogDescription className="sr-only">
              {script.by ?? "An admin"} saved this script for {team}. It runs in your Cloud threads in team repos, with your logins and any access to your computer.
            </DialogDescription>
            <button type="button" disabled={!script.by} aria-label={showEmail ? `Added by ${script.by}` : `${team}. Show who added the script`} onClick={() => setShowEmail(!showEmail)}
              className="relative mx-[14px] mt-6 flex w-[calc(100%-28px)] shrink-0 cursor-pointer items-center gap-3 overflow-hidden rounded-[15px] px-4 pt-3 pb-[66px] text-left text-[18px] leading-tight font-semibold tracking-[-0.03em] text-[#1c1c1b] [text-shadow:0_1px_0_rgb(255_255_255/.85)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/70 disabled:cursor-default"
              style={METAL}>
              <CardArt />
              <span className="relative min-w-0 wrap-anywhere">{showEmail ? script.by : team}</span>
            </button>
            <Terminal script={script} />
            {problem && <p role="alert" className="mt-4 text-[15px] text-destructive-text">{problem}</p>}
            <div className="mt-6 grid grid-cols-[1fr_1.5fr] gap-2.5">
              <Button variant="secondary" className="h-12 rounded-xl bg-white/[.075] px-2 text-[15px] text-white/85 hover:bg-white/[.12]" disabled={busy} onClick={() => void answer(false)}>{script.approved ? "Keep the old one" : "Skip"}</Button>
              <Button variant="contrast" className="h-12 rounded-xl bg-[#f3f3f0] px-2 text-[15px] font-semibold text-[#161717]" disabled={busy} onClick={() => void answer(true)}>Give access</Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
