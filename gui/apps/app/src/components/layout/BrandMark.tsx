import { useBackgroundLocalDownload } from "@/components/pickers/LocalModelInstaller";
import { RoomLogo } from "@/components/ui/cloudroom-logo";
import { useBrandMark } from "@/hooks/useBrandMark";
import {
  CHROME_ROW_CLASS,
  MACOS_CHROME_CONTROL_AXIS_CLASS,
} from "@/lib/room-desktop";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";

/**
 * The Cloudroom logo and name, shown in the top bar (Settings > Appearance).
 * While a local model downloads, it takes turns with the download's name and
 * percent, so the model picker can be closed (docs/scopes/local-models.md).
 */
export function BrandMark() {
  const download = useBackgroundLocalDownload();
  const mark = (
    <>
      <RoomLogo className="size-[1.125rem] rounded-[22%]" />
      <span>
        cloudroom
        <span className="ml-[0.08em] inline-block size-[0.18em] bg-primary" />
      </span>
    </>
  );
  const failed = download?.status === "error";
  const done = download?.status === "done";
  return (
    <div
      data-testid="app-brand-mark"
      aria-hidden="true"
      className={cn(
        "pointer-events-none flex shrink-0 items-center gap-2 px-3 text-base leading-none font-semibold tracking-[-0.035em] text-foreground",
        download && "relative overflow-hidden py-1.5",
      )}
    >
      {download ? (
        <>
          {/* A finished download shows "ready" alone until it clears. */}
          {done ? null : (
            <span className="room-brand-swap-mark absolute inset-0 flex items-center justify-center gap-2">
              {mark}
            </span>
          )}
          <span
            data-testid="app-brand-mark-download"
            className={cn(
              "flex items-center gap-1.5 whitespace-nowrap text-[13px] font-medium tracking-normal",
              !done && "room-brand-swap-status",
            )}
          >
            <Icon
              name={failed ? "AlertTriangle" : done ? "Check" : "Download"}
              className={cn("size-3.5", failed ? "text-warning-text" : "text-primary")}
              aria-hidden
            />
            <span className="max-w-52 truncate">{download.modelName}</span>
            <span className="tabular-nums text-subtle-foreground">
              {failed ? "failed" : done ? "ready" : `${download.percent ?? 0}%`}
            </span>
          </span>
        </>
      ) : (
        mark
      )}
    </div>
  );
}

/** For screens with no page header: the same name, centered in the top row. */
export function TopRowBrandMark({
  usesDesktopChrome,
}: {
  usesDesktopChrome: boolean;
}) {
  const [enabled] = useBrandMark();
  if (!enabled) {
    return null;
  }
  return (
    <div
      className={cn(
        CHROME_ROW_CLASS,
        "pointer-events-none absolute inset-x-0 top-0 z-10 justify-center",
        usesDesktopChrome && MACOS_CHROME_CONTROL_AXIS_CLASS,
      )}
    >
      <BrandMark />
    </div>
  );
}
