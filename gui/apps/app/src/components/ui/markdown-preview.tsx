import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  lazy,
  memo,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type Dispatch,
  type JSX,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
  type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
  type ExtraProps,
  type Options as ReactMarkdownOptions,
  type UrlTransform,
} from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import type { PromptTextMention } from "@cloudroom/domain";
import { Checkbox } from "@cloudroom/shared-ui/checkbox";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@cloudroom/shared-ui/context-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { usePortalScopeProps } from "@cloudroom/shared-ui/lib/portal-scope";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { usePersistentOverlayFocus } from "@cloudroom/shared-ui/responsive-overlay";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import {
  RawThreadMentionBatchProvider,
  useRawThreadMentionResources,
} from "@/components/thread/ThreadTitleMentions.js";
import { PromptMentionPill } from "@/components/thread/timeline/ConversationMessageMentions.js";
import {
  DraftEditor,
  useDraftMessage,
} from "@/components/thread/timeline/DraftEditor";
import { useCloudImageRetry } from "@/cloud/cloud-image-retry";
import {
  ChoiceList,
  parseChoices,
  useChoiceMessage,
} from "@/components/thread/timeline/MessageChoices";
import type { TimelineTitleLinkResolver } from "@/components/thread/timeline/TimelineTitleView.js";
import { useThreadPublish } from "@/hooks/queries/cloudroom-queries";
import { useThreadFileExists } from "@/hooks/queries/host-path-queries";
import { useBrowserDimmingOverlay } from "@/hooks/useBrowserDimmingModal";
import { usePreferredTheme, type Theme } from "@/hooks/useTheme";
import { useClipboardCopy } from "@/lib/composer/clipboard";
import { rewriteLocalhostLinkHref } from "@cloudroom/client-core";
import { useRewriteLocalhostLinksPreference } from "@/lib/links/link-target";
import { hostedPages, localPages } from "@/lib/links/addresses";
import { resolveRouteHref } from "@/lib/links/routes";
import { RouteAnchor } from "./app-route-anchor.js";
import { CopyButton } from "./copy-button.js";
import { GifTimeline } from "./gif-timeline.js";
import { ImageLightbox, getWrappedImageIndex } from "./image-lightbox.js";
import { InlineImageGalleryContext } from "./inline-image-gallery-context.js";
import {
  getMarkdownCodeLanguage,
  isMarkdownCodeBlock,
} from "./markdown-code-block.js";
import {
  ASYNC_HIGHLIGHT_MIN_CODE_LENGTH,
  cacheMarkdownCodeHighlight,
  getCachedMarkdownCodeHighlight,
  highlightMarkdownCode,
} from "./markdown-code-highlight.js";
import "./markdown-code-highlight.css";
import remarkDirective from "./markdown-directive.js";
import remarkGfm from "./markdown-gfm.js";
import {
  createMarkdownPieceCache,
  resolveMarkdownPieces,
  seedMarkdownPieceCache,
  type MarkdownPieceCache,
  type MarkdownPieceEntry,
  type MarkdownPieceRenderConfig,
} from "./markdown-incremental-pieces.js";
import {
  markdownMayContainMath,
  useRehypeKatex,
  type RehypeKatex,
} from "./markdown-katex-loader.js";
import { remarkLineBreaks } from "./markdown-line-breaks.js";
import {
  MarkdownLocalFileContextMenuContext,
  PublishPagesContext,
  type MarkdownLinkRouting,
  type MarkdownLocalFileContextMenuItem,
  type MarkdownLocalFileLinkRouting,
  type MarkdownLocalImageRouting,
} from "./markdown-link-routing.js";
import { normalizeLocalFileMarkdownLinks } from "./markdown-local-file-link-normalize.js";
import {
  buildLocalFileAnchorHref,
  linkedPage,
  parseLocalFileHref,
  resolveRelativeLocalFileHref,
  type MarkdownAbsoluteLocalFileLinkRouting,
  type MarkdownPreviewLocalFileLink,
  type MarkdownRelativeLocalFileLinkRouting,
} from "./markdown-local-file-link.js";
import { normalizeMathFences } from "./markdown-math-fences.js";
import remarkMath from "./markdown-math.js";
import { MarkdownMermaidDiagram } from "./markdown-mermaid-diagram.js";
import {
  EMPTY_MOUNTED_MESSAGE_DIRECTIVES,
  MESSAGE_DIRECTIVE_MOUNT_LIMIT,
  MessageDirectiveMountsContext,
  MessageDirectiveView,
  remarkMessageDirectives,
  type MarkdownMessageDirectives,
  type MessageDirectiveElementProps,
  type MessageDirectiveRegistry,
  type MountedMessageDirective,
} from "./markdown-message-directives.js";
import {
  PluginCodeFence,
  type MarkdownPluginFences,
} from "./markdown-plugin-fence.js";
import { normalizePromptBlockquoteBoundaries } from "./markdown-prompt-blockquote-boundaries.js";
import {
  getImageDimensions,
  rememberImageDimensions,
} from "@/lib/composer/image-previews";
import {
  PromptMentionView,
  remarkPromptMentions,
  indexPromptMentions,
  markdownNormalizationOffsets,
  type PromptMentionIndex,
  type MarkdownPromptMentions,
  type PromptMentionElementProps,
} from "./markdown-prompt-mentions.js";
import {
  ThreadMentionView,
  remarkThreadMentions,
  splitRawThreadIdsInText,
  type ThreadMentionElementProps,
} from "./markdown-thread-mentions.js";

type MarkdownImagePolicy = "alt-text" | "render";
type RehypePlugins = NonNullable<ReactMarkdownOptions["rehypePlugins"]>;
type RemarkPlugins = NonNullable<ReactMarkdownOptions["remarkPlugins"]>;
type TagProps<T extends keyof JSX.IntrinsicElements> =
  ComponentPropsWithoutRef<T> & ExtraProps;

export interface MarkdownThreadMentions {
  mentions: readonly PromptTextMention[];
  preserveSoftBreaks: boolean;
  resolveLinkHref?: TimelineTitleLinkResolver;
}

interface MarkdownPreviewProps {
  allowHtml?: boolean;
  className?: string;
  content: string;
  sourcePrefix?: string;
  imagePolicy?: MarkdownImagePolicy;
  incrementalBlocks?: boolean;
  linkRouting?: MarkdownLinkRouting;
  threadMentions?: MarkdownThreadMentions;
  promptMentions?: MarkdownPromptMentions;
  messageDirectives?: MarkdownMessageDirectives;
  pluginFences?: MarkdownPluginFences;
  urlTransform?: UrlTransform;
}

interface ExpandedImage {
  imageSources: readonly string[];
  index: number;
  url: string;
}

