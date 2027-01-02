import {
  type CSSProperties,
  type PointerEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@/lib/virtualizer";
import { Button } from "@cloudroom/shared-ui/button";
import { EmptyStatePanel } from "@cloudroom/shared-ui/empty-state";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "@cloudroom/shared-ui/select";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { FilePreviewLineRange } from "@cloudroom/client-core";
import { SourceLoadingSkeleton } from "@/components/code/code-loading-skeletons";
import { SourceCodeHost } from "@/components/code/SourceCodeHost";
import { ImageLightbox } from "@/components/ui/image-lightbox.js";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import { MarkdownPreview } from "@/components/ui/markdown-preview.js";
import type { CodeOverflowMode } from "@/lib/diffs/worker-gate";
import { formatFileSize } from "@/lib/format-file-size";
import { readMediaErrorMessage } from "@/lib/net/http";
import { AgentEditCursor } from "./agent-file-edit";
import { useImageTabLightbox } from "./image-lightbox";
import OfficeDocumentFrame, {
  type OfficeDocumentFormat,
} from "./OfficeDocumentFrame";
import { SecondaryPanelSelectionActions } from "./selection-actions";

export interface FilePreviewFile {
  cacheKey?: string;
  name: string;
  contents: string;
}

export type TextFilePreviewKind = "csv" | "markdown";
export type FilePreviewToggleKind = "csv" | "html" | "markdown";
export type FilePreviewViewMode = "preview" | "source";

export interface IframeFilePreviewTarget {
  sandbox: "allow-scripts";
  title: string;
  url: string;
}

export type FilePreviewState =
  | { kind: "loading" }
  | { kind: "empty" }
  | { kind: "not-found" }
  | { kind: "error"; message?: string }
  | { kind: "image"; url: string }
  | { kind: "video"; url: string }
  | { kind: "audio"; url: string; sizeBytes: number | null }
  | ({ kind: "iframe" } & IframeFilePreviewTarget)
  | {
      kind: "html";
      file: FilePreviewFile;
      iframe: IframeFilePreviewTarget;
      lineRange: FilePreviewLineRange | null;
    }
  | {
      kind: "ready";
      file: FilePreviewFile;
      lineRange: FilePreviewLineRange | null;
      textPreviewKind: TextFilePreviewKind | null;
      document?: {
        format: OfficeDocumentFormat;
        bytes: Uint8Array;
        slideOrder: string[];
      };
    };

export interface CsvPreviewData {
  columnCount: number;
  rows: string[][];
  truncatedColumns: boolean;
  truncatedRows: boolean;
}

const CSV_MAX_COLUMNS = 100;
const CSV_MAX_DATA_ROWS = 500;
const CSV_ROW_ESTIMATE_PX = 29;
const CSV_OVERSCAN = 8;
const CSV_MIN_COL_CH = 6;
const CSV_MAX_COL_CH = 36;

const IFRAME_STYLE: CSSProperties = {
  width: "100%",
  height: "100%",
  border: 0,
};
const IFRAME_LOADING_DELAY_MS = 160;

const MARKDOWN_DOCUMENT_CLASS =
  "mx-auto max-w-[46rem] text-[15px] leading-[1.7] [&_h1]:mb-3 [&_h1]:text-[1.65rem] [&_h1]:leading-tight [&_h1]:tracking-tight [&_h2:not(:first-child)]:mt-8 [&_h2]:mb-2.5 [&_h2]:text-[1.2rem] [&_h2]:tracking-tight [&_h3:not(:first-child)]:mt-6 [&_h3]:text-base [&_li]:mb-1.5 [&_p]:mb-3";

function parseCsvLimited(
  contents: string,
  maxRows: number,
): { rows: string[][]; truncatedRows: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let wasQuoted = false;
  let justBrokeLine = false;

  for (let i = 0; i < contents.length; i += 1) {
    const ch = contents[i]!;
    justBrokeLine = false;

    if (inQuotes) {
      if (ch === '"') {
        if (contents[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      wasQuoted = true;
      continue;
    }

    if (ch === ",") {
      row.push(cell);
      cell = "";
      wasQuoted = false;
      continue;
    }

    if (ch === "\n" || ch === "\r") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      wasQuoted = false;
      justBrokeLine = true;
      if (ch === "\r" && contents[i + 1] === "\n") i += 1;
      if (rows.length >= maxRows) {
        return { rows, truncatedRows: i + 1 < contents.length };
      }
      continue;
    }

    cell += ch;
  }

  if (cell.length > 0 || row.length > 0 || wasQuoted || !justBrokeLine) {
    row.push(cell);
    rows.push(row);
  }

  return { rows, truncatedRows: false };
}

export function buildCsvPreviewData(contents: string): CsvPreviewData {
  const { rows, truncatedRows } = parseCsvLimited(
    contents,
    CSV_MAX_DATA_ROWS + 1,
  );
  let widest = 0;
  for (const row of rows) {
    if (row.length > widest) widest = row.length;
  }
  return {
    columnCount: Math.min(widest, CSV_MAX_COLUMNS),
    rows,
    truncatedColumns: widest > CSV_MAX_COLUMNS,
    truncatedRows,
  };
}

export function getCsvTruncationNote(
  preview: CsvPreviewData,
  dataRowCount: number,
): string | null {
  const parts: string[] = [];
  if (preview.truncatedRows)
    parts.push(`${dataRowCount.toLocaleString()} rows`);
  if (preview.truncatedColumns)
    parts.push(`${preview.columnCount.toLocaleString()} columns`);
  return parts.length > 0 ? `Showing the first ${parts.join(" and ")}.` : null;
}

export function FilePreviewMessage({
  message,
  role,
  children,
}: {
  message: string;
  role?: "alert";
  children?: ReactNode;
}) {
  return (
    <EmptyStatePanel role={role} className="mx-4 mt-4 rounded-lg">
      {message}
      {children ? <div>{children}</div> : null}
    </EmptyStatePanel>
  );
}

export function DownloadFallbackButton({
  path,
  onDownload,
}: {
  path: string;
  onDownload?: (path: string) => void;
}) {
  if (!onDownload) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="mt-3"
      onClick={() => onDownload(path)}
    >
      <Icon name="Download" aria-hidden />
      Save to Downloads
    </Button>
  );
}

/** Loads a media file again from a new URL: the browser's media cache keeps old bytes per URL. */
function MediaRetryButton({ onRetry }: { onRetry?: () => void }) {
  if (!onRetry) return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="mt-3 mr-2"
      onClick={onRetry}
    >
      <Icon name="RotateCcw" aria-hidden />
      Retry
    </Button>
  );
}

/** Reads the server's error message (such as a 413 file-size cap) when a media element fails to load. */
function useMediaLoadError(url: string, fallback: string) {
  const [failed, setFailed] = useState<{ url: string; message: string } | null>(
    null,
  );
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => () => controllerRef.current?.abort(), [url]);

  const onError = () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setFailed({ url, message: fallback });
    void readMediaErrorMessage(url, fallback, controller.signal).then(
      (message) => {
        if (controller.signal.aborted) return;
        setFailed({ url, message });
      },
    );
  };

  return {
    errorMessage: failed?.url === url ? failed.message : null,
    onError,
  };
}

