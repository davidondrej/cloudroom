import { useRef, useState, type CSSProperties } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import { z } from "zod";
import { AUTOMATIONS_ROUTE_PATH, getThreadRoutePath } from "@cloudroom/client-core";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { refillDate } from "@/components/CloudQueue";
import { COLORS, RangeToggle, Stat, change, n, percent, sum } from "@/components/settings/UsageSection";
import { SettingsSection } from "@/components/ui/settings-section.js";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { useResizeObserver } from "@/hooks/useElementObservers";
import { sdk } from "@/lib/net/sdk";
import { createLastKnownCache } from "@/lib/settings/caches";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { inNativeApp, openUpgrade } from "@/lib/upgrade-prompt";
import { cronCadence } from "../../../../../plugins/automations/lib/format-schedule";

// Settings → Analytics → Cloud Credits: a map of everything that burned credits, by name and sized by how much (David,
// 2026-12-29). The website builds the data (web/lib/credit-map.ts).
const partSchema = z.object({ id: z.string().optional(), name: z.string(), credits: z.number() });
const itemSchema = partSchema.extend({ cron: z.string().nullish(), runs: z.number().optional(), threads: z.number().optional(), parts: z.array(partSchema) });
const groupSchema = z.object({ credits: z.number(), count: z.number(), items: z.array(itemSchema) });
const rangeSchema = z.object({ credits: z.number(), before: z.number().nullable(), loops: groupSchema, threads: groupSchema, other: groupSchema });
const mapSchema = z.object({ perDay: z.number(), "24h": rangeSchema, "7d": rangeSchema, "30d": rangeSchema });
export type CreditsMap = z.infer<typeof mapSchema>;
type Group = z.infer<typeof groupSchema>;

/** Per account, so a sign-out or account switch never shows the last account's threads. */
export const creditsMapKey = (accountId: string) => ["cloudroom-credits-map", accountId];
// The last map per account, so the tab opens instantly, even after a restart.
const mapCache = createLastKnownCache<CreditsMap>({ prefix: "room.credits-map", version: "1", schema: mapSchema, maxEntries: 2, obsoletePrefixes: ["room.credits-wave"] });

/** One account's map: its last saved copy at once, then a refresh. Analytics preloads it, the tab shows it. */
export const creditsMapQuery = (accountId: string) => queryOptions({
  queryKey: creditsMapKey(accountId),
  // Throws when the request fails, so the last saved map stays on screen.
  queryFn: async ({ signal }) => {
    const response = await fetchWithAppSurface("/api/v1/cloudroom/account/usage-wave", { signal });
    if (!response.ok) throw new Error(`Cloud Credits map: ${response.status}`);
    const { map } = z.object({ wave: z.object({ map: mapSchema }) }).parse(await response.json()).wave;
    mapCache.write(mapCache.key(accountId), map);
    return map;
  },
  enabled: accountId !== "",
  initialData: () => (accountId ? mapCache.read(mapCache.key(accountId)) ?? undefined : undefined),
  // Saved data counts as stale, so every first visit refetches.
  initialDataUpdatedAt: 0,
  staleTime: 300_000,
  refetchOnWindowFocus: false,
});

const RANGES = { "24h": "24 hours", "7d": "7 days", "30d": "30 days" } as const;
type Range = keyof typeof RANGES;
const DAY = 86_400_000;

/** When the credits left run out at the last 7 days' pace, or the refill when they last until then. */
function forecast(left: number | null, perDay: number, resetsAt: string | null | undefined, now = Date.now()) {
  const refill = refillDate(resetsAt, now), end = left === null || perDay < 1 ? Infinity : now + (left / perDay) * DAY;
  if (refill && end >= Date.parse(resetsAt!)) return { label: "Refill", value: refill, sub: left === null ? undefined : "you'll make it" };
  const value = end === Infinity ? "—" : end <= now ? "Now" : end > now + 365 * DAY ? "1 year+"
    : new Date(end).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return { label: "Runs out", value, sub: refill ? `refill ${refill}` : undefined };
}