interface LocalFileTarget {
  href: string;
  link: MarkdownPreviewLocalFileLink;
  sourceKind: "absolute" | "relative";
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface RuntimeContextValue {
  imagePolicy: MarkdownImagePolicy;
  imageSourceOffset: number;
  linkRouting?: MarkdownLinkRouting;
  preferredTheme: Theme;
  rewriteLocalhostLinks: boolean;
  setExpandedImage: Dispatch<SetStateAction<ExpandedImage | null>>;
  threadMentions?: MarkdownThreadMentions;
  promptMentions?: MarkdownPromptMentions<PromptMentionIndex>;
  messageDirectives?: MarkdownMessageDirectives;
  pluginFences?: MarkdownPluginFences;
}

const EMPTY_THREAD_IDS: readonly string[] = [];
const PLAIN_REHYPE_PLUGINS: RehypePlugins = [];
const HTML_REHYPE_PLUGINS: RehypePlugins = [rehypeRaw, rehypeSanitize];
const COLOR_SCHEME_MEDIA_RE =
  /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/iu;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/iu;
const HEADING_TAG_RE = /^H[1-6]$/u;
const DASH_ONLY_RE = /^[-\u2013\u2014]$/u;
const FRONTMATTER_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

const TABLE_CLASS =
  "w-full border-separate border-spacing-0 text-[13px] leading-normal";
const TABLE_HEADER_CLASS =
  "whitespace-nowrap border-b border-foreground/10 bg-surface-recessed-solid text-left align-bottom text-xs font-medium text-muted-foreground/70";
const TABLE_CELL_CLASS =
  "border-b border-foreground/[0.07] align-top first:font-medium first:text-foreground";
const TABLE_STICKY_COL_CLASS =
  "first:sticky first:left-0 first:shadow-[inset_-1px_0_0_color-mix(in_oklab,var(--foreground)_12%,transparent)]";
const TABLE_SHORT_CELL_CHARS = 24;

const RuntimeContext = createContext<RuntimeContextValue>({
  imagePolicy: "render",
  imageSourceOffset: 0,
  preferredTheme: "dark",
  rewriteLocalhostLinks: false,
  setExpandedImage: () => {},
});

const TableExpandedContext = createContext(false);
// dir="auto" skips children with their own dir, so a paragraph in a list item
// or quote leaves the direction to that block, and bullets and rails follow it.
const DirectionBlockContext = createContext(false);

// ---------------------------------------------------------------------------
// Prop equality for React.memo
// ---------------------------------------------------------------------------

function eqBy<T>(
  a: T | undefined,
  b: T | undefined,
  same: (x: T, y: T) => boolean,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return same(a, b);
}

const sameAbsoluteRouting = (
  a: MarkdownAbsoluteLocalFileLinkRouting,
  b: MarkdownAbsoluteLocalFileLinkRouting,
) =>
  a.kind === b.kind &&
  (a.kind === "trusted-host" ||
    (b.kind === "contained" && a.rootPath === b.rootPath));

const sameRelativeRouting = (
  a: MarkdownRelativeLocalFileLinkRouting,
  b: MarkdownRelativeLocalFileLinkRouting,
) => a.baseDir === b.baseDir && a.rootPath === b.rootPath;

function arePreviewPropsEqual(
  prev: MarkdownPreviewProps,
  next: MarkdownPreviewProps,
): boolean {
  return (
    (prev.allowHtml ?? false) === (next.allowHtml ?? false) &&
    prev.className === next.className &&
    prev.content === next.content &&
    (prev.sourcePrefix ?? "") === (next.sourcePrefix ?? "") &&
    (prev.imagePolicy ?? "render") === (next.imagePolicy ?? "render") &&
    (prev.incrementalBlocks ?? false) === (next.incrementalBlocks ?? false) &&
    prev.urlTransform === next.urlTransform &&
    prev.pluginFences === next.pluginFences &&
    eqBy(
      prev.threadMentions,
      next.threadMentions,
      (a, b) =>
        a.mentions === b.mentions &&
        a.preserveSoftBreaks === b.preserveSoftBreaks &&
        a.resolveLinkHref === b.resolveLinkHref,
    ) &&
    eqBy(
      prev.promptMentions,
      next.promptMentions,
      (a, b) =>
        a.mentions === b.mentions &&
        a.resolveLinkHref === b.resolveLinkHref &&
        a.resolveMentionLink === b.resolveMentionLink,
    ) &&
    eqBy(
      prev.messageDirectives,
      next.messageDirectives,
      (a, b) =>
        a.registry === b.registry &&
        a.openWorkspaceFile === b.openWorkspaceFile &&
        a.openThreadPanel === b.openThreadPanel &&
        a.message.id === b.message.id &&
        a.message.threadId === b.message.threadId &&
        a.message.turnId === b.message.turnId &&
        a.message.projectId === b.message.projectId,
    ) &&
    eqBy(
      prev.linkRouting,
      next.linkRouting,
      (a, b) =>
        a.onOpenLink === b.onOpenLink &&
        eqBy(
          a.localFile,
          b.localFile,
          (x, y) =>
            x.onOpenLink === y.onOpenLink &&
            x.threadId === y.threadId &&
            sameAbsoluteRouting(x.absoluteLinks, y.absoluteLinks) &&
            eqBy(x.relativeLinks, y.relativeLinks, sameRelativeRouting),
        ) &&
        eqBy(
          a.localImage,
          b.localImage,
          (x, y) =>
            x.cacheKey === y.cacheKey &&
            x.resolveSrc === y.resolveSrc &&
            sameAbsoluteRouting(x.absolutePaths, y.absolutePaths) &&
            eqBy(x.relativePaths, y.relativePaths, sameRelativeRouting),
        ),
    )
  );
}

// ---------------------------------------------------------------------------
// URL, local-file, and media resolution
// ---------------------------------------------------------------------------

function isAppRouteHref(href: string | undefined): boolean {
  return (
    Boolean(href) &&
    typeof window !== "undefined" &&
    resolveRouteHref({ currentOrigin: window.location.origin, href: href! }) !==
      null
  );
}

// Paths and relative links resolve against the app's own loopback origin.
function isAppOriginHref(href: string | undefined): boolean {
  if (
    href === undefined ||
    href.startsWith("#") ||
    typeof window === "undefined"
  ) {
    return false;
  }
  try {
    return (
      new URL(href, window.location.href).origin === window.location.origin
    );
  } catch {
    return false;
  }
}

function resolveLocalFileTarget(
  value: string,
  absoluteLinks: MarkdownAbsoluteLocalFileLinkRouting,
  relativeLinks: MarkdownRelativeLocalFileLinkRouting | undefined,
  allowFolders = false,
): LocalFileTarget | null {
  const abs = parseLocalFileHref({
    absoluteLinks,
    folders: allowFolders,
    href: value,
  });
  if (abs !== null) return { href: value, link: abs, sourceKind: "absolute" };
  if (relativeLinks === undefined) return null;

  const resolvedHref = resolveRelativeLocalFileHref({
    href: value,
    ...relativeLinks,
  });
  if (resolvedHref === null) return null;

  const rel = parseLocalFileHref({
    absoluteLinks,
    folders: allowFolders,
    href: resolvedHref,
  });
  return rel === null
    ? null
    : { href: resolvedHref, link: rel, sourceKind: "relative" };
}

function createLocalAwareUrlTransform(
  localFile: MarkdownLocalFileLinkRouting | undefined,
  localImage: MarkdownLocalImageRouting | undefined,
  fallback: UrlTransform | undefined,
): UrlTransform {
  return (value, key, node) => {
    if (key === "href" && localFile !== undefined) {
      const target = resolveLocalFileTarget(
        value,
        localFile.absoluteLinks,
        localFile.relativeLinks,
        true,
      );
      if (target !== null) return target.href;
    }
    if (key === "src" && localImage !== undefined) {
      const target = resolveLocalFileTarget(
        value,
        localImage.absolutePaths,
        localImage.relativePaths,
      );
      if (target !== null) {
        return localImage.resolveSrc(target.link, target.sourceKind);
      }
    }
    return (fallback ?? defaultUrlTransform)(value, key, node);
  };
}

function resolveInlineCodeMarkdownTarget(
  codeText: string,
  localFile: MarkdownLocalFileLinkRouting | undefined,
): LocalFileTarget | null {
  if (
    localFile === undefined ||
    codeText.length === 0 ||
    codeText.trim() !== codeText ||
    codeText.includes("\n") ||
    codeText.includes("\r") ||
    !/[\\/]/u.test(codeText)
  ) {
    return null;
  }
  const target = resolveLocalFileTarget(
    codeText,
    localFile.absoluteLinks,
    localFile.relativeLinks,
  );
  return target !== null && MARKDOWN_EXT_RE.test(target.link.path)
    ? target
    : null;
}

function resolveColorSchemeMedia(
  media: ComponentPropsWithoutRef<"source">["media"],
  preferredTheme: Theme,
): ComponentPropsWithoutRef<"source">["media"] {
  if (!media) return media;
  const scheme = COLOR_SCHEME_MEDIA_RE.exec(media)?.[1]?.toLowerCase();
  if (scheme !== "dark" && scheme !== "light") return media;
  return scheme === preferredTheme ? "all" : "not all";
}

// ---------------------------------------------------------------------------
// Links, context menus, existence gate, and raw thread-ID label lifting
// ---------------------------------------------------------------------------

function ThreadFileExistenceGate({
  children,
  missing,
  path,
  threadId,
  unknown,
}: {
  children: ReactNode;
  missing: ReactNode;
  path: string;
  threadId: string;
  unknown: ReactNode;
}) {
  const exists = useThreadFileExists(threadId, path);
  return exists === null ? unknown : exists ? children : missing;
}

function renderLocalFileContextMenuItem(
  item: MarkdownLocalFileContextMenuItem,
) {
  if (item.type === "separator") {
    return <ContextMenuSeparator key={item.id} />;
  }
  if (item.type === "submenu") {
    return (
      <ContextMenuSub key={item.id}>
        <ContextMenuSubTrigger>{item.label}</ContextMenuSubTrigger>
        <ContextMenuSubContent className="min-w-44">
          {item.items.map(renderLocalFileContextMenuItem)}
        </ContextMenuSubContent>
      </ContextMenuSub>
    );
  }
  return (
    <ContextMenuItem key={item.id} onSelect={item.onSelect}>
      {item.label}
    </ContextMenuItem>
  );
}

const PublishSite = lazy(() =>
  import("@/components/right-panel/tabs/PublishSite").then((m) => ({
    default: m.PublishSite,
  })),
);

/** The hosted sites a block of text links to itself, not in the paragraphs or lists inside it. */
const hostedLinks = (node: HastNode): string[] =>
  node.tagName === "a"
    ? hostedPages(String(node.properties?.href))
    : (node.children ?? []).flatMap((child) => /^(?:p|[ou]l)$/.test(child.tagName ?? "") ? [] : hostedLinks(child));

/** The gray line under the pill of a site the agent put online (docs/scopes/hosting-offering.md#when-the-agent-deploys).
 *  It ends the pill's paragraph, so it never splits one. */
function useHostedLine(node: HastNode | undefined): ReactNode {
  const reply = useContext(PublishPagesContext);
  if (!reply?.sites.length || !node) return null;
  const urls = hostedLinks(node).filter((url) => reply.links.includes(url));
  return urls.length > 0 && <HostedLine threadId={reply.threadId} urls={urls} />;
}

/** Says what hosting means, until the account has more than two sites (David, 2026-12-30). */
function HostedLine({ threadId, urls }: { threadId: string; urls: string[] }) {
  const chat = useThreadPublish(threadId).data;
  if (!chat?.site || chat.sites > 2 || chat.site.status !== "active" || chat.site.local || !urls.includes(chat.site.url)) return null;
  return (
    <span className="mt-1.5 hidden indent-0 text-balance text-[13px] leading-5 text-muted-foreground select-none [:has([data-publish-pill=site])>&]:block">
      Hosted on Cloudroom. It stays online when your laptop is closed, and {chat.site.visibility === "public" ? "anyone with the link" : "only you"} can open it.
    </span>
  );
}

function MarkdownAnchor({ children, ...props }: TagProps<"a">) {
  const reply = useContext(PublishPagesContext);
  const url = reply && (localPages(props.href)[0] ?? hostedPages(props.href)[0] ?? linkedPage(props.href));
  /** `to`: for the Deploy pill, where an address gets as short as it can. */
  const link = (to?: string) => (
    <PlainAnchor {...props} href={to ?? props.href}>
      {to && /^(?:https?:\/\/)?[^\s/]+(?::\d+|\.cloudroom\.page)\/?$|\.html?$/i.test(flattenLinkLabel(children).text)
        ? new URL(to).host.replace(/^p(\d+)-\w+\.localhost:\d+$/, "localhost:$1")
        : children}
    </PlainAnchor>
  );
  if (!reply || !url || !reply.links.includes(url)) return link();
  return (
    <Suspense fallback={reply.sites.includes(url) ? <span className="invisible">{link()}</span> : link()}>
      <PublishSite {...reply} url={url} link={link} />
    </Suspense>
  );
}

function PlainAnchor({
  children,
  href,
  node: _node,
  ...anchorProps
}: TagProps<"a">) {
  const { linkRouting, rewriteLocalhostLinks } = useContext(RuntimeContext);
  const localFile = linkRouting?.localFile;
  const rewrittenHref = rewriteLocalhostLinkHref({
    currentHostname:
      typeof window === "undefined" ? undefined : window.location.hostname,
    enabled: rewriteLocalhostLinks,
    href,
  });
  const isAppRoute = isAppRouteHref(rewrittenHref);
  const localFileLink =
    !isAppRoute && localFile
      ? parseLocalFileHref({
          absoluteLinks: localFile.absoluteLinks,
          folders: true,
          href: rewrittenHref,
        })
      : null;
  const anchorHref = buildLocalFileAnchorHref(localFileLink, rewrittenHref);
  const getMenuItems = useContext(MarkdownLocalFileContextMenuContext);
  const menuItems =
    localFileLink !== null &&
    localFileLink.folder !== true &&
    getMenuItems !== null
      ? getMenuItems(localFileLink)
      : null;

  // Never navigate on local paths or loopback app-origin hrefs when unhandled.
  const blocksNavigation =
    localFileLink !== null || (!isAppRoute && isAppOriginHref(anchorHref));

  const handleAuxClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (blocksNavigation) event.preventDefault();
  };