export function FilePreviewCode({
  file,
  lineOverflowMode,
  lineRange,
  onSelectionAddToChat,
  path,
}: {
  file: FilePreviewFile;
  lineOverflowMode: CodeOverflowMode;
  lineRange: FilePreviewLineRange | null;
  onSelectionAddToChat?: (text: string) => void;
  path: string;
}) {
  const highlightedLines = useMemo(
    () =>
      lineRange
        ? { start: lineRange.startLineNumber, end: lineRange.endLineNumber }
        : null,
    [lineRange],
  );
  return (
    <SourceCodeHost
      content={file.contents}
      path={path}
      cacheKey={file.cacheKey ?? file.name}
      overflow={lineOverflowMode}
      highlightedLines={highlightedLines}
      scrollToHighlightedLines
      fallback={<SourceLoadingSkeleton />}
      onSelectionAddToChat={onSelectionAddToChat}
    />
  );
}

export function MarkdownFilePreview({
  file,
  markdownLinkRouting,
  onSelectionAddToChat,
}: {
  file: FilePreviewFile;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <SecondaryPanelSelectionActions onSelectionAddToChat={onSelectionAddToChat}>
      <div className="relative flex-auto bg-background px-6 pb-12 pt-5">
        <div ref={contentRef}>
          <MarkdownPreview
            allowHtml
            className={MARKDOWN_DOCUMENT_CLASS}
            content={file.contents}
            linkRouting={markdownLinkRouting}
          />
        </div>
        <AgentEditCursor contentRef={contentRef} contents={file.contents} />
      </div>
    </SecondaryPanelSelectionActions>
  );
}

