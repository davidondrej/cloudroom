import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import {
  definePluginApp,
  Markdown,
  useRoomNavigate,
  useRpc,
  type PluginMessageDirectiveProps,
  type StandardSchemaV1InferOutput,
} from "@cloudroom/plugin-sdk/app";
import type { inlineVisRpcContract } from "./server.js";

type PreviewData = StandardSchemaV1InferOutput<
  typeof inlineVisRpcContract.preparePreview.output
>;
type PreviewSource = PreviewData["source"];
type PreviewState =
  | { status: "loading" }
  | { status: "ready"; preview: PreviewData }
  | { status: "error"; message: string };
type ParsedHeight =
  | { ok: true; px: number; capped: boolean }
  | { ok: false; error: string };

const DEFAULT_HEIGHT_PX = 224;
const MIN_HEIGHT_PX = 120;
const MAX_HEIGHT_PX = 2_000;
const MIN_FRAME_HEIGHT_PX = 24;
const MAX_CACHED_HEIGHTS = 200;

const THEME_TOKENS = (
  "background foreground card muted muted-foreground subtle-foreground border " +
  "primary primary-foreground accent ring success success-foreground warning " +
  "warning-text destructive destructive-text attention surface-recessed " +
  "surface-raised surface-selected surface-destructive surface-attention radius font-mono"
).split(" ");

const CHART_COLORS = {
  dark: [
    "#bfff00",
    "oklch(0.72 0.13 250)",
    "oklch(0.72 0.16 300)",
    "oklch(0.8 0.14 80)",
    "oklch(0.77 0.11 190)",
    "oklch(0.72 0.16 15)",
  ],
  light: [
    "#4d7c0f",
    "oklch(0.53 0.15 250)",
    "oklch(0.52 0.18 300)",
    "oklch(0.6 0.14 70)",
    "oklch(0.55 0.1 190)",
    "oklch(0.55 0.18 15)",
  ],
} as const;

const FRAME_BASE_CSS =
  "html{background:transparent;color:var(--foreground);font-family:var(--font-sans);font-size:var(--font-size);line-height:var(--line-height);-webkit-font-smoothing:antialiased;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}";

const FRAME_SCRIPT = `(() => {
  const theme = document.getElementById("inline-vis-theme");
  let height = 0;
  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source === parent && data?.type === "inline-vis:theme" && typeof data.css === "string" && theme) theme.textContent = data.css;
  });
  addEventListener("click", (event) => {
    const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!link || event.defaultPrevented) return;
    const href = link.getAttribute("href");
    if (href === null) return;
    if (href.startsWith("#")) {
      event.preventDefault();
      document.getElementById(href.slice(1))?.scrollIntoView();
      return;
    }
    let url;
    try { url = new URL(href, document.baseURI); } catch { return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    event.preventDefault();
    parent.postMessage({ type: "inline-vis:open", url: url.href }, "*");
  });
  const report = () => {
    const root = document.documentElement;
    const next = Math.ceil(root.scrollHeight > root.clientHeight ? root.scrollHeight : root.getBoundingClientRect().height);
    if (next <= 0 || next === height) return;
    height = next;
    parent.postMessage({ type: "inline-vis:size", height }, "*");
  };
  new ResizeObserver(report).observe(document.documentElement);
  addEventListener("load", report);
})();`;

const measuredHeights = new Map<string, number>();

function rememberHeight(key: string, height: number): void {
  measuredHeights.delete(key);
  measuredHeights.set(key, height);
  if (measuredHeights.size > MAX_CACHED_HEIGHTS) {
    const oldest = measuredHeights.keys().next().value;
    if (oldest !== undefined) measuredHeights.delete(oldest);
  }
}

function buildPreviewUrl(
  threadId: string,
  file: string,
  source: PreviewSource,
): string {
  const route =
    source === "workspace" ? "worktree/files" : "thread-storage/files";
  const encodedFile = file.split("/").map(encodeURIComponent).join("/");
  return `/api/v1/threads/${encodeURIComponent(threadId)}/${route}/${encodedFile}`;
}

function parseDirectiveHeight(raw: string | undefined): ParsedHeight {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { ok: true, px: DEFAULT_HEIGHT_PX, capped: false };
  if (/^\d+$/.test(trimmed)) {
    const px = Number(trimmed);
    if (
      Number.isSafeInteger(px) &&
      px >= MIN_HEIGHT_PX &&
      px <= MAX_HEIGHT_PX
    ) {
      return { ok: true, px, capped: true };
    }
  }
  return {
    ok: false,
    error: `inline-vis height must be a whole number from ${MIN_HEIGHT_PX} to ${MAX_HEIGHT_PX} pixels.`,
  };
}