  const handleClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (localFileLink && localFile?.onOpenLink) {
      localFile.onOpenLink(localFileLink);
      event.preventDefault();
      return;
    }
    if (isAppRoute) return;
    if (
      linkRouting?.onOpenLink &&
      rewrittenHref &&
      linkRouting.onOpenLink({ href: rewrittenHref })
    ) {
      event.preventDefault();
      return;
    }
    if (blocksNavigation) event.preventDefault();
  };

  const anchor = (
    <RouteAnchor
      {...anchorProps}
      href={anchorHref}
      className="break-words [overflow-wrap:anywhere] underline underline-offset-2"
      target="_blank"
      rel="noopener noreferrer"
      onAuxClick={handleAuxClick}
      onClick={handleClick}
    >
      {children}
      {/* inline-block, not inline: a plugin's icon wrapper span ignores size-3 when inline and fills the line (#4022). */}
      {localFileLink ? (
        <Icon
          name="ExternalLink"
          aria-hidden
          className="ml-1 inline-block size-3 align-[-0.125em] text-subtle-foreground"
        />
      ) : null}
    </RouteAnchor>
  );

  const link =
    menuItems && menuItems.length > 0 ? (
      <ContextMenu>
        <ContextMenuTrigger asChild>{anchor}</ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          {menuItems.map(renderLocalFileContextMenuItem)}
        </ContextMenuContent>
      </ContextMenu>
    ) : (
      anchor
    );

  if (localFileLink === null || localFile?.threadId === undefined) return link;
  return (
    <ThreadFileExistenceGate
      missing={<span>{children}</span>}
      path={localFileLink.path}
      threadId={localFile.threadId}
      unknown={link}
    >
      {link}
    </ThreadFileExistenceGate>
  );
}

interface RawThreadIdSpan {
  start: number;
  end: number;
  threadId: string;
}

function flattenLinkLabel(node: ReactNode): {
  hasPromptMention: boolean;
  codeRanges: ReadonlyArray<{ start: number; end: number }>;
  text: string;
} {
  let hasPromptMention = false;
  const codeRanges: Array<{ start: number; end: number }> = [];
  let text = "";
  const walk = (child: ReactNode): void => {
    if (typeof child === "string" || typeof child === "number") {
      text += String(child);
      return;
    }
    if (!isValidElement<{ children?: ReactNode }>(child)) {
      Children.forEach(child, walk);
      return;
    }
    if (child.type === MarkdownPromptMention) hasPromptMention = true;
    const isCode = child.type === "code" || child.type === MarkdownCode;
    const start = text.length;
    walk(child.props.children);
    if (isCode && text.length > start) {
      codeRanges.push({ start, end: text.length });
    }
  };
  walk(node);
  return { codeRanges, text, hasPromptMention };
}

function findLinkMentions(node: ReactNode, scanRawIds: boolean) {
  const { codeRanges, text, hasPromptMention } = flattenLinkLabel(node);
  const candidates: RawThreadIdSpan[] = [];
  if (!scanRawIds) return { candidates, hasPromptMention };
  let offset = 0;
  for (const segment of splitRawThreadIdsInText(text)) {
    const start = offset;
    const end = start + segment.text.length;
    offset = end;
    if (
      segment.rawThreadId === null ||
      codeRanges.some((r) => start < r.end && end > r.start)
    ) {
      continue;
    }
    candidates.push({ start, end, threadId: segment.rawThreadId });
  }
  return { candidates, hasPromptMention };
}

function liftThreadMentionsInLink(
  root: ReactNode,
  anchorProps: Omit<TagProps<"a">, "children">,
  candidates: readonly RawThreadIdSpan[],
  resourceById: ReadonlyMap<string, PromptTextMention["resource"]>,
): ReactNode {
  let cursor = 0;
  const wrap = (content: ReactNode, key?: string) => (
    <MarkdownAnchor key={key} {...anchorProps}>
      {content}
    </MarkdownAnchor>
  );
  const wrapText = (slice: string, key?: string): ReactNode =>
    slice.trim().length === 0 ? slice : wrap(slice, key);

  const walk = (node: ReactNode): ReactNode => {
    if (typeof node === "string" || typeof node === "number") {
      const text = String(node);
      const start = cursor;
      const end = start + text.length;
      cursor = end;
      const matches = candidates.filter(
        (c) => c.start >= start && c.end <= end,
      );
      if (matches.length === 0) return wrapText(text);

      const parts: ReactNode[] = [];
      let pos = 0;
      for (const match of matches) {
        const mStart = match.start - start;
        const mEnd = match.end - start;
        if (mStart > pos) {
          parts.push(wrapText(text.slice(pos, mStart), `t:${pos}`));
        }
        const resource = resourceById.get(match.threadId);
        if (resource !== undefined) {
          parts.push(
            <PromptMentionPill
              key={`${match.threadId}:${mStart}`}
              resource={resource}
              serializedText={match.threadId}
            />,
          );
        }
        pos = mEnd;
      }
      if (pos < text.length) parts.push(wrapText(text.slice(pos), `t:${pos}`));
      return parts;
    }

    if (!isValidElement<{ children?: ReactNode }>(node)) {
      return Children.map(node, walk);
    }

    if (node.type === "code" || node.type === MarkdownCode) {
      cursor += flattenLinkLabel(node).text.length;
      return wrap(node);
    }

    if (node.props.children === undefined || node.props.children === null) {
      return node;
    }

    return cloneElement(
      node as ReactElement<{ children?: ReactNode }>,
      undefined,
      walk(node.props.children),
    );
  };

  return walk(root);
}

function MarkdownLink({ children, ...anchorProps }: TagProps<"a">) {
  const { threadMentions, promptMentions } = useContext(RuntimeContext);
  const hasThreadMentions = threadMentions !== undefined;
  const hasPromptMentions = !!promptMentions?.mentions.size;
  const { candidates, hasPromptMention } = useMemo(
    () =>
      hasThreadMentions || hasPromptMentions
        ? findLinkMentions(children, hasThreadMentions)
        : { candidates: [], hasPromptMention: false },
    [children, hasPromptMentions, hasThreadMentions],
  );
  const candidateThreadIds = useMemo(
    () =>
      candidates.length === 0
        ? EMPTY_THREAD_IDS
        : [...new Set(candidates.map((c) => c.threadId))],
    [candidates],
  );
  const resourceById = useRawThreadMentionResources(candidateThreadIds);
  const resolved = candidates.filter((c) => resourceById.has(c.threadId));

  if (hasPromptMention || resolved.length > 0) {
    return (
      <>
        {liftThreadMentionsInLink(
          children,
          anchorProps,
          resolved,
          resourceById,
        )}
      </>
    );
  }
  return <MarkdownAnchor {...anchorProps}>{children}</MarkdownAnchor>;
}

// ---------------------------------------------------------------------------
// Code blocks, inline code, draft editor, and Mermaid diagrams
// ---------------------------------------------------------------------------

// One gray for the copy button and its label; --copy-fill sets its strength.
const CODE_COPY_FILL =
  "bg-[color-mix(in_oklab,var(--foreground)_var(--copy-fill),var(--surface-recessed-solid))]";

