// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { highlightMarkdownCode } from "./markdown-code-highlight";
import { MarkdownPreview } from "./markdown-preview";
import { buildMarkdownPreviewLinkRouting } from "./markdown-message-link-routing";
import {
  MarkdownLocalFileContextMenuContext,
  type MarkdownLinkRouting,
} from "./markdown-link-routing";
import { buildMessageDirectiveRegistry } from "./markdown-message-directives";

const workspaceLinkRouting = {
  localFile: {
    absoluteLinks: {
      kind: "trusted-host",
    },
    relativeLinks: {
      baseDir: "/workspace",
      rootPath: "/workspace",
    },
    onOpenLink: vi.fn(() => true),
  },
} satisfies MarkdownLinkRouting;

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function requireElement(container: ParentNode, selector: string): Element {
  const element = container.querySelector(selector);
  if (element === null) {
    throw new Error(`Expected an element matching ${selector}`);
  }
  return element;
}

describe("MarkdownPreview", () => {
  it("keeps the starting number of an ordered list", () => {
    const { container } = render(
      <MarkdownPreview content={"> 2. What happens if debt is unpaid?"} />,
    );

    expect(container.querySelector("ol")?.getAttribute("start")).toBe("2");
  });

  it("widens the ordered list gutter for two-digit numbers", () => {
    const { container } = render(
      <MarkdownPreview
        content={"1. One\n\nText\n\n20. Twenty\n\nText\n\n9. Nine\n10. Ten"}
      />,
    );
    // The same width pads LTR items and becomes the margin of RTL items.
    const paddings = Array.from(container.querySelectorAll("ol"), (list) =>
      list.style.getPropertyValue("--md-list-gutter"),
    );

    expect(paddings).toEqual([
      "",
      "calc(1.25rem + 1ch)",
      "calc(1.25rem + 1ch)",
    ]);
  });

  it("lets text blocks pick their direction, and a list item or quote decides for its paragraphs", () => {
    const { container } = render(
      <MarkdownPreview
        content={
          "# כותרת\n\nשלום `x`\n\n- פריט\n\n  שני\n\n> ציטוט\n\n```ts\ny\n```"
        }
      />,
    );
    const dirOf = (selector: string) =>
      Array.from(container.querySelectorAll(selector), (el) =>
        el.getAttribute("dir"),
      );

    expect(dirOf("h1, li, blockquote")).toEqual(["auto", "auto", "auto"]);
    expect(dirOf("p")).toEqual(["auto", null, null, null]);
    expect(dirOf("code")).toEqual(["ltr", null]);
    expect(
      container.querySelector("pre")?.closest("[dir]")?.getAttribute("dir"),
    ).toBe("ltr");
  });

  it("HTML-escapes fenced code so it cannot inject markup", () => {
    const { container } = render(
      <MarkdownPreview
        content={'```ts\nconst html = "<script>alert(1)</script>";\n```'}
      />,
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("keeps highlighted code DOM until the code text changes", () => {
    const fence = "```ts\nconst a = 1;\n```";
    const view = render(<MarkdownPreview content={`${fence}\n\nPara one.`} />);
    const code = requireElement(view.container, "pre code");
    const line = requireElement(code, "span.sh__line");
    const observer = new MutationObserver(() => {});
    observer.observe(code, {
      characterData: true,
      childList: true,
      subtree: true,
    });

    view.rerender(
      <MarkdownPreview content={`${fence}\n\nPara one.\n\nPara two.`} />,
    );

    const mutations = observer.takeRecords();
    observer.disconnect();
    expect(view.container.textContent).toContain("Para two.");
    expect(mutations).toHaveLength(0);
    expect(line.isConnected).toBe(true);

    view.rerender(
      <MarkdownPreview
        content={"```ts\nconst a = 1;\nconst b = 2;\n```\n\nPara one."}
      />,
    );

    const expected = document.createElement("code");
    expected.innerHTML = highlightMarkdownCode({
      code: "const a = 1;\nconst b = 2;",
      language: "ts",
    });
    expect(requireElement(view.container, "pre code")).toBe(code);
    expect(code.innerHTML).toBe(expected.innerHTML);
    expect(code.querySelectorAll("span.sh__line")).toHaveLength(2);
  });

  it("links inline-code Markdown paths with a folder, not bare names", () => {
    render(
      <MarkdownPreview
        content="Read `README.md`, `docs/guide.markdown:4`, and `src/app.ts`."
        linkRouting={workspaceLinkRouting}
      />,
    );

    expect(screen.getByText("README.md").tagName).toBe("CODE");
    expect(
      screen
        .getByRole("link", { name: "docs/guide.markdown:4" })
        .getAttribute("href"),
    ).toBe("file:///workspace/docs/guide.markdown#L4");
    expect(screen.getByText("src/app.ts").tagName).toBe("CODE");
  });

  it("shows a context menu on local file links when the context provides items", () => {
    const openBuiltin = vi.fn();
    const openFinder = vi.fn();
    const openWithPlugin = vi.fn();
    render(
      <MarkdownLocalFileContextMenuContext.Provider
        value={(link) =>
          link.path.endsWith(".md")
            ? [
                {
                  id: "open-in",
                  items: [
                    {
                      id: "finder",
                      label: "Open in Finder",
                      onSelect: openFinder,
                    },
                  ],
                  label: "Open in",
                  type: "submenu",
                },
                {
                  id: "open-in-separator",
                  type: "separator",
                },
                {
                  id: "builtin",
                  label: "Open with built-in preview",
                  onSelect: openBuiltin,
                },
                {
                  id: "separator",
                  type: "separator",
                },
                {
                  id: "notes:editor",
                  label: "Open with Notes editor",
                  onSelect: openWithPlugin,
                },
              ]
            : null
        }
      >
        <MarkdownPreview
          content="See [notes](/workspace/notes/todo.md) and [app](/workspace/src/app.ts)."
          linkRouting={{
            localFile: {
              absoluteLinks: { kind: "trusted-host" },
              onOpenLink: vi.fn(() => true),
            },
          }}
        />
      </MarkdownLocalFileContextMenuContext.Provider>,
    );

    const link = screen.getByRole("link", { name: /notes/ });
    fireEvent.contextMenu(link);
    expect(screen.getByText("Open in")).not.toBeNull();
    fireEvent.click(screen.getByText("Open with Notes editor"));
    expect(openWithPlugin).toHaveBeenCalledTimes(1);
    expect(openFinder).not.toHaveBeenCalled();
    expect(openBuiltin).not.toHaveBeenCalled();

    fireEvent.contextMenu(screen.getByRole("link", { name: /app/ }));
    expect(screen.queryByText(/Open with/)).toBeNull();
  });

  it("opens angle-bracketed Windows paths and file URLs at the same file", () => {
    render(
      <MarkdownPreview
        content="[drive](<C:\repo\docs\schema.sql>) [url](<file:///C:\repo\docs\schema.sql>) <file:///C:\repo\docs\schema.sql>"
        linkRouting={workspaceLinkRouting}
      />,
    );

    const onOpenLink = workspaceLinkRouting.localFile.onOpenLink;
    for (const link of screen.getAllByRole("link")) {
      expect(fireEvent.click(link)).toBe(false);
      expect(onOpenLink).toHaveBeenLastCalledWith({
        path: "C:/repo/docs/schema.sql",
        lineRange: null,
      });
    }
    expect(onOpenLink).toHaveBeenCalledTimes(3);
  });

  it("routes folder links to the local file handler, not the app origin", () => {
    const getContextMenuItems = vi.fn(() => null);
    render(
      <MarkdownLocalFileContextMenuContext.Provider value={getContextMenuItems}>
        <MarkdownPreview
          content="[abs](/workspace/src/) [rel](docs/) [web](https://example.com/a/)"
          linkRouting={workspaceLinkRouting}
        />
      </MarkdownLocalFileContextMenuContext.Provider>,
    );

    const onOpenLink = workspaceLinkRouting.localFile.onOpenLink;
    for (const [name, path] of [
      ["abs", "/workspace/src"],
      ["rel", "/workspace/docs"],
    ] as const) {
      expect(fireEvent.click(screen.getByRole("link", { name }))).toBe(false);
      expect(onOpenLink).toHaveBeenLastCalledWith({
        folder: true,
        lineRange: null,
        path,
      });
    }
    fireEvent.click(screen.getByRole("link", { name: "web" }));
    expect(onOpenLink).toHaveBeenCalledTimes(2);
    expect(getContextMenuItems).not.toHaveBeenCalled();
  });

  it("keeps unopened source links off the app's own origin (#3196)", () => {
    const onOpenLocalFileLink = vi.fn(() => false);
    render(
      <MarkdownPreview
        content="[abs](/project/app/address.rb:446) [rel](app/address.rb:446) [web](https://example.com/a) [note](#note)"
        linkRouting={{ onOpenLink: () => false }}
      />,
    );
    // A file preview opens links inside its root only, and none while it has no root.
    for (const [content, rootPath] of [
      [
        "[routed](/workspace/app/address.rb:446) [secret](/Users/x/.env)",
        "/workspace",
      ],
      ["[rootless](/workspace/app/address.rb:12) `docs/plan.md`", null],
    ] as const) {
      render(
        <MarkdownPreview
          content={content}
          linkRouting={buildMarkdownPreviewLinkRouting({
            baseDir: rootPath ?? undefined,
            onOpenLink: () => false,
            onOpenLocalFileLink,
            rootPath,
          })}
        />,
      );
    }
    expect(
      screen.getByRole("link", { name: "rootless" }).getAttribute("href"),
    ).toBe("/workspace/app/address.rb:12");
    expect(screen.getByText("docs/plan.md").tagName).toBe("CODE");

    for (const name of ["abs", "rel", "routed", "secret", "rootless"]) {
      const link = screen.getByRole("link", { name });
      expect(fireEvent.click(link)).toBe(false);
      expect(
        fireEvent(
          link,
          new MouseEvent("auxclick", {
            button: 1,
            bubbles: true,
            cancelable: true,
          }),
        ),
      ).toBe(false);
    }
    expect(onOpenLocalFileLink).toHaveBeenCalledOnce();
    expect(onOpenLocalFileLink).toHaveBeenCalledWith({
      lineRange: { endLineNumber: 446, startLineNumber: 446 },
      path: "/workspace/app/address.rb",
    });
    expect(fireEvent.click(screen.getByRole("link", { name: "web" }))).toBe(
      true,
    );
    expect(fireEvent.click(screen.getByRole("link", { name: "note" }))).toBe(
      true,
    );
  });

  it("leaves inline-code Markdown paths as code without local file routing", () => {
    render(<MarkdownPreview content="Read `README.md`." />);

    expect(screen.queryByRole("link", { name: "README.md" })).toBeNull();
    expect(screen.getByText("README.md").tagName).toBe("CODE");
  });

  it("routes local Markdown images through the configured content resolver", () => {
    const resolveSrc = vi.fn(
      ({ path }: { path: string }) =>
        `/api/files/content?path=${encodeURIComponent(path)}`,
    );
    const { container } = render(
      <MarkdownPreview
        content={[
          "![absolute](/workspace/generated.png)",
          "![relative](art/chart.png)",
          "![remote](https://example.com/image.png)",
        ].join("\n\n")}
        linkRouting={{
          localImage: {
            absolutePaths: { kind: "trusted-host" },
            relativePaths: {
              baseDir: "/workspace",
              rootPath: "/workspace",
            },
            resolveSrc,
          },
        }}
      />,
    );

    expect(
      container.querySelector('img[alt="absolute"]')?.getAttribute("src"),
    ).toBe("/api/files/content?path=%2Fworkspace%2Fgenerated.png");
    expect(
      container.querySelector('img[alt="relative"]')?.getAttribute("src"),
    ).toBe("/api/files/content?path=%2Fworkspace%2Fart%2Fchart.png");
    expect(
      container.querySelector('img[alt="remote"]')?.getAttribute("src"),
    ).toBe("https://example.com/image.png");
    expect(resolveSrc).toHaveBeenCalledTimes(2);
  });

  it("keeps absolute app-origin URLs on the app-route path", () => {
    const onOpenLink = vi.fn(() => true);
    const href = `${window.location.origin}/threads/thr_localhost`;

    render(
      <MarkdownPreview
        content={`Open [local thread](${href}).`}
        linkRouting={{ onOpenLink }}
      />,
    );

    fireEvent.click(screen.getByRole("link", { name: "local thread" }));

    expect(onOpenLink).not.toHaveBeenCalled();
    expect(
      screen.getByRole("link", { name: "local thread" }).getAttribute("href"),
    ).toBe(href);
  });

  it("rewrites localhost link hrefs without changing the visible text", () => {
    const displayedText = "http://127.0.0.1:5173";

    render(
      <MarkdownPreview
        content={`Open [${displayedText}](http://127.0.0.1:5173/demo).`}
      />,
    );

    const link = screen.getByRole("link", { name: displayedText });
    expect(link.getAttribute("href")).toBe(
      `${window.location.protocol}//${window.location.hostname}:5173/demo`,
    );
  });

  it("renders inline LaTeX math with KaTeX", async () => {
    const { container } = render(
      <MarkdownPreview content={"Mass-energy is $$E = mc^2$$ exactly."} />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    expect(container.querySelector(".katex-display")).toBeNull();
  });

  it("leaves single-dollar spans as literal text", () => {
    const { container } = render(
      <MarkdownPreview
        content={"It went from $5 to $10 last week, so $x$ stays literal."}
      />,
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(container.textContent).toContain("$5 to $10");
    expect(container.textContent).toContain("$x$");
  });

  it("needs double tildes for strikethrough, so pasted shell prompts stay literal", () => {
    const { container } = render(
      <MarkdownPreview content={"[~] $ pwd\n/example\n[~] $ ls ~~removed~~"} />,
    );

    expect(
      Array.from(container.querySelectorAll("del"), (del) => del.textContent),
    ).toEqual(["removed"]);
    expect(container.textContent).toContain("[~] $ pwd\n/example\n[~] $ ls");
  });

  it("renders display LaTeX math blocks with KaTeX", async () => {
    const { container } = render(
      <MarkdownPreview content={"$$\n\\frac{1}{2} + \\frac{1}{2} = 1\n$$"} />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex-display")).not.toBeNull(),
    );
  });

  it("leaves escaped dollar amounts as literal text", () => {
    const { container } = render(
      <MarkdownPreview content={"It went from \\$5 to \\$10 last week."} />,
    );

    expect(container.querySelector(".katex")).toBeNull();
    expect(container.textContent).toContain("$5");
    expect(container.textContent).toContain("$10");
  });

  it("renders math while still sanitizing untrusted HTML when allowHtml is set", async () => {
    const { container } = render(
      <MarkdownPreview
        allowHtml
        content={"$$a^2 + b^2 = c^2$$\n\n<script>alert(1)</script>"}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex")).not.toBeNull(),
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.textContent).not.toContain("alert(1)");
  });

  it("contains invalid TeX instead of throwing", async () => {
    const { container } = render(
      <MarkdownPreview content={"Broken: $$\\frac{1}{$$ keeps rendering."} />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex-error")).not.toBeNull(),
    );
    expect(container.textContent).toContain("keeps rendering.");
  });

  it("closes a display math block whose `$$` delimiters are glued to the TeX (#1778)", async () => {
    const { container } = render(
      <MarkdownPreview
        content={[
          "Before the formula.",
          "",
          "$$T_{\\text{appearance}\\rightarrow\\text{chunk}}",
          "\\approx73\\text{--}146\\text{ ms}$$",
          "",
          "## Content after the formula",
          "",
          "- This should remain a list item.",
          "- [This should remain a link](https://example.com).",
        ].join("\n")}
      />,
    );

    await waitFor(() =>
      expect(container.querySelector(".katex-display")).not.toBeNull(),
    );
    expect(container.querySelector(".katex-error")).toBeNull();
    expect(
      container.querySelector(".katex-display annotation")?.textContent,
    ).toContain("appearance");
    expect(container.querySelector("h2")?.textContent).toBe(
      "Content after the formula",
    );
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(
      container.querySelector('a[href="https://example.com"]')?.textContent,
    ).toBe("This should remain a link");
  });

  it("does not leak hast node attributes onto rendered anchor elements", () => {
    render(<MarkdownPreview content="Read [docs](https://example.com)." />);

    const link = screen.getByRole("link", { name: "docs" });
    expect(link.hasAttribute("node")).toBe(false);
  });

  it("resolves case-insensitive prefers-color-scheme <source> media and omits <source> in alt-text mode", () => {
    const html =
      '<picture><source media="(prefers-color-scheme: DARK)" srcset="dark.png" /><source media="(prefers-color-scheme: LIGHT)" srcset="light.png" /><img src="fallback.png" alt="Diagram" /></picture>';
    const { container, rerender } = render(
      <MarkdownPreview allowHtml content={html} />,
    );

    const sources = Array.from(container.querySelectorAll("source"));
    expect(sources).toHaveLength(2);
    expect(sources.map((s) => s.getAttribute("media"))).toEqual([
      "not all",
      "all",
    ]);

    rerender(
      <MarkdownPreview allowHtml content={html} imagePolicy="alt-text" />,
    );
    expect(container.querySelectorAll("source")).toHaveLength(0);
    expect(
      container.querySelector("[data-markdown-image-fallback]")?.textContent,
    ).toBe("[Image: Diagram]");
  });

  it("renders CRLF YAML frontmatter as key/value rows above the body", () => {
    const { container } = render(
      <MarkdownPreview
        content={"---\r\ntitle: Spec\r\n- item\r\n---\r\n\r\nBody text."}
      />,
    );

    expect(container.textContent).toContain("title");
    expect(container.textContent).toContain("Spec");
    expect(container.textContent).toContain("- item");
    expect(container.querySelector("p")?.textContent).toBe("Body text.");
    expect(container.querySelector("hr")).toBeNull();
  });

  it("expands a table into a dialog titled by the preceding heading", () => {
    render(
      <MarkdownPreview
        content={
          "## Benchmarks\n\n| Name | Score |\n| --- | --- |\n| A | 10 |\n| B | 20 |"
        }
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Expand table" }));
    const dialog = screen.getByRole("dialog", { name: "Benchmarks" });
    expect(dialog.textContent).toContain("2 rows · 2 columns");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("re-renders when localImage.cacheKey changes with the same resolveSrc reference", () => {
    let prefix = "/v1";
    const resolveSrc = vi.fn(
      ({ path }: { path: string }) => `${prefix}${path}`,
    );
    const makeRouting = (cacheKey: string): MarkdownLinkRouting => ({
      localImage: {
        absolutePaths: { kind: "trusted-host" },
        cacheKey,
        resolveSrc,
      },
    });
    const { container, rerender } = render(
      <MarkdownPreview
        content="![chart](/workspace/chart.png)"
        linkRouting={makeRouting("thr_a")}
      />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/v1/workspace/chart.png",
    );

    prefix = "/v2";
    rerender(
      <MarkdownPreview
        content="![chart](/workspace/chart.png)"
        linkRouting={makeRouting("thr_b")}
      />,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/v2/workspace/chart.png",
    );
  });

  it("re-evaluates uncacheable custom urlTransform and unkeyed localImage resolvers on rerender", () => {
    let base = "/a";
    const urlTransform = (url: string) => `${base}${url}`;
    const view = render(
      <MarkdownPreview
        className="first"
        content="[docs](/docs.md)"
        urlTransform={urlTransform}
      />,
    );
    expect(
      screen.getByRole("link", { name: "docs" }).getAttribute("href"),
    ).toBe("/a/docs.md");

    base = "/b";
    view.rerender(
      <MarkdownPreview
        className="second"
        content="[docs](/docs.md)"
        urlTransform={urlTransform}
      />,
    );
    expect(
      screen.getByRole("link", { name: "docs" }).getAttribute("href"),
    ).toBe("/b/docs.md");

    let imgPrefix = "/img-a";
    const resolveSrc = ({ path }: { path: string }) => `${imgPrefix}${path}`;
    const unkeyedRouting: MarkdownLinkRouting = {
      localImage: {
        absolutePaths: { kind: "trusted-host" },
        resolveSrc,
      },
    };
    const imageView = render(
      <MarkdownPreview
        className="first"
        content="![plot](/workspace/plot.png)"
        linkRouting={unkeyedRouting}
      />,
    );
    expect(imageView.container.querySelector("img")?.getAttribute("src")).toBe(
      "/img-a/workspace/plot.png",
    );

    imgPrefix = "/img-b";
    imageView.rerender(
      <MarkdownPreview
        className="second"
        content="![plot](/workspace/plot.png)"
        linkRouting={unkeyedRouting}
      />,
    );
    expect(imageView.container.querySelector("img")?.getAttribute("src")).toBe(
      "/img-b/workspace/plot.png",
    );
  });

  it("keeps an expanded table open when toggling messageDirectives on an uncached preview", () => {
    const content = "## Metrics\n\n| Key | Val |\n| --- | --- |\n| a | 1 |";
    const urlTransform = (url: string) => url;
    const messageDirectives = {
      registry: buildMessageDirectiveRegistry([]),
      message: {
        id: "msg_1",
        threadId: "thr_1",
        turnId: "turn_1",
        projectId: null,
      },
      openWorkspaceFile: null,
      openThreadPanel: null,
    };

    const view = render(
      <MarkdownPreview content={content} urlTransform={urlTransform} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand table" }));
    expect(screen.getByRole("dialog", { name: "Metrics" })).not.toBeNull();

    view.rerender(
      <MarkdownPreview
        content={content}
        messageDirectives={messageDirectives}
        urlTransform={urlTransform}
      />,
    );
    expect(screen.getByRole("dialog", { name: "Metrics" })).not.toBeNull();

    view.rerender(
      <MarkdownPreview content={content} urlTransform={urlTransform} />,
    );
    expect(screen.getByRole("dialog", { name: "Metrics" })).not.toBeNull();
  });
});