interface Rect { x: number; y: number; w: number; h: number }
/** Blocks sized by area: squarified rows along the shorter side, so blocks stay close to square. */
function squarify(values: number[], width: number, height: number) {
  const scale = (width * height) / Math.max(sum(values), 1e-9), areas = values.map((value) => value * scale), rects: Rect[] = [];
  const worst = (row: number[], side: number) => Math.max((side * side * Math.max(...row)) / sum(row) ** 2, sum(row) ** 2 / (side * side * Math.min(...row)));
  let x = 0, y = 0, w = width, h = height;
  for (let i = 0; i < areas.length;) {
    const side = Math.min(w, h);
    let row = [areas[i]!];
    while (i + row.length < areas.length && worst([...row, areas[i + row.length]!], side) <= worst(row, side)) row = [...row, areas[i + row.length]!];
    const thick = sum(row) / side;
    let offset = 0;
    for (const area of row) {
      rects.push(w >= h ? { x, y: y + offset, w: thick, h: area / thick } : { x: x + offset, y, w: area / thick, h: thick });
      offset += area / thick;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    i += row.length;
  }
  return rects;
}
/** Full-width strips, so long names fit. The first and the last, "N smaller loops", share the top row when both come out
 *  wide enough to read. */
function strips(values: number[], w: number, h: number): Rect[] {
  const px = h / Math.max(sum(values), 1e-9), first = values[0]!, last = values.at(-1)!, both = first + last;
  const pair = values.length > 1 && Math.min(first, last) / both > 0.35;
  let y = pair ? both * px : 0;
  return values.map((value, i) => {
    if (pair && i === 0) return { x: 0, y: 0, w: (w * first) / both, h: both * px };
    if (pair && i === values.length - 1) return { x: (w * first) / both, y: 0, w: (w * last) / both, h: both * px };
    y += value * px;
    return { x: 0, y: y - value * px, w, h: value * px };
  });
}

const KINDS = {
  loops: { title: "Loops", color: COLORS[0]!, tint: 26, most: 8, rest: (count: number) => `${n(count)} smaller loops` },
  threads: { title: "Threads", color: COLORS[1]!, tint: 24, most: 5, rest: () => "Other models" },
  other: { title: "Everything else", color: COLORS[2]!, tint: 34, most: 5, rest: (count: number) => `${n(count)} more` },
} as const;
type Kind = keyof typeof KINDS;
interface Block { name: string; credits: number; fact: string; parts: Group["items"][number]["parts"]; tint: number; rest?: boolean }

const count = (value: number, word: string) => `${n(value)} ${word}${value === 1 ? "" : "s"}`;
/** Loop names often end in "(every 15 min, Opus 5.6)". The block says that already. */
const shortName = (name: string) => name.replace(/\s*\([^()]*\)\s*$/, "") || name;
/** A group's blocks: the biggest by name, then one for the rest. `least` is the share a block needs to be readable. */
function blocksOf(kind: Kind, { items, count: all, credits }: Group, least: number): Block[] {
  const fits = items.findIndex((item, i) => i > 0 && (i >= KINDS[kind].most || item.credits < least * credits));
  // Never a block for "1 more": the last one shows its own name.
  const shown = fits < 0 || all - fits === 1 ? items.length : fits, rest = items.slice(shown);
  const threads = (value: number, total: number) => `${count(value, "thread")}${value > 1 ? `, ${n(total / value)} each` : ""}`;
  const blocks = items.slice(0, shown).map((item, i): Block => ({ name: item.name, credits: item.credits, parts: item.parts, tint: kind === "loops" && i === 0 ? 40 : KINDS[kind].tint,
    fact: item.threads !== undefined ? threads(item.threads, item.credits) : [item.cron ? cronCadence(item.cron) : "", item.runs ? count(item.runs, "run") : ""].filter(Boolean).join(", ") }));
  if (rest.length === 0) return blocks;
  const left = credits - sum(blocks.map((block) => block.credits));
  return [...blocks, { name: KINDS[kind].rest(all - shown), credits: left, tint: 16, rest: true, fact: rest.map((item) => shortName(item.name)).join(", "), parts: rest.map(({ name, credits: used }) => ({ name, credits: used })) }];
}

/** The thinnest strip that shows a line of text, and the height from which a group has room for strips. */
const STRIP = 15, TALL = 160;
/** As many named blocks as can all be read, in boxes or strips, as square as that allows. Loops, with long names, get strips. */
function arrange(kind: Kind, group: Group, w: number, h: number) {
  const tall = h >= TALL, readable = (rect: Rect) => (rect.w >= 56 && rect.h >= 42) || (rect.w >= 110 && rect.h >= STRIP - 0.5);
  // The share a block needs for its own name: from a small box up, until every block can be read.
  const shares = [tall ? STRIP / h : 60 / w, ...Array.from({ length: 10 }, (_, i) => (2_400 / (w * h)) * 1.25 ** i)].map((share) => Math.min(0.5, share)).sort((x, y) => x - y);
  let blocks: Block[] = [], rects: Rect[] = [];
  for (const least of shares) {
    blocks = blocksOf(kind, group, least);
    const values = blocks.map((block) => Math.max(block.credits, least * group.credits));
    const boxes = [1, 1.1, 1.25, 1.5, 2, 3].map((wider) => squarify(values, w / wider, h).map((rect) => ({ ...rect, x: rect.x * wider, w: rect.w * wider })));
    const layouts = [...(tall && kind === "loops" ? [] : boxes), ...(tall ? [strips(values, w, h)] : [])], fits = layouts.find((each) => each.every(readable));
    rects = fits ?? layouts[0]!;
    if (fits) break;
  }
  return blocks.map((block, i) => ({ block, rect: rects[i]! }));
}

/** One block. It shows what fits: a line, a small box, or a big one that also lists what is inside. */
function Tile({ block, rect: { x, y, w, h }, color, total, onOpen, onOpenThread }: { block: Block; rect: Rect; color: string; total: number; onOpen?: () => void; onOpenThread: (id: string) => void }) {
  const big = w >= 112 && h >= 105, line = !big && (h < 42 || w >= 280), Box = onOpen ? "button" : "div";
  // A wide "N smaller loops" is all about its names: they get two columns, and the total moves up beside the title.
  const names = big && block.rest && w >= 230;
  const fact = block.fact && (big ? !block.rest : line ? w >= 220 : w >= 80 && h >= 66)
    ? <span className={cn("text-foreground/60", big ? "truncate leading-[18px]" : line ? "min-w-0 shrink-[1000] truncate text-[10px]" : "line-clamp-2 text-[10px]")} style={big || line ? undefined : { WebkitLineClamp: Math.floor((h - 44) / 14) }}>{block.fact}</span> : null;
  return (
    <div role="listitem" className="absolute p-px" style={{ left: x, top: y, width: w, height: h }}>
      <Box
        onClick={onOpen}
        title={[block, ...block.parts].map(({ name, credits }) => `${name}: ${n(credits)} credits`).join("\n")}
        className={cn("flex size-full overflow-hidden text-left text-[11px] leading-[14px] text-foreground", onOpen && "hover:brightness-125", line ? "items-center gap-2 px-2.5" : "flex-col", big ? "p-2.5" : !line && "px-2 py-1.5")}
        style={{ background: `color-mix(in oklab, ${color} ${block.tint}%, var(--background))` }}
      >
        {w < 50 ? null : (
          <>
            <span className={big ? "line-clamp-2 shrink-0 text-sm leading-5 font-medium" : line ? "truncate" : h < 60 ? "w-full truncate" : "line-clamp-2 w-full"}>{shortName(block.name)}</span>
            {fact}
            {/* Names that don't fit wrap into a second column, out of sight, so no line is cut in half. The empty first
                item lets the first name wrap too. */}
            {big ? (
              <span className={cn("my-1.5 flex min-h-0 w-full flex-1 flex-col flex-wrap gap-x-4 overflow-hidden", !names && "before:w-full before:content-['']")}>
                {block.parts.map((part, i) => {
                  const inside = <><span className="truncate">{shortName(part.name)}</span><span className="shrink-0 font-mono text-[10.5px] tabular-nums">{n(part.credits)}</span></>;
                  const row = cn("flex justify-between gap-3 text-left leading-[17px] text-foreground/80", names ? "w-[calc(50%-0.5rem)]" : "w-full");
                  return part.id ? <button key={i} type="button" title={part.name} onClick={() => onOpenThread(part.id!)} className={cn(row, "hover:text-foreground hover:underline")}>{inside}</button> : <span key={i} title={part.name} className={row}>{inside}</span>;
                })}
              </span>
            ) : null}
            <span className={cn("font-mono tabular-nums", line ? "ml-auto" : "mt-auto", names ? "absolute top-[11px] right-[11px] text-xs leading-5" : big && "text-xl leading-6 tracking-[-0.02em]")}>
              {n(block.credits)}
              {big && w >= 140 ? <span className="ml-2 text-[11px] tracking-normal text-foreground/60">{percent(block.credits, total)}</span> : null}
            </span>
          </>
        )}
      </Box>
    </div>
  );
}

function MapGroup({ kind, title, group, total }: { kind: Kind; title: string; group: Group; total: number }) {
  const navigate = useNavigate(), ref = useRef<HTMLDivElement>(null), { width = 0, height = 0 } = useResizeObserver({ ref });
  const { color } = KINDS[kind], tiles = width > 0 && height > 0 ? arrange(kind, group, width, height) : [];
  const openThread = (threadId: string) => void sdk.threads.get({ threadId }).then((thread) => navigate(getThreadRoutePath({ projectId: thread.projectId, threadId }))).catch(() => {});
  return (
    <div className="flex min-h-[4.25rem] min-w-52 basis-0 flex-col" style={{ flexGrow: group.credits }}>
      <div className="flex h-6 shrink-0 items-center gap-2 px-px text-xs">
        <span className="size-2 shrink-0" style={{ background: color }} />
        <span className="truncate font-medium text-foreground">{title}</span>
        <span className="font-mono text-muted-foreground tabular-nums">{n(group.credits)}</span>
        <span className="ml-auto font-mono text-foreground tabular-nums">{percent(group.credits, total)}</span>
      </div>
      <div ref={ref} role="list" aria-label={title} className="relative min-h-0 flex-1">
        {tiles.map(({ block, rect }, i) => (
          <Tile key={i} block={block} rect={rect} total={total} onOpenThread={openThread} color={color}
            onOpen={kind === "loops" ? () => navigate(AUTOMATIONS_ROUTE_PATH) : undefined} />
        ))}
      </div>
    </div>
  );
}

/** The biggest group beside the others, or above them when it is most of the total or the page is narrow. */
function CreditsMapView({ range }: { range: CreditsMap[Range] }) {
  const groups = (["loops", "threads", "other"] as const).map((kind) => ({ kind, group: range[kind], title: KINDS[kind].title as string }))
    .filter(({ group }) => Math.round(group.credits) > 0).sort((a, b) => b.group.credits - a.group.credits);
  const [main, ...rest] = groups;
  if (!main) return null;
  if (rest.length === 0 && main.kind === "other") main.title = "Models and tools";
  const beside = main.group.credits <= range.credits * 0.75;
  // As tall as there is something to show.
  const height = Math.min(421, 140 + 17 * sum(groups.flatMap(({ group }) => group.items.map((item) => 1 + item.parts.length))));
  return (
    <div className="@container">
      <div className={cn("flex h-[calc(var(--map-height)*1.5)] flex-col gap-2.5 @lg:h-(--map-height)", beside && "@lg:flex-row")} style={{ "--map-height": `${height}px` } as CSSProperties}>
        <MapGroup {...main} total={range.credits} />
        {rest.length > 0 ? (
          <div className={cn("flex min-w-0 basis-0 flex-col gap-1.5", !beside && "@lg:min-h-[4.25rem] @lg:flex-row @lg:gap-2.5")} style={{ flexGrow: sum(rest.map(({ group }) => group.credits)) }}>
            {rest.map((each) => <MapGroup key={each.kind} {...each} total={range.credits} />)}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function CreditsUsageSection() {
  const account = useCloudroomAccount().data, accountId = account?.account?.id ?? "";
  const [range, setRange] = useState<Range>("30d");
  const { data: map, isError } = useQuery(creditsMapQuery(accountId));
  if (!accountId) return null;
  if (!map) return <p className="text-sm text-muted-foreground">{isError ? "Couldn't load Cloud Credits." : "Loading…"}</p>;
  const usage = account?.planUsage, used = map[range];
  const left = usage && usage.credits !== null ? Math.max(0, usage.creditsLimit - usage.credits) + Math.max(0, usage.extraCredits ?? 0) : null;
  return (
    <SettingsSection
      title="Cloud Credits"
      description="Everything that burned your credits, sized by how much."
      action={<RangeToggle value={range} options={(Object.keys(RANGES) as Range[]).map((value) => ({ value, label: value }))} onChange={setRange} />}
      plain
    >
      <div className="space-y-3.5">
        <div className="flex gap-3">
          <Stat label={`Credits · ${range}`} value={n(used.credits)} sub={used.before ? change(used.credits, used.before) : undefined} title={used.before ? `Compared with the ${RANGES[range]} before` : undefined} />
          <div className="min-w-0 flex-1 border border-border px-3.5 py-3">
            <div className="text-[11px] tracking-[0.08em] text-muted-foreground uppercase">Left</div>
            <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <span className="font-mono text-xl text-foreground tabular-nums">{left === null ? "—" : n(left)}</span>
              {!inNativeApp() && <button
                type="button"
                onClick={() => openUpgrade("analytics_credits")}
                className="shrink-0 border border-border px-1.5 leading-5 text-xs text-primary-text hover:bg-primary/10"
              >
                + buy more
              </button>}
            </div>
          </div>
          <Stat {...forecast(left, map.perDay, usage?.resetsAt)} title="At the pace of your last 7 days" />
        </div>
        {Math.round(used.credits) > 0 ? <CreditsMapView range={used} /> : <p className="py-10 text-center text-sm text-muted-foreground">No Cloud Credits used in the last {RANGES[range]}.</p>}
      </div>
    </SettingsSection>
  );
}