function MarkdownCodeCopyButton({ codeText }: { codeText: string }) {
  const { copied, copy } = useClipboardCopy({ text: codeText });
  const [hovered, setHovered] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [besidePrompt, setBesidePrompt] = useState(false);
  const open = hovered || copied;
  useLayoutEffect(() => {
    const button = buttonRef.current;
    if (!open || !button) return;
    const update = () =>
      setBesidePrompt(button.hasAttribute("data-beside-prompt"));
    update();
    const observer = new MutationObserver(update);
    observer.observe(button, { attributeFilter: ["data-beside-prompt"] });
    return () => observer.disconnect();
  }, [open]);
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip open={open} onOpenChange={setHovered}>
        <TooltipTrigger asChild>
          <button
            ref={buttonRef}
            data-code-copy=""
            type="button"
            aria-label="Copy"
            onClick={copy}
            // A click must not leave focus here: the next key press would light
            // up the focus ring.
            onMouseDown={(event) => event.preventDefault()}
            className={cn(
              CODE_COPY_FILL,
              "absolute right-2 top-0 inline-flex size-5.5 cursor-pointer items-center justify-center rounded-md text-subtle-foreground transition-[width,height,color,background-color] duration-200 ease-out [--copy-fill:0%] group-hover/codeblock:size-7 group-hover/codeblock:text-muted-foreground group-hover/codeblock:[--copy-fill:7%] hover:text-foreground hover:[--copy-fill:14%] focus-visible:outline-1 focus-visible:outline-foreground/50 active:[--copy-fill:21%] pointer-coarse:size-7 pointer-coarse:[--copy-fill:7%]",
            )}
          >
            <Icon
              name={copied ? "Check" : "Copy"}
              className={cn(
                "size-3.5 transition-[width,height] duration-200 ease-out group-hover/codeblock:size-4 pointer-coarse:size-4",
                copied &&
                  "text-[color-mix(in_oklab,var(--success)_72%,var(--ink))] dark:text-success animate-in fade-in-0 zoom-in-75 duration-150",
              )}
            />
          </button>
        </TooltipTrigger>
        <TooltipContent
          side={besidePrompt ? "bottom" : "left"}
          className={cn(
            CODE_COPY_FILL,
            "px-2.5 text-foreground [--copy-fill:7%]",
          )}
        >
          {copied ? "Copied" : "Copy"}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function MarkdownInlineCode({
  children,
  codeText,
  ...props
}: ComponentPropsWithoutRef<"code"> & { codeText: string }) {
  const { copied, copy } = useClipboardCopy({ text: codeText });
  return (
    <code
      {...props}
      dir="ltr"
      className="group/code relative cursor-pointer rounded bg-muted/70 px-1.5 py-0.5 font-mono text-xs hover:bg-muted"
      onClick={(event) => {
        if (
          event.currentTarget.closest("a") ||
          !window.getSelection()?.isCollapsed
        ) {
          return;
        }
        void copy(event);
      }}
    >
      {children}
      {/* Out-of-flow icon prevents line rewrap and hover flicker when pinned to the bottom. */}
      <Icon
        name={copied ? "Check" : "Copy"}
        aria-hidden
        className={cn(
          "absolute bottom-0 z-10 box-content size-3 rounded-r bg-muted py-[3px] pl-1 pr-1.5 in-[a]:hidden",
          copied
            ? "inline text-success"
            : "hidden text-muted-foreground group-hover/code:inline",
        )}
      />
    </code>
  );
}

const MARKDOWN_HIGHLIGHT_WORKER_IDLE_MS = 60_000;

interface HighlightWorkerJob {
  id: number;
  code: string;
  language: string | null;
  onResult: (html: string) => void;
}

let markdownHighlightWorker: Worker | null = null;
let markdownHighlightWorkerUnavailable = false;
let markdownHighlightIdleTimer: ReturnType<typeof setTimeout> | null = null;
let markdownHighlightNextId = 1;
let markdownHighlightActiveJob: HighlightWorkerJob | null = null;
const markdownHighlightQueue: HighlightWorkerJob[] = [];

function canUseMarkdownHighlightWorker(): boolean {
  return !markdownHighlightWorkerUnavailable && typeof Worker === "function";
}

function scheduleMarkdownHighlightWorkerIdle(): void {
  if (markdownHighlightIdleTimer !== null) {
    clearTimeout(markdownHighlightIdleTimer);
  }
  markdownHighlightIdleTimer = setTimeout(() => {
    markdownHighlightIdleTimer = null;
    if (markdownHighlightActiveJob === null && markdownHighlightQueue.length === 0) {
      markdownHighlightWorker?.terminate();
      markdownHighlightWorker = null;
    }
  }, MARKDOWN_HIGHLIGHT_WORKER_IDLE_MS);
}

function flushMarkdownHighlightSyncFallback(job: HighlightWorkerJob): void {
  job.onResult(highlightMarkdownCode({ code: job.code, language: job.language }));
}

function pumpMarkdownHighlightQueue(): void {
  if (markdownHighlightActiveJob !== null) return;
  let next: HighlightWorkerJob | undefined;
  while ((next = markdownHighlightQueue.shift()) !== undefined) {
    const cached = getCachedMarkdownCodeHighlight({
      code: next.code,
      language: next.language,
    });
    if (cached !== undefined) {
      next.onResult(cached);
      continue;
    }
    break;
  }
  if (!next) {
    scheduleMarkdownHighlightWorkerIdle();
    return;
  }
  if (markdownHighlightIdleTimer !== null) {
    clearTimeout(markdownHighlightIdleTimer);
    markdownHighlightIdleTimer = null;
  }
  if (markdownHighlightWorkerUnavailable) {
    flushMarkdownHighlightSyncFallback(next);
    pumpMarkdownHighlightQueue();
    return;
  }
  if (!markdownHighlightWorker) {
    try {
      const worker = new Worker(
        new URL("./markdown-code-highlight.worker.ts", import.meta.url),
        { name: "markdown-highlight-worker", type: "module" },
      );
      worker.onmessage = (event: MessageEvent<{ id: number; html: string }>) => {
        const current = markdownHighlightActiveJob;
        if (!current || current.id !== event.data.id) return;
        markdownHighlightActiveJob = null;
        cacheMarkdownCodeHighlight(
          { code: current.code, language: current.language },
          event.data.html,
        );
        current.onResult(event.data.html);
        pumpMarkdownHighlightQueue();
      };
      worker.onerror = () => {
        markdownHighlightWorkerUnavailable = true;
        worker.terminate();
        if (markdownHighlightWorker === worker) markdownHighlightWorker = null;
        const failed = markdownHighlightActiveJob;
        markdownHighlightActiveJob = null;
        if (failed) flushMarkdownHighlightSyncFallback(failed);
        while (markdownHighlightQueue.length > 0) {
          const queued = markdownHighlightQueue.shift();
          if (queued) flushMarkdownHighlightSyncFallback(queued);
        }
      };
      markdownHighlightWorker = worker;
    } catch {
      markdownHighlightWorkerUnavailable = true;
      flushMarkdownHighlightSyncFallback(next);
      while (markdownHighlightQueue.length > 0) {
        const queued = markdownHighlightQueue.shift();
        if (queued) flushMarkdownHighlightSyncFallback(queued);
      }
      return;
    }
  }
  markdownHighlightActiveJob = next;
  markdownHighlightWorker.postMessage({
    id: next.id,
    code: next.code,
    language: next.language,
  });
}

function enqueueMarkdownHighlightWorker(args: {
  code: string;
  language: string | null;
  onResult: (html: string) => void;
}): () => void {
  let cancelled = false;
  const job: HighlightWorkerJob = {
    id: markdownHighlightNextId++,
    code: args.code,
    language: args.language,
    onResult: (html) => {
      if (!cancelled) args.onResult(html);
    },
  };
  markdownHighlightQueue.push(job);
  pumpMarkdownHighlightQueue();
  return () => {
    cancelled = true;
    const queuedIndex = markdownHighlightQueue.indexOf(job);
    if (queuedIndex !== -1) {
      markdownHighlightQueue.splice(queuedIndex, 1);
    }
  };
}

/** A code block, drawn by the plugin that wants its language, if any. */
function MarkdownCode({
  "data-fence-index": index,
  "data-fence-open": isOpen = false,
  ...props
}: TagProps<"code"> & {
  "data-fence-index"?: number;
  "data-fence-open"?: boolean;
}) {
  const { pluginFences } = useContext(RuntimeContext);
  const original = <MarkdownBuiltInCode {...props} />;
  const language = getMarkdownCodeLanguage({ className: props.className });
  if (!pluginFences || index === undefined || !language) return original;
  return (
    <PluginCodeFence
      {...pluginFences}
      code={getMarkdownCodeText(props.children)}
      index={index}
      isOpen={isOpen}
      language={language}
      original={original}
    />
  );
}

const getMarkdownCodeText = (children: ReactNode) =>
  String(children ?? "").replace(/\n$/, "");

function MarkdownBuiltInCode({
  className: codeClassName,
  children,
  node,
  ...props
}: TagProps<"code">) {
  const { imagePolicy, linkRouting, preferredTheme } =
    useContext(RuntimeContext);
  const codeText = getMarkdownCodeText(children);
  const language = getMarkdownCodeLanguage({ className: codeClassName });
  const isBlock = isMarkdownCodeBlock({ codeText, language });
  const draftMessage = useDraftMessage();
  const choiceMessage = useChoiceMessage();
  const isDraft = isBlock && language === "draft" && draftMessage !== null;
  const choices =
    isBlock && language === "choices" && choiceMessage !== null
      ? parseChoices(codeText, choiceMessage.streaming)
      : null;
  const shouldHighlight =
    isBlock && !isDraft && choices === null && language !== "mermaid";

  const syncHighlightedHtml = useMemo(() => {
    if (!shouldHighlight) return null;
    const args = { code: codeText, language };
    const cached = getCachedMarkdownCodeHighlight(args);
    if (cached !== undefined) return cached;
    if (
      codeText.length >= ASYNC_HIGHLIGHT_MIN_CODE_LENGTH &&
      canUseMarkdownHighlightWorker()
    ) {
      return null;
    }
    return highlightMarkdownCode(args);
  }, [shouldHighlight, language, codeText]);

  const [asyncHighlight, setAsyncHighlight] = useState<{
    code: string;
    language: string | null;
    html: string;
  } | null>(null);

  useEffect(() => {
    if (!shouldHighlight || syncHighlightedHtml !== null) return;
    return enqueueMarkdownHighlightWorker({
      code: codeText,
      language,
      onResult: (html) => {
        setAsyncHighlight({ code: codeText, language, html });
      },
    });
  }, [shouldHighlight, syncHighlightedHtml, codeText, language]);

  const highlightedHtml =
    syncHighlightedHtml ??
    (asyncHighlight !== null &&
    asyncHighlight.language === language &&
    (asyncHighlight.code === codeText ||
      codeText.startsWith(asyncHighlight.code))
      ? asyncHighlight.html
      : null);
  const highlightedMarkup = useMemo(
    () => (highlightedHtml === null ? null : { __html: highlightedHtml }),
    [highlightedHtml],
  );

  if (isDraft) {
    return (
      <DraftEditor
        block={String(node?.position?.start.offset ?? 0)}
        code={codeText}
        message={draftMessage}
      />
    );
  }

  if (choices !== null && choiceMessage !== null) {
    return <ChoiceList choices={choices} message={choiceMessage} />;
  }

  if (isBlock) {
    if (language === "mermaid" && imagePolicy === "render") {
      return (
        <MarkdownMermaidDiagram
          preferredTheme={preferredTheme}
          source={codeText}
        />
      );
    }
    return (
      <div
        dir="ltr"
        data-markdown-code-block=""
        // No border: the fill alone marks the block. flow-root keeps the copy
        // button's top margin inside the block now that no border contains it.
        className="group/codeblock my-2 flow-root overflow-clip rounded-lg bg-surface-recessed"
      >
        <div className="sticky top-2 z-[2] mt-2 h-0">
          <MarkdownCodeCopyButton codeText={codeText} />
        </div>
        <pre className="room-code-highlight overflow-x-auto px-4 pb-4 pr-12 pt-2">
          {highlightedMarkup === null ? (
            <code className="font-mono text-[13px]" {...props}>
              {codeText}
            </code>
          ) : (
            <code
              className={cn(
                "font-mono text-[13px]",
                language ? `language-${language}` : "",
              )}
              dangerouslySetInnerHTML={highlightedMarkup}
              {...props}
            />
          )}
        </pre>
      </div>
    );
  }

  const localFile = linkRouting?.localFile;
  const target = resolveInlineCodeMarkdownTarget(codeText, localFile);
  const inlineCode = (
    <MarkdownInlineCode codeText={codeText} {...props}>
      {children}
    </MarkdownInlineCode>
  );
  if (target === null) return inlineCode;

  const link = <MarkdownAnchor href={target.href}>{codeText}</MarkdownAnchor>;
  if (localFile?.threadId === undefined) return link;
  return (
    <ThreadFileExistenceGate
      missing={inlineCode}
      path={target.link.path}
      threadId={localFile.threadId}
      unknown={inlineCode}
    >
      {link}
    </ThreadFileExistenceGate>
  );
}

// ---------------------------------------------------------------------------
// Typography, lists, task items, and block elements
// ---------------------------------------------------------------------------

const MarkdownPre = ({ children }: TagProps<"pre">) => <>{children}</>;
const MarkdownH1 = ({ children }: TagProps<"h1">) => (
  <h1
    dir="auto"
    className="mb-2 mt-4 text-lg font-semibold text-foreground first:mt-0"
  >
    {children}
  </h1>
);
const MarkdownH2 = ({ children }: TagProps<"h2">) => (
  <h2
    dir="auto"
    className="mb-2 mt-4 text-base font-semibold text-foreground first:mt-0"
  >
    {children}
  </h2>
);
const MarkdownH3 = ({ children }: TagProps<"h3">) => (
  <h3
    dir="auto"
    className="mb-2 mt-3 text-sm font-semibold text-foreground first:mt-0"
  >
    {children}
  </h3>
);
const MarkdownH4 = ({ children }: TagProps<"h4">) => (
  <h4
    dir="auto"
    className="mb-1 mt-3 text-sm font-medium text-foreground first:mt-0"
  >
    {children}
  </h4>
);
const MarkdownH5 = ({ children }: TagProps<"h5">) => (
  <h5
    dir="auto"
    className="mb-1 mt-2 text-sm font-semibold uppercase text-muted-foreground first:mt-0"
  >
    {children}
  </h5>
);
const MarkdownH6 = ({ children }: TagProps<"h6">) => (
  <h6
    dir="auto"
    className="mb-1 mt-2 text-xs font-semibold uppercase text-muted-foreground first:mt-0"
  >
    {children}
  </h6>
);
function MarkdownParagraph({
  children,
  className: _className,
  node,
  ...rest
}: TagProps<"p">) {
  const inDirectionBlock = useContext(DirectionBlockContext);
  const hostedLine = useHostedLine(node);
  return (
    <p
      {...rest}
      dir={inDirectionBlock ? undefined : "auto"}
      className="mb-2 text-foreground last:mb-0"
    >
      {children}
      {hostedLine}
    </p>
  );
}
const MarkdownBlockquote = ({ children }: TagProps<"blockquote">) => (
  <blockquote
    dir="auto"
    className="my-2 border-s-2 border-foreground/20 ps-3 text-muted-foreground"
  >
    <DirectionBlockContext.Provider value={true}>
      {children}
    </DirectionBlockContext.Provider>
  </blockquote>
);
const MarkdownHr = (_props: TagProps<"hr">) => (
  <hr className="my-6 border-t border-[color-mix(in_oklch,var(--ink)_22%,var(--canvas))]" />
);
const MarkdownUnorderedList = ({ children }: TagProps<"ul">) => (
  <ul className="mb-2 list-disc pl-(--md-list-gutter) text-foreground [--md-list-gutter:1.25rem]">
    {children}
  </ul>
);

function isTaskListItem(node: HastNode | undefined): boolean {
  const first = node?.children?.find((child) => child.type === "element");
  if (first?.tagName === "input") return true;
  return (
    first?.tagName === "p" &&
    first.children?.find((child) => child.type === "element")?.tagName ===
      "input"
  );
}

function MarkdownOrderedList({
  children,
  className: _className,
  node,
  ...rest
}: TagProps<"ol">) {
  const itemCount =
    node?.children.filter((child) => child.type === "element").length ?? 0;
  const lastNumber = (rest.start ?? 1) + Math.max(itemCount, 1) - 1;
  const extraDigits = Math.max(String(lastNumber).length - 1, 0);
  return (
    <ol
      {...rest}
      className="mb-2 list-decimal pl-(--md-list-gutter) text-foreground [--md-list-gutter:1.25rem]"
      style={
        extraDigits > 0
          ? ({
              "--md-list-gutter": `calc(1.25rem + ${extraDigits}ch)`,
            } as CSSProperties)
          : undefined
      }
    >
      {children}
    </ol>
  );
}

function MarkdownListItem({ children, node }: TagProps<"li">) {
  const hostedLine = useHostedLine(node);
  return (
    <li
      dir="auto"
      className={cn(
        "mb-1 text-foreground",
        // The list gutter is on the left; an RTL item moves it to the right.
        isTaskListItem(node)
          ? "-ml-5 list-none ps-6 -indent-6"
          : "rtl:-ml-(--md-list-gutter) rtl:mr-(--md-list-gutter)",
      )}
    >
      <DirectionBlockContext.Provider value={true}>
        {children}
        {hostedLine}
      </DirectionBlockContext.Provider>
    </li>
  );
}

function MarkdownInput({ node: _node, ...rest }: TagProps<"input">) {
  if (rest.type !== "checkbox") return <input {...rest} />;
  return (
    <Checkbox
      checked={Boolean(rest.checked)}
      disabled
      aria-label={rest.checked ? "Done" : "Not done"}
      className="mr-2 inline-flex align-[-3px] indent-0 disabled:cursor-default disabled:opacity-100"
    />
  );
}

// ---------------------------------------------------------------------------
// Tables and expand dialog
// ---------------------------------------------------------------------------

function hastText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(hastText).join("");
}

