import { useEffect, useState } from "react";
import type { RoomDesktopInfo } from "@cloudroom/desktop-contract";
import { formatDownloadTime, formatSpeed } from "@/lib/display/download";

const GLIDE_STEPS = 10;
const STALL_MS = 5_000;

/**
 * The update download for the bar and the pill. Reports come about once a second, so this moves evenly from one to the
 * next. Null when there is none: older desktop apps don't report it, and neither does the first second.
 */
export function useUpdateDownload(
  progress: RoomDesktopInfo["downloadProgress"],
) {
  const target = progress?.transferred ?? 0;
  const [shown, setShown] = useState(target);
  const [stalledAt, setStalledAt] = useState<number | null>(null);

  useEffect(() => {
    let steps = GLIDE_STEPS;
    const glide = setInterval(() => {
      const left = steps--;
      setShown((value) =>
        left > 1 ? value + (target - value) / left : target,
      );
      if (left <= 1) clearInterval(glide);
    }, 1_000 / GLIDE_STEPS);
    const stall = setTimeout(() => setStalledAt(target), STALL_MS);
    return () => {
      clearInterval(glide);
      clearTimeout(stall);
    };
  }, [target]);

  if (!progress || progress.total <= 0) return null;
  const { bytesPerSecond, total } = progress;
  // A download that starts over begins at 0 again. Don't run backwards.
  const left = Math.max(0, total - Math.min(shown, target));
  const percent = 100 - (left / total) * 100;
  if (left === 0) return { percent, status: "Unpacking…", left: null };
  const megabytes = `${Math.ceil(left / 1e6)} MB left`;
  if (stalledAt === target || bytesPerSecond <= 0) {
    return { percent, status: "Waiting for network…", left: megabytes };
  }
  const time = formatDownloadTime(Math.ceil(left / bytesPerSecond));
  return {
    percent,
    status: formatSpeed(bytesPerSecond),
    left: `${megabytes} · ${time}`,
  };
}

/** `tickMs`: how often `percent` changes, so the bar moves evenly in between. */
export function UpdateProgressBar({
  label,
  percent,
  status,
  detail,
  tickMs,
}: {
  label: string;
  percent: number;
  status: string;
  detail: string | null;
  tickMs: number;
}) {
  return (
    <div className="flex flex-col gap-1.5 pt-1.5 pl-6.5">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuenow={Math.floor(percent)}
        className="h-1.5 w-full overflow-hidden rounded-full bg-foreground/10"
      >
        <div
          className="h-full rounded-full bg-foreground/75 transition-[width] ease-linear"
          style={{ width: `${percent}%`, transitionDuration: `${tickMs}ms` }}
        />
      </div>
      <p className="flex justify-between text-2xs text-muted-foreground tabular-nums">
        <span>{status}</span>
        <span>{detail}</span>
      </p>
    </div>
  );
}
