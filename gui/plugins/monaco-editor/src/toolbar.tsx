import { useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { copyToClipboard } from "./monaco.js";

export type SaveIndicator = "clean" | "dirty" | "saving" | "error";

const DATA_EXTS = new Set(["json", "jsonc", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "csv", "tsv"]);
const DOC_EXTS = new Set(["md", "mdx", "markdown", "txt", "text", "rst", "adoc", "log"]);

function fileCategory(filePath: string): "code" | "data" | "doc" {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (DATA_EXTS.has(ext)) return "data";
  if (DOC_EXTS.has(ext)) return "doc";
  return "code";
}

function IconBtn({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      {...(pressed === undefined ? {} : { "aria-pressed": pressed })}
      className={cn(
        "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-state-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50",
        pressed ? "bg-state-hover text-foreground" : "text-muted-foreground",
      )}
    >
      {children}
    </button>
  );
}

export interface EditorToolbarProps {
  path: string;
  indicator: SaveIndicator;
  refreshing: boolean;
  wrapped: boolean;
  filesOpen: boolean;
  onRefresh: () => void;
  onToggleWrap: () => void;
  onToggleFiles: () => void;
}

export function EditorToolbar({
  path,
  indicator,
  refreshing,
  wrapped,
  filesOpen,
  onRefresh,
  onToggleWrap,
  onToggleFiles,
}: EditorToolbarProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  const copyPath = useCallback(() => {
    void copyToClipboard(path, "File path copied").then(() => {
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1500);
    });
  }, [path]);

  const cat = fileCategory(path);
  const dotLabel =
    indicator === "saving"
      ? "Saving…"
      : indicator === "error"
        ? "Could not save — unsaved changes"
        : "Unsaved changes";

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 bg-surface-raised px-4">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <svg viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden>
          {cat === "code" ? (
            <path d="M8 6L2 12l6 6M16 6l6 6-6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          ) : cat === "data" ? (
            <path d="M8 3H7a2 2 0 00-2 2v4a2 2 0 01-2 2 2 2 0 012 2v4a2 2 0 002 2h1M16 3h1a2 2 0 012 2v4a2 2 0 002 2 2 2 0 00-2 2v4a2 2 0 01-2 2h-1" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6zM14 2v6h6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          )}
        </svg>
        <button
          type="button"
          onClick={copyPath}
          title={copied ? "Copied" : "Copy file path"}
          aria-label="Copy file path"
          style={{ direction: "rtl", textAlign: "left" }}
          className="min-w-0 cursor-pointer truncate rounded-sm text-left font-mono text-sm leading-5 font-medium text-file-accent underline-offset-2 hover:underline focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <bdi>{path}</bdi>
        </button>
        <IconBtn label={refreshing ? "Reloading file" : "Reload from disk"} onClick={onRefresh} disabled={refreshing}>
          <svg viewBox="0 0 24 24" fill="none" className={cn("size-3.5", refreshing && "animate-spin")} aria-hidden>
            <path d="M3 2v6h6M3.51 15a9 9 0 102.13-9.36L3 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </IconBtn>
      </div>

      {indicator === "clean" ? (
        <span className="size-4 shrink-0" aria-hidden />
      ) : (
        <span className="flex size-4 shrink-0 items-center justify-center" title={dotLabel} role="status" aria-label={dotLabel}>
          <span
            className={cn(
              "size-2 rounded-full transition-colors",
              indicator === "saving" && "animate-pulse bg-foreground",
              indicator === "dirty" && "bg-foreground",
              indicator === "error" && "bg-destructive",
            )}
          />
        </span>
      )}

      <IconBtn label={wrapped ? "Disable line wrap" : "Wrap lines"} onClick={onToggleWrap} pressed={wrapped}>
        <svg viewBox="0 0 24 24" fill="none" className="size-3.5" aria-hidden>
          <path d="M3 3h18M3 15h6M3 21h6M3 9h13.5a4.5 4.5 0 010 9H12m0 0c0-.84 2.39-2.41 3-3m-3 3c0 .84 2.39 2.41 3 3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </IconBtn>
      <IconBtn label={filesOpen ? "Hide files" : "Show in files"} onClick={onToggleFiles} pressed={filesOpen}>
        <svg viewBox="0 0 24 24" fill="none" className="size-3.5" aria-hidden>
          <path d="M4 3v14a2 2 0 002 2h3M4 10h5M14 5h6M14 12h6M14 19h6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </IconBtn>
    </div>
  );
}

export function StatusBanner({
  tone,
  message,
  actions,
}: {
  tone: "error" | "warning";
  message: string;
  actions?: readonly { label: string; onClick: () => void }[];
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex shrink-0 items-center gap-2 px-4 py-1.5 text-xs",
        tone === "error" ? "bg-destructive/10 text-destructive" : "bg-surface-recessed text-foreground",
      )}
    >
      <span>{message}</span>
      {actions?.map((a) => (
        <button
          key={a.label}
          type="button"
          onClick={a.onClick}
          className="cursor-pointer rounded-sm font-medium underline underline-offset-2 hover:opacity-80 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}