function extractTableRows(node: HastNode | undefined): string[][] {
  if (node === undefined) return [];
  if (node.tagName === "tr") {
    return [
      (node.children ?? [])
        .filter((cell) => cell.tagName === "th" || cell.tagName === "td")
        .map((cell) => hastText(cell).trim()),
    ];
  }
  return (node.children ?? []).flatMap(extractTableRows);
}

function findPrecedingHeading(element: HTMLElement | null): string | null {
  let sibling = element?.previousElementSibling ?? null;
  for (let steps = 0; sibling !== null && steps < 4; steps += 1) {
    if (HEADING_TAG_RE.test(sibling.tagName)) {
      return sibling.textContent?.trim() || null;
    }
    sibling = sibling.previousElementSibling;
  }
  return null;
}

function MarkdownTableScroller({ children }: { children: ReactNode }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const [hasMoreRight, setHasMoreRight] = useState(false);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    const syncFade = () =>
      setHasMoreRight(
        scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft > 1,
      );
    syncFade();
    scroller.addEventListener("scroll", syncFade, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(syncFade);
    observer?.observe(scroller);
    if (scroller.firstElementChild)
      observer?.observe(scroller.firstElementChild);
    return () => {
      scroller.removeEventListener("scroll", syncFade);
      observer?.disconnect();
    };
  }, []);

  return (
    <div className="relative">
      <div ref={scrollerRef} className="overflow-x-auto">
        {children}
      </div>
      {hasMoreRight ? (
        <div className="pointer-events-none absolute inset-y-0 right-0 w-16 bg-gradient-to-l from-background to-transparent" />
      ) : null}
    </div>
  );
}

