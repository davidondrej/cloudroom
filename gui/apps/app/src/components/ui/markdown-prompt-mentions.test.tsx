// @vitest-environment jsdom

import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryRouter } from "react-router";
import type {
  PromptMentionResource,
  PromptTextMention,
} from "@cloudroom/domain";
import type { TimelineTitleLink } from "@cloudroom/thread-view";
import { RouteNavigationProvider } from "@/components/ui/app-route-anchor";
import { MarkdownPreview } from "@/components/ui/markdown-preview";
import { setPreferredTheme } from "@/hooks/useTheme";

function markdownTree(node: ReactNode) {
  return (
    <MemoryRouter>
      <RouteNavigationProvider>{node}</RouteNavigationProvider>
    </MemoryRouter>
  );
}

function renderMarkdown(node: ReactNode) {
  return render(markdownTree(node));
}

function resolveThreadLink(link: TimelineTitleLink): string | null {
  return link.kind === "thread"
    ? `/projects/proj_demo/threads/${link.threadId}`
    : null;
}

const THREAD_RESOURCE: PromptMentionResource = {
  kind: "thread",
  threadId: "thr_child",
  projectId: "proj_demo",
  label: "Rebuild comments",
};

const PATH_RESOURCE: PromptMentionResource = {
  kind: "path",
  source: "workspace",
  entryKind: "file",
  path: "src/foo_bar.ts",
  label: "foo_bar.ts",
};

const COMMAND_RESOURCE: PromptMentionResource = {
  kind: "command",
  trigger: "/",
  name: "deploy",
  source: "command",
  origin: "user",
  label: "deploy",
  argumentHint: null,
};

function mentionAt(
  text: string,
  token: string,
  resource: PromptMentionResource,
): PromptTextMention {
  const start = text.indexOf(token);
  if (start < 0) {
    throw new Error(`token ${token} not found in ${text}`);
  }
  return { start, end: start + token.length, resource };
}

afterEach(() => {
  cleanup();
  setPreferredTheme("system");
});

describe("MarkdownPreview prompt mentions", () => {
  it("keeps thread links and line breaks inside standalone XML tags", () => {
    const text = "<great>\n@thread:thr_child \n@thread:thr_next \n\n</great>";
    const { container } = renderMarkdown(
      <MarkdownPreview
        content={text}
        promptMentions={{
          mentions: [
            mentionAt(text, "@thread:thr_child", THREAD_RESOURCE),
            mentionAt(text, "@thread:thr_next", {
              ...THREAD_RESOURCE,
              threadId: "thr_next",
              label: "Next",
            }),
          ],
          resolveLinkHref: resolveThreadLink,
        }}
      />,
    );

    expect(
      Array.from(container.querySelectorAll("p"), (p) => p.textContent),
    ).toEqual(["<great>", "Rebuild comments\nNext", "</great>"]);
    expect(
      screen.getByRole("link", { name: "Next" }).getAttribute("href"),
    ).toBe("/projects/proj_demo/threads/thr_next");
    const pill = screen.getByText("Rebuild comments").closest("a");
    expect(pill).not.toBeNull();
    expect(pill?.getAttribute("href")).toBe(
      "/projects/proj_demo/threads/thr_child",
    );
  });

  it("renders a file/path mention as an interactive pill (kept whole)", () => {
    const text = "Open @src/foo_bar.ts please.";
    renderMarkdown(
      <MarkdownPreview
        content={text}
        promptMentions={{
          mentions: [mentionAt(text, "@src/foo_bar.ts", PATH_RESOURCE)],
          resolveLinkHref: resolveThreadLink,
          resolveMentionLink: () => () => {},
        }}
      />,
    );

    const labels = screen.getAllByText("foo_bar.ts");
    expect(labels).toHaveLength(1);
    expect(labels[0]?.closest("button")).not.toBeNull();
  });

  it("renders commands as pills in prose and keeps the original text in code", () => {
    const text = "Run /deploy or `/deploy`\n\n```\n/deploy\n```";
    const { container } = renderMarkdown(
      <MarkdownPreview
        content={text}
        promptMentions={{
          mentions: Array.from(text.matchAll(/\/deploy/g), (match) => ({
            start: match.index,
            end: match.index + match[0].length,
            resource: COMMAND_RESOURCE,
          })),
          resolveLinkHref: resolveThreadLink,
        }}
      />,
    );

    expect(screen.getByText("deploy")).toBeTruthy();
    expect(
      Array.from(container.querySelectorAll("code"), (node) =>
        node.textContent?.trim(),
      ),
    ).toEqual(["/deploy", "/deploy"]);
  });

  it("turns a single newline into a hard break", () => {
    const { container } = renderMarkdown(
      <MarkdownPreview
        content={"first line\nsecond line"}
        promptMentions={{ mentions: [], resolveLinkHref: resolveThreadLink }}
      />,
    );

    expect(container.querySelector("br")).not.toBeNull();
  });

  it("keeps the correct occurrence tagged in otherwise identical messages", () => {
    const token = "/deploy";
    const text = `${token} and ${token}`;
    const { container } = renderMarkdown(
      <>
        {[0, text.lastIndexOf(token)].map((start) => (
          <MarkdownPreview
            key={start}
            content={text}
            promptMentions={{
              mentions: [
                {
                  start,
                  end: start + token.length,
                  resource: COMMAND_RESOURCE,
                },
              ],
            }}
          />
        ))}
      </>,
    );
    expect(
      Array.from(container.querySelectorAll("p"), (p) => p.textContent),
    ).toEqual(["deploy and /deploy", "/deploy and deploy"]);
  });

  it("keeps the saved occurrence after frontmatter and thematic breaks", () => {
    const part = "---\n> q\n/deploy";
    const text = `---\na: 1\n---\n${part}\n---\n${part}`;
    const start = text.lastIndexOf("/deploy");
    const { container } = renderMarkdown(
      <MarkdownPreview
        content={text}
        promptMentions={{
          mentions: [{ start, end: text.length, resource: COMMAND_RESOURCE }],
          resolveLinkHref: resolveThreadLink,
        }}
      />,
    );

    expect(
      Array.from(
        container.querySelectorAll("p,h2"),
        (node) => node.textContent,
      ).filter((text) => text.includes("deploy")),
    ).toEqual(["/deploy", "deploy"]);
  });

  it("does not move saved occurrences across repaired math fences", () => {
    const text = `$$${" ".repeat(21)}\n/first\n$$\n> q\n/deploy\n$$\nx\n$$\n> q\n/deploy`;
    const first = mentionAt(text, "/first", {
      ...COMMAND_RESOURCE,
      name: "first",
      label: "first",
    });
    const deployStart = text.indexOf("/deploy");
    const { container } = renderMarkdown(
      <MarkdownPreview
        content={text}
        promptMentions={{
          mentions: [
            first,
            {
              start: deployStart,
              end: deployStart + "/deploy".length,
              resource: COMMAND_RESOURCE,
            },
          ],
          resolveLinkHref: resolveThreadLink,
        }}
      />,
    );

    expect(container.textContent).toContain("/first");
    expect(screen.getByText("deploy")).toBeTruthy();
    expect(container.textContent).toContain("/deploy");
  });
});