export function CsvFilePreview({
  file,
  onSelectionAddToChat,
}: {
  file: FilePreviewFile;
  onSelectionAddToChat?: (text: string) => void;
}) {
  // The virtualizer is one mutable object, so the React Compiler must not
  // memoize what this reads from it.
  "use no memo";
  const preview = useMemo(
    () => buildCsvPreviewData(file.contents),
    [file.contents],
  );
  const headerRow = preview.rows[0] ?? [];
  const bodyRows = useMemo(() => preview.rows.slice(1), [preview.rows]);

  const colWidths = useMemo(() => {
    const header = preview.rows[0] ?? [];
    const sample = preview.rows.slice(1, 101);
    return Array.from({ length: preview.columnCount }, (_, col) => {
      let maxLen = Math.max(
        CSV_MIN_COL_CH,
        (header[col] || `Column ${col + 1}`).length,
      );
      for (const row of sample) {
        const len = (row[col] ?? "").length;
        if (len > maxLen) maxLen = len;
      }
      return Math.min(CSV_MAX_COL_CH, maxLen + 2);
    });
  }, [preview]);

  const totalChars = colWidths.reduce((sum, w) => sum + w, 0);
  const tableWidth = `max(100%, calc(3rem + ${totalChars}ch + ${preview.columnCount}rem))`;
  const truncationNote = getCsvTruncationNote(preview, bodyRows.length);

  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: bodyRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => CSV_ROW_ESTIMATE_PX,
    overscan: CSV_OVERSCAN,
  });

  const items = virtualizer.getVirtualItems();
  const totalHeight = virtualizer.getTotalSize();
  const padTop = items[0]?.start ?? 0;
  const lastItem = items[items.length - 1];
  const padBottom = lastItem ? totalHeight - lastItem.end : totalHeight;
  const colSpan = preview.columnCount + 1;

  return (
    <SecondaryPanelSelectionActions onSelectionAddToChat={onSelectionAddToChat}>
      <div className="flex min-h-0 flex-auto flex-col bg-surface-raised px-4 py-4">
        <div
          ref={scrollRef}
          className="persistent-scrollbar min-h-0 overflow-auto overscroll-contain rounded-md border border-border bg-background"
        >
          <table
            className="min-w-full table-fixed border-separate border-spacing-0 font-mono text-xs leading-5"
            aria-label={`${file.name} CSV preview`}
            style={{ width: tableWidth }}
          >
            <colgroup>
              <col className="w-12" />
              {colWidths.map((chars, col) => (
                <col key={col} style={{ width: `calc(${chars}ch + 1rem)` }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th
                  scope="col"
                  className="sticky left-0 top-0 z-30 w-12 min-w-12 border-b border-r border-border bg-surface-recessed-solid px-2 py-1 text-right font-medium text-muted-foreground"
                >
                  #
                </th>
                {colWidths.map((_, col) => {
                  const label = headerRow[col] ?? "";
                  return (
                    <th
                      key={col}
                      scope="col"
                      className="sticky top-0 z-20 border-b border-r border-border bg-surface-recessed-solid px-2 py-1 text-left font-medium text-foreground"
                      title={label}
                    >
                      <span className="block max-w-full truncate">
                        {label || `Column ${col + 1}`}
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {padTop > 0 ? (
                <tr aria-hidden style={{ height: padTop }}>
                  <td colSpan={colSpan} className="p-0" />
                </tr>
              ) : null}
              {items.map((vRow) => {
                const row = bodyRows[vRow.index] ?? [];
                return (
                  <tr
                    key={vRow.key}
                    data-index={vRow.index}
                    ref={virtualizer.measureElement}
                  >
                    <th
                      scope="row"
                      className="sticky left-0 z-10 w-12 min-w-12 border-b border-r border-border bg-surface-recessed-solid px-2 py-1 text-right font-medium text-muted-foreground"
                    >
                      {vRow.index + 2}
                    </th>
                    {colWidths.map((_, col) => {
                      const cell = row[col] ?? "";
                      return (
                        <td
                          key={col}
                          className="overflow-hidden border-b border-r border-border px-2 py-1 align-top text-foreground"
                          title={cell}
                        >
                          <span className="block max-w-full truncate">
                            {cell}
                          </span>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {padBottom > 0 ? (
                <tr aria-hidden style={{ height: padBottom }}>
                  <td colSpan={colSpan} className="p-0" />
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {truncationNote ? (
          <p className="mt-2 shrink-0 text-xs leading-5 text-muted-foreground">
            {truncationNote}
          </p>
        ) : null}
      </div>
    </SecondaryPanelSelectionActions>
  );
}

export function FilePreviewImage({
  url,
  alt,
  path,
  onDownload,
}: {
  url: string;
  alt: string;
  path: string;
  onDownload?: (path: string) => void;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const { errorMessage, onError } = useMediaLoadError(
    url,
    "Failed to load image.",
  );
  const sharedLightbox = useImageTabLightbox();

  useLayoutEffect(() => {
    if (sharedLightbox?.isOpen) {
      sharedLightbox.update({ alt, src: url });
    }
  }, [alt, sharedLightbox, url]);

  if (errorMessage !== null) {
    return (
      <FilePreviewMessage message={errorMessage} role="alert">
        <DownloadFallbackButton path={path} onDownload={onDownload} />
      </FilePreviewMessage>
    );
  }

  return (
    <div className="pt-4">
      <button
        type="button"
        className="block w-full cursor-zoom-in"
        aria-label={`Open ${alt} in full screen preview`}
        onClick={() => {
          if (sharedLightbox) {
            sharedLightbox.open({ alt, src: url });
          } else {
            setLocalOpen(true);
          }
        }}
      >
        <img
          data-streamer-mode-hide="Picture"
          src={url}
          alt={alt}
          className="mx-auto block h-auto max-w-full"
          onError={onError}
        />
      </button>
      {sharedLightbox === null ? (
        <ImageLightbox
          title={alt}
          imageSrc={localOpen ? url : null}
          imageAlt={alt}
          onClose={() => setLocalOpen(false)}
        />
      ) : null}
    </div>
  );
}

function formatDuration(seconds: number): string {
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = String(total % 60).padStart(2, "0");
  return hrs > 0
    ? `${hrs}:${String(mins).padStart(2, "0")}:${secs}`
    : `${mins}:${secs}`;
}

export function FilePreviewAudio({
  url,
  path,
  sizeBytes,
  onDownload,
  onRetry,
}: {
  url: string;
  path: string;
  sizeBytes: number | null;
  onDownload?: (path: string) => void;
  onRetry?: () => void;
}) {
  const [duration, setDuration] = useState<number | null>(null);
  const { errorMessage, onError } = useMediaLoadError(
    url,
    "Failed to load audio.",
  );

  if (errorMessage !== null) {
    return (
      <FilePreviewMessage message={errorMessage} role="alert">
        <MediaRetryButton onRetry={onRetry} />
        <DownloadFallbackButton path={path} onDownload={onDownload} />
      </FilePreviewMessage>
    );
  }

  const ext = path.split(".").at(-1)?.toUpperCase() ?? null;
  const meta: [string, string][] = [];
  if (duration !== null && Number.isFinite(duration)) {
    meta.push(["Length", formatDuration(duration)]);
  }
  if (ext) meta.push(["Format", ext]);
  if (sizeBytes !== null) meta.push(["Size", formatFileSize(sizeBytes)]);

  return (
    <div className="px-4 pt-5">
      <audio
        src={url}
        aria-label={path}
        className="block w-full"
        controls
        preload="metadata"
        onLoadedMetadata={(e) => setDuration(e.currentTarget.duration)}
        onError={onError}
      />
      <dl className="mt-5 grid grid-cols-[6rem_1fr] gap-y-2 text-sm">
        {meta.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const VIDEO_SPEEDS = [
  -2, -1.5, -1, -0.5, 0.25, 0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3,
];
/** One click each. The rest sit under More. */
const QUICK_VIDEO_SPEEDS = [1, 1.1, 1.25, 1.5, 2];

function formatVideoSpeed(speed: number): string {
  return speed < 0 ? `−${Math.abs(speed)}×` : `${speed}×`;
}

export function FilePreviewVideo({
  url,
  title,
  path,
  onDownload,
  onRetry,
}: {
  url: string;
  title: string;
  path: string;
  onDownload?: (path: string) => void;
  onRetry?: () => void;
}) {
  const { errorMessage, onError } = useMediaLoadError(
    url,
    "Failed to load video.",
  );
  const [speed, setSpeed] = useState(1);
  const [reverseSession, setReverseSession] = useState<{
    url: string;
    active: boolean;
  } | null>(null);
  const reversing =
    errorMessage === null &&
    reverseSession?.url === url &&
    reverseSession.active;
  const videoRef = useRef<HTMLVideoElement>(null);
  const reverseAnchorRef = useRef<{ time: number; wallMs: number } | null>(
    null,
  );
  const lastSelfTargetRef = useRef<number | null>(null);
  const enteringReverseRef = useRef(false);
  const settingRateRef = useRef(false);
  const pendingReverseUrlRef = useRef<string | null>(null);

  // What the controls show. Every event that changes it reads the video again.
  const [now, setNow] = useState({
    time: 0,
    duration: 0,
    paused: true,
    muted: false,
    waiting: false,
  });
  const readVideo = () => {
    const video = videoRef.current;
    if (!video) return;
    setNow({
      time: video.currentTime,
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      paused: video.paused,
      muted: video.muted,
      waiting: !video.paused && video.readyState < 3,
    });
  };

  // React can hold a new player back for a moment. A local video loads faster, and nobody hears its event. So send it again.
  useEffect(() => {
    const video = videoRef.current;
    if (video && video.readyState > 0)
      video.dispatchEvent(new Event("loadedmetadata"));
  }, []);

  // Full screen has the browser's own controls.
  const [isFullScreen, setIsFullScreen] = useState(false);
  useEffect(() => {
    const onChange = () => {
      const element = document.fullscreenElement;
      setIsFullScreen(element !== null && element === videoRef.current);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);
  const openFullScreen = () => {
    const video: (HTMLVideoElement & { webkitEnterFullscreen?(): void }) | null =
      videoRef.current;
    // An iPhone only has its own full screen player.
    if (video?.requestFullscreen) void video.requestFullscreen().catch(() => {});
    else video?.webkitEnterFullscreen?.();
  };

  const stopReverse = () => {
    reverseAnchorRef.current = null;
    lastSelfTargetRef.current = null;
    pendingReverseUrlRef.current = null;
    setReverseSession(null);
  };

  const applyNativeRate = (video: HTMLVideoElement, rate: number) => {
    if (video.playbackRate === rate) return;
    settingRateRef.current = true;
    video.playbackRate = rate;
  };

  const startReverse = (video: HTMLVideoElement) => {
    applyNativeRate(video, 1);
    if (!video.paused) {
      enteringReverseRef.current = true;
      video.pause();
    }
    if (video.readyState < 1) {
      pendingReverseUrlRef.current = url;
      reverseAnchorRef.current = null;
      return;
    }
    pendingReverseUrlRef.current = null;
    if (
      video.currentTime <= 0 &&
      Number.isFinite(video.duration) &&
      video.duration > 0
    ) {
      lastSelfTargetRef.current = video.duration;
      video.currentTime = video.duration;
    }
    reverseAnchorRef.current = {
      time: video.currentTime,
      wallMs: performance.now(),
    };
    setReverseSession({ url, active: true });
  };

  const seek = (time: number) => {
    const video = videoRef.current;
    if (!video) return;
    const end = Number.isFinite(video.duration) ? video.duration : Infinity;
    const target = Math.min(end, Math.max(0, time));
    lastSelfTargetRef.current = target;
    video.currentTime = target;
    if (reverseAnchorRef.current !== null) {
      reverseAnchorRef.current = { time: target, wallMs: performance.now() };
    }
  };

  const jump = (seconds: number) => {
    if (videoRef.current) seek(videoRef.current.currentTime + seconds);
  };

  const scrub = (event: PointerEvent<HTMLElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    seek(((event.clientX - left) / width) * now.duration);
  };

  // In reverse the video itself stays paused. Then this starts and stops it through onPlay.
  const togglePlay = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => {});
    else video.pause();
  };

  const selectSpeed = (nextSpeed: number) => {
    const video = videoRef.current;
    setSpeed(nextSpeed);
    if (!video) {
      if (nextSpeed >= 0) stopReverse();
      return;
    }
    if (nextSpeed < 0) {
      startReverse(video);
      return;
    }
    const wasReversing =
      reversing ||
      pendingReverseUrlRef.current === url ||
      reverseAnchorRef.current !== null;
    stopReverse();
    applyNativeRate(video, nextSpeed);
    if (wasReversing) {
      void video.play().catch(() => {});
    }
  };

  // Chromium rejects negative `playbackRate`, so reverse playback steps `currentTime` backwards on animation frames.
  useEffect(() => {
    if (!reversing || speed >= 0) {
      reverseAnchorRef.current = null;
      return;
    }
    const video = videoRef.current;
    if (!video || video.readyState < 1) return;
    const rate = Math.abs(speed);
    reverseAnchorRef.current = {
      time: video.currentTime,
      wallMs: performance.now(),
    };
    let frameId = 0;
    const tick = (now: number) => {
      if (!video.isConnected) {
        reverseAnchorRef.current = null;
        return;
      }
      const anchor = reverseAnchorRef.current;
      if (!anchor) return;
      const target = anchor.time - ((now - anchor.wallMs) / 1000) * rate;
      if (target <= 0) {
        lastSelfTargetRef.current = 0;
        video.currentTime = 0;
        reverseAnchorRef.current = null;
        setReverseSession(null);
        return;
      }
      if (!video.seeking && Math.abs(video.currentTime - target) >= 1 / 60) {
        lastSelfTargetRef.current = target;
        video.currentTime = target;
      }
      frameId = window.requestAnimationFrame(tick);
    };
    frameId = window.requestAnimationFrame(tick);
    return () => {
      window.cancelAnimationFrame(frameId);
      reverseAnchorRef.current = null;
    };
  }, [reversing, speed, url]);

  if (errorMessage !== null) {
    return (
      <FilePreviewMessage message={errorMessage} role="alert">
        <MediaRetryButton onRetry={onRetry} />
        <DownloadFallbackButton path={path} onDownload={onDownload} />
      </FilePreviewMessage>
    );
  }

  const isPlaying = reversing || !now.paused;
  const position = `${now.duration > 0 ? (now.time / now.duration) * 100 : 0}%`;
  const isQuickSpeed = QUICK_VIDEO_SPEEDS.includes(speed);
  const jumpButton = (seconds: number) => (
    <Button
      key={seconds}
      type="button"
      variant="ghost"
      className="h-10 px-0"
      onClick={() => jump(seconds)}
    >
      {seconds < 0 ? "−" : "+"}
      {Math.abs(seconds)}s
    </Button>
  );

  return (
    <div
      className="relative"
      // Before the browser's own arrow keys, which jump 1% of the video.
      onKeyDownCapture={(event) => {
        if (event.key === "ArrowLeft") jump(-10);
        else if (event.key === "ArrowRight") jump(10);
        // A focused button answers to the space bar itself, and so do the browser's controls in full screen.
        else if (
          event.key === " " &&
          event.target === videoRef.current &&
          !isFullScreen
        )
          togglePlay();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      <video
        ref={videoRef}
        src={url}
        aria-label={title}
        tabIndex={0}
        // Leaves room for the controls under a tall video.
        className="block max-h-[min(34rem,calc(100dvh-21rem))] w-full bg-black -outline-offset-2"
        controls={isFullScreen}
        playsInline
        preload="metadata"
        onClick={isFullScreen ? undefined : togglePlay}
        onDurationChange={readVideo}
        onTimeUpdate={readVideo}
        onVolumeChange={readVideo}
        onWaiting={readVideo}
        onPlaying={readVideo}
        onLoadedMetadata={(event) => {
          readVideo();
          const video = event.currentTarget;
          if (speed > 0 && video.playbackRate !== speed) {
            applyNativeRate(video, speed);
          }
          if (pendingReverseUrlRef.current === url && speed < 0) {
            startReverse(video);
          }
        }}
        onError={() => {
          stopReverse();
          onError();
        }}
        onPlay={(event) => {
          readVideo();
          if (speed >= 0) return;
          const video = event.currentTarget;
          if (reversing) {
            enteringReverseRef.current = true;
            video.pause();
            stopReverse();
          } else {
            startReverse(video);
          }
        }}
        onPause={() => {
          readVideo();
          if (enteringReverseRef.current) {
            enteringReverseRef.current = false;
            return;
          }
          if (reversing || reverseAnchorRef.current !== null) stopReverse();
        }}
        onSeeking={(event) => {
          readVideo();
          const current = event.currentTarget.currentTime;
          const selfTarget = lastSelfTargetRef.current;
          if (selfTarget !== null && Math.abs(current - selfTarget) < 0.05) {
            return;
          }
          lastSelfTargetRef.current = null;
          if (reverseAnchorRef.current !== null) {
            reverseAnchorRef.current = {
              time: current,
              wallMs: performance.now(),
            };
          }
        }}
        onRateChange={(event) => {
          if (settingRateRef.current) {
            settingRateRef.current = false;
            return;
          }
          const nextRate = event.currentTarget.playbackRate;
          if (reversing || reverseAnchorRef.current !== null || speed < 0) {
            stopReverse();
          }
          setSpeed(nextRate);
        }}
      />
      <div
        className="px-3 pb-3 pt-2 tabular-nums"
        // A click on a button leaves the keys on the video: space, arrows, and the Video review plugin's.
        onMouseDown={(event) => {
          event.preventDefault();
          videoRef.current?.focus({ preventScroll: true });
        }}
      >
        {/* The Video review plugin puts its notes on this line. */}
        <div data-video-timeline="" className="relative isolate">
          <div
            role="slider"
            tabIndex={0}
            aria-label="Time"
            aria-valuemin={0}
            aria-valuemax={Math.floor(now.duration)}
            aria-valuenow={Math.floor(now.time)}
            aria-valuetext={formatDuration(Math.floor(now.time))}
            className="flex h-5 cursor-pointer touch-none items-center"
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              scrub(event);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                scrub(event);
            }}
          >
            <span className="h-[3px] w-full overflow-hidden rounded-full bg-foreground/20">
              <span
                className="block h-full bg-foreground"
                style={{ width: position }}
              />
            </span>
            <span
              className="pointer-events-none absolute z-10 size-3.5 -translate-x-1/2 rounded-full bg-white shadow-[0_0_4px_rgb(0_0_0/.6)]"
              style={{ left: position }}
            />
          </div>
        </div>
        <div className="flex justify-between text-xs">
          <span>{formatDuration(Math.floor(now.time))}</span>
          <span className="text-muted-foreground">
            {formatDuration(Math.floor(now.duration))}
          </span>
        </div>
        <div className="mx-auto mt-2 flex max-w-xl flex-col gap-3">
          <div className="grid grid-cols-[repeat(3,1fr)_auto_repeat(3,1fr)] items-center gap-1">
            {[-10, -5, -1].map(jumpButton)}
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label={isPlaying ? "Pause" : "Play"}
              className={cn(
                "mx-1 size-12 rounded-full [&_[data-icon-root]]:size-5",
                // Only a long wait shows.
                now.waiting && "animate-pulse [animation-delay:500ms]",
              )}
              onClick={togglePlay}
            >
              <Icon
                name={isPlaying ? "Pause" : "Play"}
                className="fill-current"
                aria-hidden
              />
            </Button>
            {[1, 5, 10].map(jumpButton)}
          </div>
          <div
            role="group"
            aria-label="Playback speed"
            className="grid h-9 grid-cols-6 gap-0.5 rounded-lg bg-foreground/5 p-0.5"
          >
            {QUICK_VIDEO_SPEEDS.map((option) => (
              <Button
                key={option}
                type="button"
                variant="ghost"
                aria-pressed={speed === option}
                className={cn(
                  "h-full p-0",
                  speed === option
                    ? "bg-state-active"
                    : "text-muted-foreground",
                )}
                onClick={() => selectSpeed(option)}
              >
                {formatVideoSpeed(option)}
              </Button>
            ))}
            <Select
              value={String(speed)}
              onValueChange={(value) => selectSpeed(Number(value))}
            >
              <SelectTrigger
                aria-label="More speeds"
                className={cn(
                  "h-full justify-center gap-1 border-transparent p-0 font-medium shadow-none hover:bg-state-hover",
                  isQuickSpeed ? "text-muted-foreground" : "bg-state-active",
                )}
              >
                <span>{isQuickSpeed ? "More" : formatVideoSpeed(speed)}</span>
              </SelectTrigger>
              <SelectContent
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  videoRef.current?.focus({ preventScroll: true });
                }}
              >
                {VIDEO_SPEEDS.map((option) => (
                  <SelectItem key={option} value={String(option)}>
                    {formatVideoSpeed(option)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center justify-center gap-2">
            {/* The Video review plugin puts its buttons here. */}
            <div
              data-video-controls=""
              className="flex flex-1 gap-2 empty:hidden"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={now.muted ? "Turn sound on" : "Turn sound off"}
              onClick={() => {
                const video = videoRef.current;
                if (video) video.muted = !video.muted;
              }}
            >
              <Icon name={now.muted ? "VolumeOff" : "Volume"} aria-hidden />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Full screen"
              onClick={openFullScreen}
            >
              <Icon name="Maximize2" aria-hidden />
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function IframeFilePreview({
  sandbox,
  title,
  url,
}: IframeFilePreviewTarget) {
  const [status, setStatus] = useState<"loading" | "loaded" | "error">(
    "loading",
  );
  const [showSpinner, setShowSpinner] = useState(false);

  useEffect(() => {
    setStatus("loading");
  }, [url]);

  useEffect(() => {
    if (status !== "loading") {
      setShowSpinner(false);
      return;
    }
    setShowSpinner(false);
    const id = window.setTimeout(
      () => setShowSpinner(true),
      IFRAME_LOADING_DELAY_MS,
    );
    return () => window.clearTimeout(id);
  }, [status, url]);

  if (status === "error") {
    return (
      <div className="min-h-0 flex-1 overflow-hidden">
        <FilePreviewMessage
          message="Failed to load HTML preview."
          role="alert"
        />
      </div>
    );
  }

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {status === "loading" && showSpinner ? (
        <div className="absolute inset-x-0 top-0 z-10">
          <SourceLoadingSkeleton />
        </div>
      ) : null}
      <iframe
        title={title}
        src={url}
        sandbox={sandbox}
        style={IFRAME_STYLE}
        onLoad={() => setStatus("loaded")}
        onError={() => setStatus("error")}
      />
    </div>
  );
}

export function HtmlFilePreviewBody({
  state,
  viewMode,
  lineOverflowMode,
  onSelectionAddToChat,
}: {
  state: Extract<FilePreviewState, { kind: "html" }>;
  viewMode: FilePreviewViewMode;
  lineOverflowMode: CodeOverflowMode;
  onSelectionAddToChat?: (text: string) => void;
}) {
  const showRendered = viewMode === "preview";
  return (
    <>
      <div
        className={showRendered ? "contents" : "hidden"}
        aria-hidden={showRendered ? undefined : true}
      >
        <IframeFilePreview
          key={state.file.cacheKey}
          sandbox={state.iframe.sandbox}
          title={state.iframe.title}
          url={state.iframe.url}
        />
      </div>
      <div
        className={showRendered ? "hidden" : "contents"}
        aria-hidden={showRendered ? true : undefined}
      >
        <FilePreviewCode
          file={state.file}
          lineOverflowMode={lineOverflowMode}
          lineRange={state.lineRange}
          onSelectionAddToChat={onSelectionAddToChat}
          path={state.file.name}
        />
      </div>
    </>
  );
}

export function ReadyDocumentPreview({
  state,
  markdownLinkRouting,
  onSelectionAddToChat,
}: {
  state: Extract<FilePreviewState, { kind: "ready" }>;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
}) {
  const markdown = (
    <MarkdownFilePreview
      file={state.file}
      markdownLinkRouting={markdownLinkRouting}
      onSelectionAddToChat={onSelectionAddToChat}
    />
  );
  return state.document ? (
    <OfficeDocumentFrame {...state.document} fallback={markdown} />
  ) : (
    markdown
  );
}

export function appendMediaRefreshParam(url: string, count: number, key = "v"): string {
  if (count <= 0 || /^(?:blob|data):/iu.test(url)) return url;
  const hashIdx = url.indexOf("#");
  const base = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const hash = hashIdx >= 0 ? url.slice(hashIdx) : "";
  return `${base}${base.includes("?") ? "&" : "?"}${key}=${count}${hash}`;
}