function MarkdownTableDialog({
  children,
  node,
  onClose,
  title,
}: {
  children: ReactNode;
  node: ExtraProps["node"];
  onClose: () => void;
  title: string | null;
}) {
  const open = title !== null;
  const panelRef = useRef<HTMLDivElement>(null);
  const scopeProps = usePortalScopeProps();
  useBrowserDimmingOverlay(open);
  usePersistentOverlayFocus({ open, panelRef, requestClose: onClose });
  if (!open) return null;

  const rows = extractTableRows(node);
  return createPortal(
    <div
      {...scopeProps}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 backdrop-blur-[3px] animate-in fade-in-0 duration-150 motion-reduce:animate-none sm:p-12"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className="flex max-h-full w-full max-w-[1400px] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-[0_24px_80px_rgba(0,0,0,0.55)] outline-none animate-in fade-in-0 zoom-in-[0.98] duration-150 motion-reduce:animate-none"
      >
        <div className="flex items-center gap-3 border-b border-foreground/10 py-2 pl-5 pr-2">
          <span className="truncate text-sm font-semibold text-foreground">
            {title}
          </span>
          <span className="shrink-0 text-xs text-muted-foreground/60">
            {Math.max(rows.length - 1, 0)} rows · {rows[0]?.length ?? 0} columns
          </span>
          <span className="flex-1" />
          <CopyButton
            text={rows.map((row) => row.join("\t")).join("\n")}
            label="Copy table"
          />
          <kbd className="ml-1 rounded border border-foreground/15 px-1.5 font-mono text-[10px] leading-4 text-muted-foreground/60 max-sm:hidden">
            Esc
          </kbd>
          <button
            type="button"
            aria-label="Close"
            onClick={onClose}
            className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
          >
            <Icon name="X" className="size-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <TableExpandedContext.Provider value={true}>
            <table
              className={cn(
                TABLE_CLASS,
                "text-sm [&_tbody_tr:hover_td]:bg-surface-recessed-solid",
              )}
            >
              {children}
            </table>
          </TableExpandedContext.Provider>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function MarkdownTable({ children, node }: TagProps<"table">) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [expandedTitle, setExpandedTitle] = useState<string | null>(null);
  const closeExpanded = useCallback(() => setExpandedTitle(null), []);

  return (
    <div
      ref={containerRef}
      className="group/table relative my-3 w-full overflow-hidden rounded-lg border border-border"
    >
      <MarkdownTableScroller>
        <table
          className={cn(
            TABLE_CLASS,
            "[&_tbody_tr:last-child_td]:border-b-0 [&_thead_th:last-child]:pr-11",
          )}
        >
          {children}
        </table>
      </MarkdownTableScroller>
      <TooltipProvider delayDuration={300}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="Expand table"
              onClick={() =>
                setExpandedTitle(
                  findPrecedingHeading(containerRef.current) ?? "Table",
                )
              }
              className="absolute right-1.5 top-1.5 z-[2] inline-flex size-6 cursor-pointer items-center justify-center rounded-md bg-surface-recessed-solid text-muted-foreground/60 transition-colors hover:bg-foreground/10 hover:text-foreground group-hover/table:text-muted-foreground"
            >
              <Icon name="Maximize2" className="size-3.5" />
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">Expand table</TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <MarkdownTableDialog
        node={node}
        onClose={closeExpanded}
        title={expandedTitle}
      >
        {children}
      </MarkdownTableDialog>
    </div>
  );
}

const MarkdownTableHead = ({ children }: TagProps<"thead">) => (
  <thead>{children}</thead>
);

function MarkdownTableHeader({ children }: TagProps<"th">) {
  const expanded = useContext(TableExpandedContext);
  return (
    <th
      className={cn(
        TABLE_HEADER_CLASS,
        TABLE_STICKY_COL_CLASS,
        expanded
          ? "sticky top-0 z-[2] px-4 py-2.5 first:z-[3]"
          : "px-3.5 py-2 first:z-[1]",
      )}
    >
      {children}
    </th>
  );
}

function MarkdownTableCell({ children, node }: TagProps<"td">) {
  const expanded = useContext(TableExpandedContext);
  const text = node ? hastText(node).trim() : "";
  return (
    <td
      className={cn(
        TABLE_CELL_CLASS,
        TABLE_STICKY_COL_CLASS,
        "first:z-[1] first:bg-background",
        text.length <= TABLE_SHORT_CELL_CHARS
          ? "whitespace-nowrap"
          : "min-w-48",
        DASH_ONLY_RE.test(text) && "text-muted-foreground/45",
        expanded
          ? "px-4 py-2.5"
          : "px-3.5 py-2 first:min-w-40 first:max-w-48 first:whitespace-normal",
      )}
    >
      {children}
    </td>
  );
}

// ---------------------------------------------------------------------------
// Images, <source>, mentions, directives, and component table
// ---------------------------------------------------------------------------

type MarkdownImageProps = TagProps<"img"> & {
  "data-markdown-image-offset"?: number;
};

function MarkdownRenderedImage({
  alt,
  imageAttributes,
  sourceOffset,
  src,
}: {
  alt: ComponentPropsWithoutRef<"img">["alt"];
  imageAttributes: Omit<
    MarkdownImageProps,
    | "alt"
    | "children"
    | "className"
    | "node"
    | "src"
    | "data-markdown-image-offset"
  >;
  sourceOffset: number | undefined;
  src: ComponentPropsWithoutRef<"img">["src"];
}) {
  const openGallery = useContext(InlineImageGalleryContext);
  const { setExpandedImage } = useContext(RuntimeContext);
  const imageUrl = typeof src === "string" ? src : "";
  const cloudImage = useCloudImageRetry(imageUrl);
  const cachedDims = imageUrl ? getImageDimensions(imageUrl) : null;
  const [loaded, setLoaded] = useState<{ url: string; at: number } | null>(
    null,
  );
  if (!imageUrl) return null;

  if (cloudImage.waitingForWake) {
    return (
      <span
        className="my-2 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface-recessed px-2.5 py-1.5 text-xs text-muted-foreground"
        data-markdown-image-asleep=""
      >
        <Icon name="Cloud" className="size-3.5 shrink-0" aria-hidden />
        <span>Image loads when thread wakes</span>
      </span>
    );
  }

  const activeUrl = cloudImage.src;
  const decoded = loaded?.url === activeUrl;
  const loading = !decoded && cachedDims === null;
  const reserveCached =
    !decoded &&
    cachedDims !== null &&
    imageAttributes.width === undefined &&
    imageAttributes.height === undefined;
  const markDone = () => {
    const at = performance.now();
    setLoaded((last) => (last?.url === activeUrl ? last : { url: activeUrl, at }));
  };
  const markLoaded = (element: HTMLImageElement | null) => {
    if (element && element.naturalWidth > 0 && element.naturalHeight > 0) {
      rememberImageDimensions(
        imageUrl,
        element.naturalWidth,
        element.naturalHeight,
      );
    }
    cloudImage.onLoad();
    markDone();
  };
  const img = (
    <img
      {...imageAttributes}
      width={reserveCached ? cachedDims.width : imageAttributes.width}
      height={reserveCached ? cachedDims.height : imageAttributes.height}
      style={
        reserveCached
          ? {
              ...imageAttributes.style,
              aspectRatio: `${cachedDims.width} / ${cachedDims.height}`,
            }
          : imageAttributes.style
      }
      ref={(element) => {
        if (element?.complete && element.naturalWidth > 0) {
          markLoaded(element);
        }
      }}
      onLoad={(event) => markLoaded(event.currentTarget)}
      onError={() => {
        cloudImage.onError();
        markDone();
      }}
      src={activeUrl}
      alt={typeof alt === "string" ? alt : "Image"}
      className={
        loading
          ? "absolute inset-0 size-full opacity-0"
          : reserveCached
            ? "my-2 h-auto max-h-[max(384px,50vh)] max-w-full cursor-zoom-in object-contain"
            : "my-2 max-h-[max(384px,50vh)] max-w-full cursor-zoom-in object-contain"
      }
      loading={cachedDims ? undefined : "lazy"}
      data-markdown-image=""
      data-markdown-image-offset={sourceOffset}
      data-streamer-mode-hide="Picture"
      onClick={(event) => {
        if (openGallery) {
          openGallery(event.currentTarget);
          return;
        }
        const preview = event.currentTarget.closest("[data-markdown-preview]");
        const images = Array.from(preview?.querySelectorAll("img") ?? []);
        setExpandedImage({
          imageSources: images.map(
            (item) => item.getAttribute("src") ?? item.src,
          ),
          index: images.indexOf(event.currentTarget),
          url: event.currentTarget.getAttribute("src") ?? activeUrl,
        });
      }}
    />
  );

  if (!loading) {
    // In the chat, a GIF can be jumped around in.
    return openGallery ? (
      <GifTimeline
        className="my-2 block w-fit max-w-full [&>img]:my-0"
        loadedAt={loaded?.at}
        src={activeUrl}
      >
        {img}
      </GifTimeline>
    ) : (
      img
    );
  }
  return (
    <span
      className="relative my-2 block h-44 w-80 max-w-full animate-pulse rounded-md bg-muted"
      data-markdown-image-loading=""
    >
      {img}
    </span>
  );
}

function MarkdownImage({
  alt,
  className: _className,
  "data-markdown-image-offset": pieceOffset,
  node,
  src,
  ...imageAttributes
}: MarkdownImageProps) {
  const { imagePolicy, imageSourceOffset } = useContext(RuntimeContext);
  if (imagePolicy === "alt-text") {
    return (
      <span data-markdown-image-fallback="">
        [Image: {typeof alt === "string" && alt.length > 0 ? alt : "image"}]
      </span>
    );
  }
  const rawOffset = pieceOffset ?? node?.position?.start.offset;
  return (
    <MarkdownRenderedImage
      alt={alt}
      imageAttributes={imageAttributes}
      sourceOffset={
        rawOffset === undefined ? undefined : imageSourceOffset + rawOffset
      }
      src={src}
    />
  );
}

function MarkdownSource({ media, node: _node, ...rest }: TagProps<"source">) {
  const { imagePolicy, preferredTheme } = useContext(RuntimeContext);
  if (imagePolicy === "alt-text") return null;
  return (
    <source {...rest} media={resolveColorSchemeMedia(media, preferredTheme)} />
  );
}

function MarkdownThreadMention(props: ThreadMentionElementProps) {
  const { threadMentions } = useContext(RuntimeContext);
  if (threadMentions === undefined) return null;
  return (
    <ThreadMentionView
      {...props}
      mentions={threadMentions.mentions}
      resolveSegmentLinkHref={threadMentions.resolveLinkHref}
    />
  );
}

function MarkdownPromptMention(props: PromptMentionElementProps) {
  const { promptMentions } = useContext(RuntimeContext);
  if (promptMentions === undefined) return null;
  return <PromptMentionView {...props} {...promptMentions} />;
}

function MarkdownMessageDirective(props: MessageDirectiveElementProps) {
  const { messageDirectives } = useContext(RuntimeContext);
  if (messageDirectives === undefined) return null;
  return (
    <MessageDirectiveView
      {...props}
      message={messageDirectives.message}
      openWorkspaceFile={messageDirectives.openWorkspaceFile}
      openThreadPanel={messageDirectives.openThreadPanel}
    />
  );
}

const BASE_COMPONENTS: Components = {
  a: MarkdownLink,
  blockquote: MarkdownBlockquote,
  code: MarkdownCode,
  h1: MarkdownH1,
  h2: MarkdownH2,
  h3: MarkdownH3,
  h4: MarkdownH4,
  h5: MarkdownH5,
  h6: MarkdownH6,
  hr: MarkdownHr,
  img: MarkdownImage,
  input: MarkdownInput,
  li: MarkdownListItem,
  ol: MarkdownOrderedList,
  p: MarkdownParagraph,
  pre: MarkdownPre,
  source: MarkdownSource,
  table: MarkdownTable,
  td: MarkdownTableCell,
  th: MarkdownTableHeader,
  thead: MarkdownTableHead,
  ul: MarkdownUnorderedList,
};

const COMPONENTS_BY_MASK = new Map<number, Components>();

function getMarkdownComponents(
  hasThreadMentions: boolean,
  hasPromptMentions: boolean,
  hasMessageDirectives: boolean,
): Components {
  const mask =
    (hasThreadMentions ? 1 : 0) |
    (hasPromptMentions ? 2 : 0) |
    (hasMessageDirectives ? 4 : 0);
  const cached = COMPONENTS_BY_MASK.get(mask);
  if (cached !== undefined) return cached;

  const components: Components = { ...BASE_COMPONENTS };
  if (hasThreadMentions)
    components["room-thread-mention"] = MarkdownThreadMention;
  if (hasPromptMentions)
    components["room-prompt-mention"] = MarkdownPromptMention;
  if (hasMessageDirectives) {
    components["room-message-directive"] = MarkdownMessageDirective;
  }
  COMPONENTS_BY_MASK.set(mask, components);
  return components;
}

// ---------------------------------------------------------------------------
// Frontmatter, preprocessing, and cross-mount parse LRU cache
// ---------------------------------------------------------------------------

function splitFrontmatter(markdown: string): {
  frontmatter: string | null;
  body: string;
} {
  const match = FRONTMATTER_RE.exec(markdown);
  if (match === null) return { frontmatter: null, body: markdown };
  return { frontmatter: match[1] ?? "", body: markdown.slice(match[0].length) };
}

function preprocessMarkdown(
  source: string,
  normalizeLinks: boolean,
  normalizePromptBlockquotes: boolean,
): { frontmatter: string | null; body: string } {
  const linked = normalizeLinks
    ? normalizeLocalFileMarkdownLinks(source)
    : source;
  const bounded = normalizePromptBlockquotes
    ? normalizePromptBlockquoteBoundaries(linked)
    : linked;
  const split = splitFrontmatter(bounded);
  return {
    frontmatter: split.frontmatter,
    body: normalizeMathFences(split.body),
  };
}

function MarkdownFrontmatter({ source }: { source: string }) {
  const lines = source.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) return null;

  return (
    <div className="mb-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 border-l-2 border-border pl-3 text-xs leading-relaxed text-muted-foreground">
      {lines.map((line, index) => {
        const sep = line.indexOf(":");
        if (sep > 0 && !/^[\s-]/.test(line)) {
          return (
            <div key={index} className="contents">
              <span className="font-medium text-muted-foreground/70">
                {line.slice(0, sep).trim()}
              </span>
              <span className="min-w-0 break-words">
                {line.slice(sep + 1).trim()}
              </span>
            </div>
          );
        }
        return (
          <div
            key={index}
            className="col-span-2 whitespace-pre-wrap break-words text-muted-foreground/80"
          >
            {line}
          </div>
        );
      })}
    </div>
  );
}

