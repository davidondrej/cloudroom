import { useMemo, useState, type ReactNode } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { formatHomePathForDisplay } from "@cloudroom/shared-ui/lib/utils";
import { ResourceInfiniteScrollSentinel } from "@cloudroom/shared-ui/resource-pagination";
import {
  ResourceDefinitionSection,
  ResourceDetailCollection,
  ResourceDetailIncludesSection,
  ResourceDetailPage,
  ResourceDetailPanel,
  ResourceDetailStack,
} from "@cloudroom/shared-ui/resource-list";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { FilePreview } from "@/components/right-panel/tabs/file-preview";
import { ProvenancePill } from "@/components/tools/ProvenancePill";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing";
import { useClipboardCopy } from "@/lib/composer/clipboard";

interface SkillDetailViewProps {
  leading?: ReactNode;
  title: string;
  path: string;
  pathHref?: string;
  titleBadge?: {
    label: string;
    tooltip: ReactNode;
    accessibleLabel?: string;
  };
  headerActions?: ReactNode;
  overflowMenu?: ReactNode;
  files: readonly string[];
  selectedPath: string;
  onSelectFile: (path: string) => void;
  contentState:
    | { kind: "loading" }
    | { kind: "error"; message: string; onRetry: () => void }
    | { kind: "ready"; content: string };
  /** Shown above the files when several agents have their own copy. */
  copies?: ReactNode;
  footer?: ReactNode;
  markdownLinkRouting?: MarkdownLinkRouting;
}

const CHUNK_LINE_TARGET = 120;
const PATH_TRIGGER_CLASS =
  "group -ml-1.5 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

const CODE_FENCE_LINE_RE = /^\s*(```|~~~)/u;

export function splitMarkdownIntoChunks(content: string): string[] {
  const lines = content.split("\n");
  const chunks: string[] = [];
  let start = 0;
  let insideFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (CODE_FENCE_LINE_RE.test(line)) {
      insideFence = !insideFence;
    }
    if (
      !insideFence &&
      i - start + 1 >= CHUNK_LINE_TARGET &&
      line.trim() === ""
    ) {
      chunks.push(lines.slice(start, i + 1).join("\n"));
      start = i + 1;
    }
  }
  if (start < lines.length) chunks.push(lines.slice(start).join("\n"));
  return chunks;
}

function SkillPathTrigger({ path, href }: { path: string; href?: string }) {
  const { copied, copy } = useClipboardCopy({
    text: path,
    errorMessage: "Failed to copy path.",
  });
  const displayPath = formatHomePathForDisplay(path);
  const trigger = href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={`Open ${path} in a new tab`}
      className={PATH_TRIGGER_CLASS}
    >
      <span className="truncate font-mono">{displayPath}</span>
      <Icon name="ExternalLink" className="size-3 shrink-0" aria-hidden />
    </a>
  ) : (
    <button
      type="button"
      aria-label={`Copy skill path: ${path}`}
      onClick={() => void copy()}
      className={PATH_TRIGGER_CLASS}
    >
      <span className="truncate font-mono">{displayPath}</span>
      <Icon
        name={copied ? "Check" : "Copy"}
        className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        aria-hidden
      />
    </button>
  );

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>{trigger}</TooltipTrigger>
        <TooltipContent>
          {href ? "Open on skills.sh" : copied ? "Copied" : "Copy path"}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function SkillContentViewport({
  path,
  content,
  markdown,
  markdownLinkRouting,
}: {
  path: string;
  content: string;
  markdown: boolean;
  markdownLinkRouting?: MarkdownLinkRouting;
}) {
  const chunks = useMemo(
    () => (markdown ? splitMarkdownIntoChunks(content) : [content]),
    [content, markdown],
  );
  const [visibleCount, setVisibleCount] = useState(1);
  const fileName = path.split(/[\\/]/).at(-1) || path;

  return (
    <ResourceDetailPanel surface="recessed" className="shadow-none">
      <div
        data-skill-content-viewport
        data-infinite-scroll-root
        className="max-h-[60dvh] overflow-y-auto overscroll-contain"
      >
        {chunks.slice(0, visibleCount).map((chunk, index) => (
          <FilePreview
            key={index}
            path={path}
            headerMode="none"
            markdownLinkRouting={markdownLinkRouting}
            state={{
              kind: "ready",
              file: { name: fileName, contents: chunk },
              lineRange: null,
              textPreviewKind: markdown ? "markdown" : null,
            }}
          />
        ))}
        <ResourceInfiniteScrollSentinel
          hasMore={visibleCount < chunks.length}
          onLoadMore={() =>
            setVisibleCount((current) => Math.min(current + 1, chunks.length))
          }
        />
      </div>
    </ResourceDetailPanel>
  );
}

export function SkillDetailView({
  leading,
  title,
  path,
  pathHref,
  titleBadge,
  headerActions,
  overflowMenu,
  files,
  selectedPath,
  onSelectFile,
  contentState,
  copies,
  footer,
  markdownLinkRouting,
}: SkillDetailViewProps) {
  const directoryPath = path.replace(/[\\/]SKILL\.md$/i, "");
  const selectedDisplayPath = formatHomePathForDisplay(selectedPath);

  return (
    <ResourceDetailPage
      leading={leading}
      title={title}
      titleMeta={titleBadge ? <ProvenancePill {...titleBadge} /> : undefined}
      metadata={<SkillPathTrigger path={directoryPath} href={pathHref} />}
      overflowMenu={overflowMenu}
      actions={headerActions}
    >
      <ResourceDetailStack>
        {copies}
        {files.length > 1 ? (
          <ResourceDetailIncludesSection label="Files">
            <ResourceDetailCollection className="max-h-48 overflow-auto">
              {files.map((filePath) => (
                <button
                  key={filePath}
                  type="button"
                  aria-pressed={filePath === selectedPath}
                  onClick={() => onSelectFile(filePath)}
                  className="flex w-full min-w-0 items-center px-3 py-2 text-left font-mono text-xs text-muted-foreground hover:bg-state-hover hover:text-foreground aria-pressed:bg-surface-recessed/45 aria-pressed:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="min-w-0 truncate">
                    {formatHomePathForDisplay(filePath)}
                  </span>
                </button>
              ))}
            </ResourceDetailCollection>
          </ResourceDetailIncludesSection>
        ) : null}

        <ResourceDefinitionSection label={selectedDisplayPath}>
          {contentState.kind === "ready" ? (
            <SkillContentViewport
              key={`${selectedPath.length}:${selectedPath}:${contentState.content}`}
              path={selectedPath}
              content={contentState.content}
              markdown={selectedPath.toLowerCase().endsWith(".md")}
              markdownLinkRouting={markdownLinkRouting}
            />
          ) : (
            <ResourceDetailPanel
              surface="recessed"
              className={
                contentState.kind === "loading"
                  ? "px-3 py-10 text-center text-sm text-muted-foreground"
                  : "px-3 py-10 text-center text-sm"
              }
            >
              {contentState.kind === "loading" ? (
                <>Loading {selectedDisplayPath}…</>
              ) : (
                <>
                  <div
                    role="alert"
                    className="flex items-start justify-center gap-2 text-foreground"
                  >
                    <Icon
                      name="CircleX"
                      className="mt-0.5 size-4 shrink-0 text-destructive"
                      aria-hidden
                    />
                    <p>{contentState.message}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    onClick={contentState.onRetry}
                  >
                    Retry
                  </Button>
                </>
              )}
            </ResourceDetailPanel>
          )}
        </ResourceDefinitionSection>
      </ResourceDetailStack>
      {footer}
    </ResourceDetailPage>
  );
}
