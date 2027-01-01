import { cn } from "@cloudroom/shared-ui/lib/utils";

// What the website tells the agent once its sandbox is resized (web/lib/sandbox-resize.ts). Messages from before
// 2026-12-19 don't have the old size.
const RESIZED =
  /^\[Cloudroom\] This sandbox has been resized to (\d+) vCPUs and (\d+) GiB RAM(?: \(was (\d+) vCPUs and (\d+) GiB RAM\))?\.(?: Its disk is now (\d+) GB \(was (\d+) GB\)\.)?/;
const GB_PER_CHIP = 4;
const GB_PER_PLATE = 16;

interface Size {
  vcpus: number;
  gb: number;
}

interface Resize {
  now: Size;
  was: Size | null;
  /** In GB, only when it grew. */
  disk: { now: number; was: number } | null;
}

/** The finished resize this message reports, or null for any other message. */
export function sandboxResize(text: string): Resize | null {
  const match = RESIZED.exec(text);
  if (match === null) return null;
  return {
    now: { vcpus: Number(match[1]), gb: Number(match[2]) },
    was:
      match[3] === undefined
        ? null
        : { vcpus: Number(match[3]), gb: Number(match[4]) },
    disk:
      match[5] === undefined
        ? null
        : { now: Number(match[5]), was: Number(match[6]) },
  };
}

/** One CPU core or memory chip: gray for what was there, the accent color for what was added. */
function Cell({
  index,
  now,
  was,
  x,
  y,
  width,
  height,
}: {
  index: number;
  now: number;
  was: number;
  x: number;
  y: number;
  width: number;
  height: number;
}) {
  const filled = (value: number) =>
    width * Math.min(Math.max(value - index, 0), 1);
  const kept = filled(Math.min(now, was));
  return (
    <>
      <rect
        x={x + 0.5}
        y={y + 0.5}
        width={width - 1}
        height={height - 1}
        rx="1"
        fill="#0d0d0d"
        stroke="#fff"
        strokeOpacity=".14"
      />
      <rect x={x} y={y} width={kept} height={height} rx="1" fill="#a9a9a9" />
      <rect
        x={x + kept}
        y={y}
        width={filled(now) - kept}
        height={height}
        rx="1"
        className="fill-primary"
      />
    </>
  );
}

const GOLD = "#b08c3e";

/** A tile per vCPU, up to the biggest sandbox (16). */
function Cpu({ now, was }: { now: number; was: number }) {
  return (
    <svg viewBox="-4 -4 50 50" className="size-[50px] shrink-0" aria-hidden>
      <path
        d="M8-1H34M8 43H34M-1 8V34M43 8V34"
        stroke={GOLD}
        strokeWidth="4"
        strokeDasharray="2 2"
      />
      <rect
        x=".5"
        y=".5"
        width="41"
        height="41"
        rx="3.5"
        fill="#1a1a1a"
        stroke="#fff"
        strokeOpacity=".22"
      />
      {Array.from({ length: 16 }, (_, index) => (
        <Cell
          key={index}
          index={index}
          now={now}
          was={was}
          x={6 + (index % 4) * 8}
          y={6 + Math.floor(index / 4) * 8}
          width={6}
          height={6}
        />
      ))}
    </svg>
  );
}

/** A memory stick with a chip per 4 GB, up to the biggest sandbox (32 GB). */
function MemoryStick({ now, was }: { now: number; was: number }) {
  return (
    <svg viewBox="0 0 136 34" className="w-full max-w-[136px]" aria-hidden>
      <rect
        x=".5"
        y=".5"
        width="135"
        height="33"
        rx="2"
        fill="#262626"
        stroke="#fff"
        strokeOpacity=".26"
      />
      {Array.from({ length: 8 }, (_, index) => (
        <Cell
          key={index}
          index={index}
          now={now / GB_PER_CHIP}
          was={was / GB_PER_CHIP}
          x={6 + index * 15 + (index > 3 ? 7 : 0)}
          y={5}
          width={12}
          height={17}
        />
      ))}
      <path
        d="M5 29.5H73M79 29.5H131"
        stroke={GOLD}
        strokeWidth="5"
        strokeDasharray="2 1"
      />
      <path d="M76 27V34" stroke="#0b0b0b" strokeWidth="3" />
    </svg>
  );
}

