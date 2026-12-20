import {
  createElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  type Components,
  type Options,
  type UrlTransform,
} from "react-markdown";
import remarkGfm from "@/components/ui/markdown-gfm";

const HEADING_CLASS =
  "mb-1.5 mt-5 text-xs font-semibold uppercase tracking-wide text-subtle-foreground first:mt-0";

const STYLED_BLOCK_TAGS = {
  blockquote: "my-2 border-l-2 border-foreground/20 pl-3",
  code: "rounded bg-surface-recessed px-1 py-0.5 font-mono text-xs text-foreground",
  hr: "my-4 border-t border-border",
  li: "mb-1",
  ol: "mb-2 list-decimal pl-5",
  p: "mb-2 last:mb-0",
  pre: "my-2 overflow-x-auto rounded-md border border-border bg-surface-recessed p-3 font-mono text-xs text-foreground",
  ul: "mb-2 list-disc pl-5",
} as const;

const HEADING_TAG_MAP = {
  h1: "h3",
  h2: "h3",
  h3: "h3",
  h4: "h4",
  h5: "h4",
  h6: "h4",
} as const;

const ALLOWED_ELEMENTS = [
  "a",
  "br",
  "del",
  "em",
  "strong",
  ...Object.keys(STYLED_BLOCK_TAGS),
  ...Object.keys(HEADING_TAG_MAP),
];

const REMARK_PLUGINS: Options["remarkPlugins"] = [
  [remarkGfm, { singleTilde: false }],
];

function parseHttpsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

const httpsOnlyUrlTransform: UrlTransform = (url) => parseHttpsUrl(url) ?? "";

function HttpsAnchor({ children, href }: ComponentPropsWithoutRef<"a">) {
  const safeHref = parseHttpsUrl(href);
  if (safeHref === null) return <span>{children}</span>;
  return (
    <a
      className="break-words [overflow-wrap:anywhere] underline underline-offset-2 hover:text-foreground"
      href={safeHref}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
    </a>
  );
}

function buildMarkdownComponents(): Components {
  const components: Record<
    string,
    (props: { children?: ReactNode }) => ReactNode
  > = {
    a: HttpsAnchor as (props: { children?: ReactNode }) => ReactNode,
  };

  for (const [tag, className] of Object.entries(STYLED_BLOCK_TAGS)) {
    components[tag] =
      tag === "hr"
        ? () => createElement("hr", { className })
        : ({ children }) => createElement(tag, { className }, children);
  }

  for (const [sourceHeading, targetHeading] of Object.entries(
    HEADING_TAG_MAP,
  )) {
    components[sourceHeading] = ({ children }) =>
      createElement(targetHeading, { className: HEADING_CLASS }, children);
  }

  return components as Components;
}

const MARKDOWN_COMPONENTS = buildMarkdownComponents();

export function PluginOverviewMarkdown({ markdown }: { markdown: string }) {
  return (
    <div
      className="max-w-prose break-words text-sm leading-relaxed text-muted-foreground"
      data-plugin-overview=""
    >
      <ReactMarkdown
        allowedElements={ALLOWED_ELEMENTS}
        components={MARKDOWN_COMPONENTS}
        remarkPlugins={REMARK_PLUGINS}
        skipHtml
        unwrapDisallowed
        urlTransform={httpsOnlyUrlTransform}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