function frameHeight(contentHeight: number, maxHeight: number | null): number {
  return Math.min(
    maxHeight ?? MAX_HEIGHT_PX,
    Math.max(MIN_FRAME_HEIGHT_PX, Math.ceil(contentHeight)),
  );
}

function isHttpUrl(raw: string): boolean {
  try {
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function sanitizeCssValue(raw: string): string {
  return raw.trim().replace(/[;{}<>]/g, "");
}

function frameThemeCss(element: Element): string {
  const style = getComputedStyle(element);
  const scheme = style.getPropertyValue("color-scheme").includes("dark")
    ? "dark"
    : "light";
  const value = (name: string) =>
    sanitizeCssValue(style.getPropertyValue(name));
  const sans = value("--font-sans").replace(/,?\s*sans-serif$/, "");
  const variables = [
    ...THEME_TOKENS.map((name) => `--${name}:${value(`--${name}`)}`),
    ...CHART_COLORS[scheme].map(
      (color, index) => `--chart-${index + 1}:${color}`,
    ),
    `--font-sans:${sans ? `${sans}, ` : ""}-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`,
    `--font-size:${sanitizeCssValue(style.fontSize)}`,
    `--line-height:${sanitizeCssValue(style.lineHeight)}`,
  ];
  return `:root{color-scheme:${scheme};${variables.join(";")}}${FRAME_BASE_CSS}`;
}

function buildFrameDocument(
  html: string,
  baseUrl: string,
  themeCss: string,
): string {
  const base = baseUrl.replaceAll('"', "%22");
  return `<!doctype html><base href="${base}"><style id="inline-vis-theme">${themeCss}</style><script>${FRAME_SCRIPT}</script>${html}`;
}

function usePreview(
  threadId: string,
  file: string,
  sourceAttr: string | undefined,
  enabled: boolean,
): PreviewState {
  const rpc = useRpc<typeof inlineVisRpcContract>();
  const requestKey = `${threadId}\0${sourceAttr === undefined ? "" : `=${sourceAttr}`}\0${file}`;
  const [settled, setSettled] = useState<
    ({ key: string } & Exclude<PreviewState, { status: "loading" }>) | null
  >(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    void (async () => {
      try {
        const preview = await rpc.call("preparePreview", {
          threadId,
          file,
          ...(sourceAttr === undefined ? {} : { source: sourceAttr }),
        });
        if (!cancelled) {
          setSettled({ key: requestKey, status: "ready", preview });
        }
      } catch (error: unknown) {
        if (!cancelled) {
          setSettled({
            key: requestKey,
            status: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [enabled, file, requestKey, rpc, sourceAttr, threadId]);

  return settled?.key === requestKey ? settled : { status: "loading" };
}

function DirectiveNotice({
  tone = "muted",
  title,
  children,
}: {
  tone?: "muted" | "error";
  title: string;
  children: ReactNode;
}) {
  const toneClasses =
    tone === "error"
      ? "border-destructive/40 bg-destructive/10 text-destructive"
      : "border-border bg-muted text-muted-foreground";
  return (
    <div
      role="alert"
      title={title}
      className={`my-2 rounded-md border px-3 py-2 text-sm ${toneClasses}`}
    >
      {children}
    </div>
  );
}

function OpenInSidebarButton({
  file,
  onOpen,
  className = "",
}: {
  file: string;
  onOpen: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`Open ${file} in sidebar`}
      title="Open in sidebar"
      className={`inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring ${className}`}
      onClick={onOpen}
    >
      <Icon name="ExternalLink" aria-hidden className="size-3" />
    </button>
  );
}

function PreviewCard({
  file,
  action,
  children,
}: {
  file: string;
  action: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="shrink-0 font-semibold">inline-vis</span>
          <span className="truncate opacity-70">{file}</span>
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

function HtmlFrame({
  url,
  file,
  content,
  heightKey,
  initialHeight,
  maxHeight,
  onOpenInSidebar,
}: {
  url: string;
  file: string;
  content: string;
  heightKey: string;
  initialHeight: number;
  maxHeight: number | null;
  onOpenInSidebar: (() => void) | null;
}) {
  const navigate = useRoomNavigate();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [srcDoc, setSrcDoc] = useState<string | null>(null);
  const [contentHeight, setContentHeight] = useState<number | null>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setSrcDoc(
      buildFrameDocument(
        content,
        new URL(url, window.location.href).href,
        frameThemeCss(box),
      ),
    );
  }, [content, url]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      const data: unknown = event.data;
      if (typeof data !== "object" || data === null) return;
      const msg = data as Record<string, unknown>;

      if (
        msg.type === "inline-vis:size" &&
        typeof msg.height === "number" &&
        Number.isFinite(msg.height) &&
        msg.height > 0
      ) {
        rememberHeight(heightKey, msg.height);
        setContentHeight(msg.height);
      } else if (
        msg.type === "inline-vis:open" &&
        typeof msg.url === "string" &&
        isHttpUrl(msg.url) &&
        document.activeElement === frame &&
        navigator.userActivation?.isActive !== false
      ) {
        navigate.openUrl(msg.url);
      }
    };

    const themeObserver = new MutationObserver(() => {
      const box = boxRef.current;
      if (!box) return;
      frameRef.current?.contentWindow?.postMessage(
        { type: "inline-vis:theme", css: frameThemeCss(box) },
        "*",
      );
    });

    window.addEventListener("message", onMessage);
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => {
      window.removeEventListener("message", onMessage);
      themeObserver.disconnect();
    };
  }, [heightKey, navigate]);

  return (
    <div
      ref={boxRef}
      className="group relative my-4"
      style={{
        height: frameHeight(contentHeight ?? initialHeight, maxHeight),
      }}
    >
      {srcDoc !== null && (
        <iframe
          ref={frameRef}
          title={`inline-vis: ${file}`}
          srcDoc={srcDoc}
          sandbox="allow-scripts"
          className="block size-full border-0 bg-transparent"
        />
      )}
      {onOpenInSidebar && (
        <OpenInSidebarButton
          file={file}
          onOpen={onOpenInSidebar}
          className="absolute top-1 right-1 bg-background opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
        />
      )}
    </div>
  );
}

function InlineVisDirective({
  attributes,
  source,
  message,
  openWorkspaceFile,
}: PluginMessageDirectiveProps) {
  const file = attributes.file?.trim() ?? "";
  const sourceAttr = attributes.source;
  const height = parseDirectiveHeight(attributes.height);
  const previewState = usePreview(
    message.threadId,
    file,
    sourceAttr,
    height.ok && file.length > 0,
  );

  if (!height.ok) {
    return <DirectiveNotice title={source}>{height.error}</DirectiveNotice>;
  }
  if (!file) {
    return (
      <DirectiveNotice title={source}>
        inline-vis requires a file attribute, e.g.{" "}
        <code>::inline-vis{'{file="demo.html"}'}</code>
      </DirectiveNotice>
    );
  }

  const maxHeight = height.capped ? height.px : null;
  const normalizedSource = sourceAttr?.trim() || "workspace";
  const heightKey = `${message.threadId}:${normalizedSource}:${file}`;
  const initialHeight = measuredHeights.get(heightKey) ?? height.px;

  if (previewState.status === "loading") {
    const htmlPending = /\.html?$/i.test(file);
    const loader = (
      <div
        role="status"
        aria-busy="true"
        aria-label={`Loading visualization ${file}`}
        style={{
          height: htmlPending
            ? frameHeight(initialHeight, maxHeight)
            : height.px,
        }}
        className={htmlPending ? "my-4 w-full" : "w-full p-3"}
      >
        <Skeleton className="size-full" />
      </div>
    );
    return htmlPending ? (
      loader
    ) : (
      <PreviewCard
        file={file}
        action={
          openWorkspaceFile && normalizedSource !== "thread-storage" ? (
            <span aria-hidden className="size-5 shrink-0" />
          ) : null
        }
      >
        {loader}
      </PreviewCard>
    );
  }

  if (previewState.status === "error") {
    return (
      <DirectiveNotice tone="error" title={source}>
        Failed to load {file}: {previewState.message}
      </DirectiveNotice>
    );
  }

  const { preview } = previewState;
  const openInSidebar =
    preview.source === "workspace" && openWorkspaceFile
      ? () => {
          openWorkspaceFile(preview.file);
        }
      : null;

  if (preview.kind === "html") {
    return (
      <HtmlFrame
        key={heightKey}
        url={buildPreviewUrl(message.threadId, preview.file, preview.source)}
        file={preview.file}
        content={preview.content}
        heightKey={heightKey}
        initialHeight={initialHeight}
        maxHeight={maxHeight}
        onOpenInSidebar={openInSidebar}
      />
    );
  }

  return (
    <PreviewCard
      file={preview.file}
      action={
        openInSidebar && (
          <OpenInSidebarButton file={preview.file} onOpen={openInSidebar} />
        )
      }
    >
      <div style={{ height: height.px }} className="overflow-auto p-3">
        <Markdown
          content={preview.content}
          experimental_document={preview.document}
        />
      </div>
    </PreviewCard>
  );
}

export default definePluginApp((app) => {
  app.slots.messageDirective({
    id: "inline-vis",
    component: InlineVisDirective,
  });
});