interface ParseCacheEntry {
  chars: number;
  piece?: MarkdownPieceEntry;
  element?: ReactNode;
}

const PARSE_CACHE_MAX_ENTRIES = 500;
const PARSE_CACHE_MAX_CHARS = 4_000_000;
const parseCache = new Map<string, ParseCacheEntry>();
let parseCacheChars = 0;

function readParseCache(key: string): ParseCacheEntry | undefined {
  const entry = parseCache.get(key);
  if (entry === undefined) return undefined;
  parseCache.delete(key);
  parseCache.set(key, entry);
  return entry;
}

function writeParseCache(key: string, entry: ParseCacheEntry): void {
  if (entry.chars > PARSE_CACHE_MAX_CHARS / 2) return;
  const previous = parseCache.get(key);
  if (previous !== undefined) {
    parseCacheChars -= previous.chars;
    parseCache.delete(key);
  }
  parseCache.set(key, entry);
  parseCacheChars += entry.chars;
  while (
    parseCache.size > PARSE_CACHE_MAX_ENTRIES ||
    parseCacheChars > PARSE_CACHE_MAX_CHARS
  ) {
    const oldest = parseCache.entries().next().value;
    if (oldest === undefined) break;
    parseCache.delete(oldest[0]);
    parseCacheChars -= oldest[1].chars;
  }
}

interface ParseCacheKeyInputs {
  allowHtml: boolean;
  body: string;
  hasDirectiveSyntax: boolean;
  hasKatex: boolean;
  hasMessageDirectives: boolean;
  hasPluginFences: boolean;
  promptMentions?: PromptMentionIndex;
  hasThreadMentions: boolean;
  localFile: MarkdownLocalFileLinkRouting | undefined;
  localImage: MarkdownLocalImageRouting | undefined;
  mode: "incremental" | "regular";
  preserveSoftBreaks: boolean;
  urlTransform: UrlTransform | undefined;
}

function serializeAbs(r: MarkdownAbsoluteLocalFileLinkRouting): string {
  return r.kind === "contained" ? `c:${r.rootPath}` : r.kind;
}

function serializeRel(
  r: MarkdownRelativeLocalFileLinkRouting | undefined,
): string {
  return r === undefined ? "" : `${r.baseDir}\u0001${r.rootPath}`;
}

function buildParseCacheKey(opts: ParseCacheKeyInputs): string | null {
  if (opts.hasMessageDirectives || opts.urlTransform !== undefined) return null;
  if (opts.localImage !== undefined && opts.localImage.cacheKey === undefined) {
    return null;
  }
  const fileKey =
    opts.localFile === undefined
      ? ""
      : `${serializeAbs(opts.localFile.absoluteLinks)}\u0001${serializeRel(opts.localFile.relativeLinks)}`;
  const imageKey =
    opts.localImage === undefined
      ? ""
      : `${opts.localImage.cacheKey}\u0001${serializeAbs(opts.localImage.absolutePaths)}\u0001${serializeRel(opts.localImage.relativePaths)}`;
  const flags =
    (opts.allowHtml ? 1 : 0) |
    (opts.hasKatex ? 2 : 0) |
    (opts.preserveSoftBreaks ? 4 : 0) |
    (opts.hasThreadMentions ? 8 : 0) |
    (opts.promptMentions ? 16 : 0) |
    (opts.hasDirectiveSyntax ? 32 : 0) |
    (opts.hasPluginFences ? 64 : 0);
  const ranges = opts.promptMentions?.size
    ? Array.from(
        opts.promptMentions,
        ([start, mention]) => `${start}:${mention.serializedText.length}`,
      ).join(",")
    : "";
  return `${opts.mode}:${flags}:${ranges}\u0000${fileKey}\u0000${imageKey}\u0000${opts.body}`;
}

function resolveIncrementalMarkdown(
  cache: MarkdownPieceCache,
  config: MarkdownPieceRenderConfig,
  body: string,
  cacheKeyInputs: ParseCacheKeyInputs,
) {
  const isFreshMount = cache.entries.length === 0 && cache.resolved === null;
  const cacheKey = isFreshMount ? buildParseCacheKey(cacheKeyInputs) : null;
  let seeded = false;
  if (cacheKey !== null) {
    const cachedPiece = readParseCache(cacheKey)?.piece;
    if (cachedPiece !== undefined) {
      seeded = true;
      seedMarkdownPieceCache(cache, config, body, cachedPiece);
    }
  }
  const resolved = resolveMarkdownPieces(cache, config, body);
  if (
    !seeded &&
    cacheKey !== null &&
    resolved.mounts.length === 0 &&
    cache.entries.length === 1 &&
    cache.entries[0]?.source === body
  ) {
    writeParseCache(cacheKey, { chars: body.length, piece: cache.entries[0] });
  }
  return resolved;
}