/** A drive with a plate per 16 GB, up to the biggest disk (128 GB). */
function Drive({ now, was }: { now: number; was: number }) {
  return (
    <svg viewBox="0 0 136 34" className="w-full max-w-[136px]" aria-hidden>
      <rect
        x=".5"
        y=".5"
        width="135"
        height="33"
        rx="5"
        fill="#1a1a1a"
        stroke="#fff"
        strokeOpacity=".22"
      />
      {Array.from({ length: 8 }, (_, index) => (
        <Cell
          key={index}
          index={index}
          now={now / GB_PER_PLATE}
          was={was / GB_PER_PLATE}
          x={9 + index * 13}
          y={8}
          width={11}
          height={18}
        />
      ))}
      <circle cx="123" cy="17" r="2.5" className="fill-primary" />
    </svg>
  );
}

function Amount({
  now,
  was,
  unit,
}: {
  now: number;
  was: number | undefined;
  unit: string;
}) {
  return (
    <div className="shrink-0 whitespace-nowrap">
      <div className="text-base font-semibold leading-snug text-white/95">
        {now} {unit}
      </div>
      {was === undefined ? null : (
        <div className="text-xs text-white/50">
          {now > was
            ? `up from ${was}`
            : now < was
              ? `down from ${was}`
              : "no change"}
        </div>
      )}
    </div>
  );
}

function headline({ now, was, disk }: Resize): string {
  const changes = was === null ? [] : [now.vcpus - was.vcpus, now.gb - was.gb];
  if (disk) changes.push(disk.now - disk.was);
  const grew = changes.some((change) => change > 0);
  const shrank = changes.some((change) => change < 0);
  if (grew === shrank) return "Sandbox resized";
  return grew ? "Sandbox upgraded" : "Sandbox downsized";
}

/** A finished sandbox resize as a centered card, so it doesn't look like the user wrote it (David, 2026-12-19, design
 *  3 of 8). Always dark, like hardware, as the card that asked for it. In a narrow chat each part sits above its
 *  number. */
export function SandboxResizeNotice({
  resize,
}: {
  resize: Resize;
}) {
  const { now, was, disk } = resize;
  // A bigger disk alone shows only the disk. All three parts keep their pictures above their numbers.
  const compute =
    disk === null || was?.vcpus !== now.vcpus || was?.gb !== now.gb;
  const row = !compute || disk === null;
  const part = cn(
    "flex min-w-0 flex-1 flex-col items-center gap-2 px-3 text-center",
    row &&
      "@min-[460px]:flex-row @min-[460px]:gap-3 @min-[460px]:px-4 @min-[460px]:text-left",
  );
  const picture = cn(
    "flex h-[50px] w-full items-center justify-center",
    row && "@min-[460px]:w-auto",
  );
  return (
    <div
      className="@container my-3.5 flex w-full flex-col items-center gap-2"
      data-message-column=""
    >
      <div
        title="The sandbox restarted. Files and chat are kept. Running processes, such as dev servers, stopped."
        className={cn(
          "dark flex w-full items-center rounded-xl border border-white/12 bg-[#0b0b0b] py-3",
          compute ? "max-w-[540px]" : "max-w-[270px]",
        )}
      >
        {compute ? (
          <>
            <div
              className={cn(
                part,
                row && "@min-[460px]:basis-2/5 @min-[460px]:grow-0",
              )}
            >
              <div className={picture}>
                <Cpu now={now.vcpus} was={was?.vcpus ?? now.vcpus} />
              </div>
              <Amount now={now.vcpus} was={was?.vcpus} unit="vCPU" />
            </div>
            <div className="w-px shrink-0 self-stretch bg-white/10" />
            <div className={part}>
              <div className={cn(picture, row && "@min-[460px]:w-[136px]")}>
                <MemoryStick now={now.gb} was={was?.gb ?? now.gb} />
              </div>
              <Amount now={now.gb} was={was?.gb} unit="GB RAM" />
            </div>
          </>
        ) : null}
        {compute && disk ? (
          <div className="w-px shrink-0 self-stretch bg-white/10" />
        ) : null}
        {disk ? (
          <div className={part}>
            <div className={cn(picture, row && "@min-[460px]:w-[136px]")}>
              <Drive now={disk.now} was={disk.was} />
            </div>
            <Amount now={disk.now} was={disk.was} unit="GB disk" />
          </div>
        ) : null}
      </div>
      <div className="text-xs text-muted-foreground">{headline(resize)}</div>
    </div>
  );
}