function renderRegularMarkdown(
  config: MarkdownPieceRenderConfig,
  body: string,
  cacheKeyInputs: ParseCacheKeyInputs,
): { children: ReactNode; mounts: readonly MountedMessageDirective[] } {
  const cacheKey = buildParseCacheKey(cacheKeyInputs);
  if (cacheKey !== null) {
    const cached = readParseCache(cacheKey)?.element;
    if (cached !== undefined) {
      return { children: cached, mounts: EMPTY_MOUNTED_MESSAGE_DIRECTIVES };
    }
  }

  const mounts: MountedMessageDirective[] = [];
  const remarkPlugins: RemarkPlugins =
    config.messageDirectiveRegistry === null
      ? config.remarkPlugins
      : [
          ...config.remarkPlugins,
          [
            remarkMessageDirectives,
            {
              indexBase: 0,
              limit: MESSAGE_DIRECTIVE_MOUNT_LIMIT,
              mounts,
              registry: config.messageDirectiveRegistry,
            },
          ],
        ];
  const children = ReactMarkdown({
    children: body,
    components: config.components,
    rehypePlugins: config.rehypePlugins,
    remarkPlugins,
    urlTransform: config.urlTransform,
  });
  if (cacheKey !== null && mounts.length === 0) {
    writeParseCache(cacheKey, { chars: body.length, element: children });
  }
  return {
    children,
    mounts: mounts.length === 0 ? EMPTY_MOUNTED_MESSAGE_DIRECTIVES : mounts,
  };
}

function resolveRehypePlugins(
  allowHtml: boolean,
  rehypeKatex: RehypeKatex | null,
): RehypePlugins {
  const base = allowHtml ? HTML_REHYPE_PLUGINS : PLAIN_REHYPE_PLUGINS;
  return rehypeKatex === null ? base : [...base, rehypeKatex];
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

function bodyMayContainRegisteredDirective(
  body: string,
  registry: MessageDirectiveRegistry | null,
): boolean {
  if (registry === null || registry.size === 0 || !body.includes(":")) {
    return false;
  }
  for (const name of registry.keys()) {
    if (body.includes(`:${name}`)) return true;
  }
  return false;
}

function MarkdownPreviewComponent({
  allowHtml = false,
  className,
  content,
  sourcePrefix = "",
  imagePolicy = "render",
  incrementalBlocks = false,
  linkRouting,
  threadMentions,
  promptMentions,
  messageDirectives,
  pluginFences,
  urlTransform,
}: MarkdownPreviewProps) {
  const preferredTheme = usePreferredTheme();
  const [rewriteLocalhostLinks] = useRewriteLocalhostLinksPreference();
  const [expandedImage, setExpandedImage] = useState<ExpandedImage | null>(
    null,
  );
  const [pieceCache] = useState(createMarkdownPieceCache);

  const hasThreadMentions = threadMentions !== undefined;
  const hasPromptMentions = promptMentions !== undefined;
  const hasMessageDirectives = messageDirectives !== undefined;
  const hasPluginFences = pluginFences !== undefined;
  const usesIncrementalBlocks =
    incrementalBlocks && !allowHtml && !hasPromptMentions;
  const localFile = linkRouting?.localFile;
  const localImage = linkRouting?.localImage;
  const normalizeLinks = localFile !== undefined || localImage !== undefined;

  const imageSourceOffset = useMemo(
    () =>
      sourcePrefix
        ? preprocessMarkdown(sourcePrefix, normalizeLinks, false).body.length
        : 0,
    [sourcePrefix, normalizeLinks],
  );

  const { frontmatter, body, resolvedPromptMentions } = useMemo(() => {
    const normalize = (source: string) =>
      preprocessMarkdown(source, normalizeLinks, hasPromptMentions);
    const parsed = normalize(content);
    return {
      ...parsed,
      resolvedPromptMentions: promptMentions && {
        ...promptMentions,
        mentions: indexPromptMentions(
          content,
          promptMentions.mentions,
          parsed.body,
          () =>
            markdownNormalizationOffsets(
              content,
              normalizeLinks,
              hasPromptMentions,
            ),
          parsed.frontmatter === null
            ? 0
            : FRONTMATTER_RE.exec(content)?.[0].length,
        ),
      },
    };
  }, [content, normalizeLinks, hasPromptMentions, promptMentions]);

  const directiveRegistry = messageDirectives?.registry ?? null;
  const mayContainRegisteredDirective = bodyMayContainRegisteredDirective(
    body,
    directiveRegistry,
  );

  const components = getMarkdownComponents(
    hasThreadMentions,
    hasPromptMentions,
    hasMessageDirectives,
  );

  const runtimeContextValue = useMemo<RuntimeContextValue>(
    () => ({
      imagePolicy,
      imageSourceOffset,
      linkRouting,
      preferredTheme,
      rewriteLocalhostLinks,
      setExpandedImage,
      threadMentions,
      promptMentions: resolvedPromptMentions,
      messageDirectives,
      pluginFences,
    }),
    [
      imagePolicy,
      imageSourceOffset,
      linkRouting,
      preferredTheme,
      rewriteLocalhostLinks,
      threadMentions,
      resolvedPromptMentions,
      messageDirectives,
      pluginFences,
    ],
  );

  const preserveSoftBreaks =
    threadMentions?.preserveSoftBreaks === true || hasPromptMentions;

  const baseRemarkPlugins = useMemo((): RemarkPlugins => {
    const plugins: RemarkPlugins = [
      [remarkGfm, { singleTilde: false }],
      [remarkMath, { singleDollarTextMath: false }],
    ];
    if (preserveSoftBreaks) plugins.push(remarkLineBreaks);
    if (hasThreadMentions) plugins.push(remarkThreadMentions);
    if (resolvedPromptMentions && !allowHtml) {
      plugins.push([remarkPromptMentions, resolvedPromptMentions.mentions]);
    }
    if (hasMessageDirectives) plugins.push(remarkDirective);
    return plugins;
  }, [
    preserveSoftBreaks,
    allowHtml,
    hasThreadMentions,
    resolvedPromptMentions,
    hasMessageDirectives,
  ]);

  const resolvedUrlTransform = useMemo(
    () =>
      localFile || localImage
        ? createLocalAwareUrlTransform(localFile, localImage, urlTransform)
        : urlTransform,
    [localFile, localImage, urlTransform],
  );

  const rehypeKatex = useRehypeKatex(markdownMayContainMath(body));
  const rehypePlugins = useMemo(
    () => resolveRehypePlugins(allowHtml, rehypeKatex),
    [allowHtml, rehypeKatex],
  );

  const renderConfig = useMemo<MarkdownPieceRenderConfig>(
    () => ({
      components,
      hasPluginFences,
      messageDirectiveRegistry: directiveRegistry,
      rehypePlugins,
      remarkPlugins: baseRemarkPlugins,
      urlTransform: resolvedUrlTransform,
    }),
    [
      components,
      hasPluginFences,
      directiveRegistry,
      rehypePlugins,
      baseRemarkPlugins,
      resolvedUrlTransform,
    ],
  );

  const cacheKeyInputs: ParseCacheKeyInputs = {
    allowHtml,
    body,
    hasDirectiveSyntax: hasMessageDirectives,
    hasKatex: rehypeKatex !== null,
    hasMessageDirectives: mayContainRegisteredDirective,
    hasPluginFences,
    promptMentions: resolvedPromptMentions?.mentions,
    hasThreadMentions,
    localFile,
    localImage,
    mode: usesIncrementalBlocks ? "incremental" : "regular",
    preserveSoftBreaks,
    urlTransform,
  };

  const rendered = usesIncrementalBlocks
    ? resolveIncrementalMarkdown(pieceCache, renderConfig, body, cacheKeyInputs)
    : renderRegularMarkdown(renderConfig, body, cacheKeyInputs);

  const renderedMarkdown = rendered.children;
  const activeDirectiveMounts = rendered.mounts;

  const imageSources = expandedImage?.imageSources ?? [];
  const expandedIndex = expandedImage?.index ?? -1;
  const stepExpandedImage = (direction: "previous" | "next") => {
    if (expandedIndex === -1) return;
    const nextIndex = getWrappedImageIndex({
      currentIndex: expandedIndex,
      direction,
      itemCount: imageSources.length,
    });
    const nextUrl = imageSources[nextIndex];
    setExpandedImage(
      nextUrl === undefined
        ? null
        : { imageSources, index: nextIndex, url: nextUrl },
    );
  };

  return (
    <>
      <div
        data-markdown-preview=""
        className={cn(
          "max-w-none break-words text-sm leading-relaxed text-foreground",
          className,
        )}
      >
        {frontmatter !== null ? (
          <MarkdownFrontmatter source={frontmatter} />
        ) : null}
        <RuntimeContext.Provider value={runtimeContextValue}>
          <MessageDirectiveMountsContext.Provider value={activeDirectiveMounts}>
            {hasThreadMentions ? (
              <RawThreadMentionBatchProvider>
                {renderedMarkdown}
              </RawThreadMentionBatchProvider>
            ) : (
              renderedMarkdown
            )}
          </MessageDirectiveMountsContext.Provider>
        </RuntimeContext.Provider>
      </div>

      <ImageLightbox
        imageSrc={expandedImage?.url ?? null}
        imageAlt="Expanded image"
        title="Expanded image preview"
        hasMultipleImages={expandedIndex !== -1 && imageSources.length > 1}
        onPrevious={() => stepExpandedImage("previous")}
        onNext={() => stepExpandedImage("next")}
        onClose={() => setExpandedImage(null)}
      />
    </>
  );
}

export const MarkdownPreview = memo(
  MarkdownPreviewComponent,
  arePreviewPropsEqual,
);
MarkdownPreview.displayName = "MarkdownPreview";
