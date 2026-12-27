// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Editor } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import {
  Table,
  TableCell,
  TableHeader,
  TableRow,
} from "@tiptap/extension-table";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TasksMarkdownEditor } from "./editor.js";
import { Markdown, type MarkdownStorageValue } from "./markdown.js";
import {
  decodeHtmlEntities,
  encodeMarkdownUrl,
  isSafeUrl,
  renderMarkdownToHtml,
} from "./markdown-parser.js";

function createTestEditor(
  content: string,
  extraOptions: Partial<Parameters<typeof Markdown.configure>[0]> = {},
) {
  const el = document.createElement("div");
  const editor = new Editor({
    element: el,
    content,
    extensions: [
      StarterKit,
      Image.configure({ inline: false }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Markdown.configure({ html: false, tightLists: true, ...extraOptions }),
    ],
  });
  const storage = (
    editor.storage as unknown as { markdown: MarkdownStorageValue }
  ).markdown;
  return { editor, storage };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("markdown-parser security and CommonMark/GFM parsing", () => {
  it("escapes all raw HTML tags, comments, and event handlers", () => {
    const vectors = [
      "<script>alert(1)</script>",
      '<img src="x" onerror="alert(1)">',
      "<svg onload=alert(1)></svg>",
      "<div><b>bold</b></div>",
      "<!-- hidden --> visible",
      '<a href="javascript:alert(1)">click</a>',
    ];
    for (const input of vectors) {
      const html = renderMarkdownToHtml(input);
      const doc = new window.DOMParser().parseFromString(
        `<body>${html}</body>`,
        "text/html",
      );
      expect(doc.body.querySelector("script, img, svg, div, b, a")).toBeNull();
      expect(doc.body.textContent).toContain(
        input.includes("visible") ? "visible" : input.slice(0, 6),
      );
    }
  });

  it("blocks dangerous URL schemes including entity and whitespace obfuscation", () => {
    const dangerous = [
      "[x](javascript:alert(1))",
      "![x](javascript:alert(1))",
      "[x](vbscript:msgbox(1))",
      "[x](file:///etc/passwd)",
      "[x](data:text/html,<script>alert(1)</script>)",
      "![x](data:image/svg+xml,<svg onload=alert(1)>)",
      "[x](&#106;avascript:alert(1))",
      "[x](java&#x0a;script:alert(1))",
      "[x](java\tscript:alert(1))",
      "[x](  JavaScript:alert(1))",
      "<javascript:alert(1)>",
    ];
    for (const md of dangerous) {
      const html = renderMarkdownToHtml(md);
      const body = new window.DOMParser().parseFromString(
        `<body>${html}</body>`,
        "text/html",
      ).body;
      expect(body.querySelector("a, img")).toBeNull();
    }

    expect(isSafeUrl("https://cloudroom.dev/docs")).toBe(true);
    expect(
      isSafeUrl(
        "/api/v1/plugins/tasks/http/attachments/download?attachmentId=01J123",
      ),
    ).toBe(true);
    expect(isSafeUrl("mailto:team@cloudroom.dev")).toBe(true);
    expect(isSafeUrl("java\nscript:alert(1)")).toBe(false);
    expect(isSafeUrl("data:image/svg+xml,<svg/>")).toBe(false);
  });

  it("strips data:image URLs through Tiptap Image allowBase64=false and Link isAllowedUri", () => {
    const imgCase = createTestEditor("![png](data:image/png;base64,AAAA)");
    expect(imgCase.editor.getHTML()).not.toContain("<img");
    expect(imgCase.storage.getMarkdown()).toBe("");
    imgCase.editor.destroy();

    const linkCase = createTestEditor("[link](data:image/png;base64,AAAA)");
    expect(linkCase.editor.getHTML()).not.toContain("<a ");
    expect(linkCase.storage.getMarkdown()).toBe("link");
    linkCase.editor.destroy();
  });

  it("decodes numeric and named HTML entities safely and replaces invalid code points", () => {
    expect(
      decodeHtmlEntities("&amp; &lt; &gt; &quot; &#65; &#x42; &mdash; &copy;"),
    ).toBe('& < > " A B — ©');
    expect(decodeHtmlEntities("&#0; &#xD800; &#x110000;")).toBe(
      "\uFFFD \uFFFD \uFFFD",
    );
    expect(decodeHtmlEntities("&unknownentity;")).toBe("&unknownentity;");
  });

  it("normalizes and percent-encodes URLs without double-encoding valid escapes", () => {
    expect(encodeMarkdownUrl("https://example.com/a b")).toBe(
      "https://example.com/a%20b",
    );
    expect(encodeMarkdownUrl("https://example.com/%20%ZZ")).toBe(
      "https://example.com/%20%25ZZ",
    );
    expect(encodeMarkdownUrl("https://example.com/[foo]")).toBe(
      "https://example.com/%5Bfoo%5D",
    );
    expect(encodeMarkdownUrl("https://münchen.de/path")).toBe(
      "https://xn--mnchen-3ya.de/path",
    );
    expect(encodeMarkdownUrl("https://münchen.de:80/docs")).toBe(
      "https://xn--mnchen-3ya.de:80/docs",
    );
    expect(encodeMarkdownUrl("http://münchen.de:8080/docs")).toBe(
      "http://xn--mnchen-3ya.de:8080/docs",
    );
  });

  it("preserves inline markup between ampersands and decodes common HTML4/HTML5 entities", () => {
    const html = renderMarkdownToHtml(
      "R&D **owner** &amp; &AMP; caf&eacute; &uuml; &alpha; &rarr; &rightarrow;",
    );
    expect(html).toBe(
      "<p>R&amp;D <strong>owner</strong> &amp; &amp; café ü α → →</p>",
    );
  });

  it("handles autolink decoded display text, empty ref destinations, rejected refs, and Unicode ref labels", () => {
    const autolinkHtml = renderMarkdownToHtml(
      "<https://example.com/a%2Fb%3Fc=caf%C3%A9> <https://xn--mnchen-3ya.de/docs>",
    );
    expect(autolinkHtml).toContain(
      '<a href="https://example.com/a%2Fb%3Fc=caf%C3%A9">https://example.com/a%2Fb%3Fc=café</a>',
    );
    expect(autolinkHtml).toContain(
      '<a href="https://xn--mnchen-3ya.de/docs">https://münchen.de/docs</a>',
    );

    // Oversized malformed punycode hostname must not throw RangeError
    const hugePuny = `<https://xn--${"a".repeat(200_000)}.example.com/>`;
    expect(() => renderMarkdownToHtml(hugePuny)).not.toThrow();

    // Rejected reference definition stays literal text instead of vanishing
    const rejected = renderMarkdownToHtml(
      "[bad]: javascript:alert(1)\n\n[bad]",
    );
    expect(rejected).toContain("[bad]: javascript:alert(1)");
    expect(rejected).not.toContain("<a ");

    // Empty angle-bracket reference destination, Unicode case-folding, and NBSP labels resolve
    const refsHtml = renderMarkdownToHtml(
      "[empty], [STRASSE], and [two\u00a0words]\n\n[empty]: <>\n[Straße]: https://example.com/de\n[two words]: https://example.com/sp",
    );
    expect(refsHtml).toContain('<a href="">empty</a>');
    expect(refsHtml).toContain('<a href="https://example.com/de">STRASSE</a>');
    expect(refsHtml).toContain(
      '<a href="https://example.com/sp">two\u00a0words</a>',
    );
  });

  it("recognizes one-column tables, terminates tables before code/lists, and avoids bad quote lazy continuation", () => {
    expect(renderMarkdownToHtml("| A |\n---\n| 1 |")).toContain(
      "<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>",
    );
    expect(renderMarkdownToHtml("| A |\n:---\n| 1 |")).toContain(
      '<th style="text-align:left">A</th>',
    );
    expect(renderMarkdownToHtml("Heading\n---")).toBe("<h2>Heading</h2>");
    // Delimiter below plain text without pipe in header is NOT a table
    expect(renderMarkdownToHtml("plain\n| --- |")).not.toContain("<table>");

    const afterTable = renderMarkdownToHtml(
      "| A | B |\n| --- | --- |\n| 1 | 2 |\n    code()\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n2. second\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n-",
    );
    expect(afterTable).toContain("</table><pre><code>code()</code></pre>");
    expect(afterTable).toContain('</table><ol start="2"><li>second</li></ol>');
    expect(afterTable).toContain("</table><ul><li></li></ul>");

    // Outside paragraphs must not be pulled lazily into a blockquote after a setext heading, table, or ref def
    expect(renderMarkdownToHtml("> Title\n> ===\noutside")).toBe(
      "<blockquote><h1>Title</h1></blockquote><p>outside</p>",
    );
    expect(
      renderMarkdownToHtml(
        "> | A | B |\n> | --- | --- |\n> | 1 | 2 |\noutside",
      ),
    ).toBe(
      "<blockquote><table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></blockquote><p>outside</p>",
    );
    expect(renderMarkdownToHtml("> [r]: https://example.com\noutside")).toBe(
      "<blockquote></blockquote><p>outside</p>",
    );
    // Lazy continuation lines cannot form Setext heading underlines (CommonMark §4.3)
    expect(renderMarkdownToHtml("  - item\n=======")).toBe(
      "<ul><li>item\n=======</li></ul>",
    );
    expect(renderMarkdownToHtml("> quote\n===")).toBe(
      "<blockquote><p>quote\n===</p></blockquote>",
    );
    // Shallower lazy `> ===` inside nested quote must not close the inner quote's paragraph early
    expect(renderMarkdownToHtml("> > hello\n> ===\nmore")).toBe(
      "<blockquote><blockquote><p>hello\n===\nmore</p></blockquote></blockquote>",
    );
  });

  it("preserves code span matching and continuation indentation", () => {
    expect(renderMarkdownToHtml("\\``&`")).toBe("<p>`<code>&amp;</code></p>");
    const md =
      "  Before selecting, run `room-cli environment providers --project <id>\n  --machine <id-or-name>` to inspect.";
    expect(renderMarkdownToHtml(md)).toBe(
      "<p>Before selecting, run <code>room-cli environment providers --project &lt;id&gt;   --machine &lt;id-or-name&gt;</code> to inspect.</p>",
    );
  });

  it("caps sparse table expansion and handles quadratic-bait inputs linearly across sizes", () => {
    // Sparse wide table: 500 cols x 250 single-char rows would expand to 125,000 padded cells without budget
    const cols = 500;
    const sparseHeader = `| ${Array.from({ length: cols }, (_, i) => `c${i}`).join(" | ")} |`;
    const sparseDelim = `| ${Array.from({ length: cols }, () => "---").join(" | ")} |`;
    const sparseRows = Array.from({ length: 250 }, () => "x").join("\n");
    const sparseTable = `${sparseHeader}\n${sparseDelim}\n${sparseRows}`;
    const tTable = performance.now();
    const sparseHtml = renderMarkdownToHtml(sparseTable);
    expect(performance.now() - tTable).toBeLessThan(1000);
    // Remaining rows beyond MAX_AUTOCOMPLETED_CELLS fall back instead of allocating unbounded <td>s
    const tdCount = (sparseHtml.match(/<td>/g) ?? []).length;
    expect(tdCount).toBeLessThanOrEqual(70_000);

    // Tables wider than MAX_TABLE_COLS fall back to plain text
    const tooWide = `| ${Array.from({ length: 1100 }, () => "a").join(" | ")} |\n| ${Array.from({ length: 1100 }, () => "---").join(" | ")} |`;
    expect(renderMarkdownToHtml(tooWide)).not.toContain("<table>");

    const payloads = [
      `a${"*".repeat(50_000)}`,
      `a${"_".repeat(50_000)}`,
      `a${"~".repeat(50_000)}`,
      `a${"`".repeat(50_000)}`,
      Array.from({ length: 2_000 }, (_, i) => "`".repeat(i + 1)).join("x"),
      "[a](".repeat(10_000),
      "<".repeat(50_000),
      "&".repeat(50_000),
      `${"[".repeat(20_000)}${"]".repeat(20_000)}\n\n[x]: https://example.com`,
      `[x](${"(".repeat(10_000)}${")".repeat(10_000)})`,
      `${"> ".repeat(200)}deep`,
      Array.from({ length: 200 }, (_, i) => `${"  ".repeat(i)}- item`).join(
        "\n",
      ),
    ];
    for (const payload of payloads) {
      const start = performance.now();
      const html = renderMarkdownToHtml(payload);
      expect(html.length).toBeGreaterThan(0);
      expect(performance.now() - start).toBeLessThan(2000);
    }

    // Check linear scaling across sizes (10x input must stay well below quadratic 100x growth)
    const measure = (s: string) => {
      const t0 = performance.now();
      renderMarkdownToHtml(s);
      return performance.now() - t0;
    };
    const scalingCases: Array<(n: number) => string> = [
      (n) => `${"*".repeat(n)}a${"*".repeat(n)}`,
      (n) => `${"[".repeat(n)}${"[a](b)".repeat(Math.floor(n / 2))}`,
      (n) => `${"![".repeat(n)}${"[a](b)".repeat(Math.floor(n / 2))}`,
      (n) => `${"*a ".repeat(n)}${"_b ".repeat(n)}${"c*".repeat(n)}`,
      (n) => "&".repeat(n),
      (n) => `${"[".repeat(n)}${"]".repeat(n)}\n\n[a]: https://example.com`,
    ];
    for (const makePayload of scalingCases) {
      const smallMs = Math.max(1, measure(makePayload(2_000)));
      const largeMs = measure(makePayload(20_000));
      expect(largeMs).toBeLessThan(Math.max(250, smallMs * 35));
    }
  });
});

describe("Tiptap Markdown extension round-trips and serialization", () => {
  it("round-trips headings, inline formatting, lists, code blocks, blockquotes, hr, and links", () => {
    const doc = [
      "# Heading 1",
      "",
      "## Heading 2",
      "",
      "**bold** *italic* ~~strike~~ `code` ***both*** and foo_bar_baz",
      "",
      '[Cloudroom](https://cloudroom.dev "IDE") and <https://example.org>',
      "",
      "- one",
      "- two",
      "  - nested",
      "",
      "1. first",
      "2. second",
      "",
      "> quote line",
      ">",
      "> > nested quote",
      "",
      "---",
      "",
      "```ts",
      "const ok = 1 < 2;",
      "```",
    ].join("\n");

    const { editor, storage } = createTestEditor(doc);
    const out = storage.getMarkdown();
    expect(out).toBe(doc);

    // Reload serialized output and verify idempotency
    editor.commands.setContent(out);
    expect(storage.getMarkdown()).toBe(doc);
    editor.destroy();
  });

  it("supports setext headings, reference links, autolinks, and tables interrupting paragraphs", () => {
    const input = [
      "Title",
      "=====",
      "",
      "See [docs][d] or <user@example.com>.",
      "| Name | Role |",
      "| :--- | ---: |",
      "| Ada | **Eng** |",
      "",
      '[d]: https://example.com/docs "Docs"',
    ].join("\n");

    const { editor, storage } = createTestEditor(input);
    const html = editor.getHTML();
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('href="mailto:user@example.com"');
    expect(html).toContain("<table");

    expect(storage.getMarkdown()).toBe(
      [
        "# Title",
        "",
        'See [docs](https://example.com/docs "Docs") or [user@example.com](mailto:user@example.com).',
        "",
        "| Name | Role |",
        "| --- | --- |",
        "| Ada | **Eng** |",
        "",
      ].join("\n"),
    );
    editor.destroy();
  });

  it("preserves escaped pipes in GFM table cells and uses longer fences for nested backticks", () => {
    const tableInput =
      "| Col \\| 1 | Col 2 |\n| --- | --- |\n| `a \\| b` | c |";
    const t = createTestEditor(tableInput);
    const serializedTable = t.storage.getMarkdown();
    expect(serializedTable).toBe(
      "| Col \\| 1 | Col 2 |\n| --- | --- |\n| `a \\| b` | c |\n",
    );
    t.editor.commands.setContent(serializedTable);
    expect(t.editor.getHTML()).toContain("<th><p>Col | 1</p></th>");
    expect(t.editor.getHTML()).toContain("<td><p><code>a | b</code></p></td>");
    t.editor.destroy();

    const fenceInput = "````md\n```ts\nconst x = 1;\n```\n````";
    const f = createTestEditor(fenceInput);
    const serializedFence = f.storage.getMarkdown();
    expect(serializedFence).toBe(fenceInput);
    f.editor.commands.setContent(serializedFence);
    expect(f.storage.getMarkdown()).toBe(fenceInput);
    f.editor.destroy();
  });

  it("extracts block images out of paragraphs and preserves attachment download URLs", () => {
    const attUrl =
      "/api/v1/plugins/tasks/http/attachments/download?attachmentId=01J00000000000000000000099";
    const { editor, storage } = createTestEditor(
      `Before ![screen.png](${attUrl}) after`,
    );
    expect(editor.getHTML()).toBe(
      `<p>Before</p><img src="${attUrl}" alt="screen.png"><p>after</p>`,
    );
    expect(storage.getMarkdown()).toContain(`![screen.png](${attUrl})`);
    editor.destroy();
  });

  it("supports inline insertContentAt and loose vs tight lists", () => {
    const { editor, storage } = createTestEditor("hello world");
    editor.commands.insertContentAt(7, "**bold** ");
    expect(storage.getMarkdown()).toBe("hello **bold** world");

    editor.commands.setContent("- a\n\n- b");
    expect(storage.getMarkdown()).toBe("- a\n\n- b");

    editor.commands.setContent("1. one\n2. two\n\n1) three\n2) four");
    expect(storage.getMarkdown()).toBe("1. one\n2. two\n\n\n1) three\n2) four");
    editor.destroy();
  });

  it("preserves pipe in table link titles/hrefs and multi-paragraph table cells on save", () => {
    const linkTitleTable =
      '| Link | Keep |\n| --- | --- |\n| [doc](https://example.com "a \\| b") | intact |';
    const t1 = createTestEditor(linkTitleTable);
    const saved1 = t1.storage.getMarkdown();
    expect(saved1).toContain('"a \\| b"');
    t1.editor.commands.setContent(saved1);
    expect(t1.editor.getHTML()).toContain("<td><p>intact</p></td>");
    expect(t1.editor.getHTML()).toContain('title="a | b"');
    t1.editor.destroy();

    // Multi-paragraph cell must serialize as a GFM table, never `[table]`
    const t2 = createTestEditor("| A | B |\n| --- | --- |\n| first | right |");
    t2.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "A" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "B" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "para 1" }],
                    },
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "para 2" }],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "keep me" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const saved2 = t2.storage.getMarkdown();
    expect(saved2).not.toContain("[table]");
    expect(saved2).toBe(
      "| A | B |\n| --- | --- |\n| para 1 para 2 | keep me |\n",
    );
    t2.editor.destroy();

    // Inline code with literal backslash+pipe and newline in link title must not split table cells or rows
    const t3 = createTestEditor("");
    t3.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Code" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Link" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Keep" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "a\\|b",
                          marks: [{ type: "code" }],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "ref",
                          marks: [
                            {
                              type: "link",
                              attrs: {
                                href: "https://example.com",
                                title: "line1\nline2",
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "neighbor" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const saved3 = t3.storage.getMarkdown();
    expect(saved3.trim().split("\n")).toHaveLength(3);
    expect(saved3).toContain("`a\\\\|b`");
    t3.editor.commands.setContent(saved3);
    const html3 = t3.editor.getHTML();
    expect(html3).toContain("<code>a\\|b</code>");
    expect(html3).toContain("<td><p>neighbor</p></td>");
    t3.editor.destroy();

    // Opening existing Markdown with `a\\|b` inside a table code span must preserve both cells (matching markdown-it)
    const importedMd = "| Code | Next |\n| --- | --- |\n| `a\\\\|b` | KEEP |";
    const importedHtml = renderMarkdownToHtml(importedMd);
    expect(importedHtml).toContain("<td><code>a\\|b</code></td>");
    expect(importedHtml).toContain("<td>KEEP</td>");
    const importedEd = createTestEditor(importedMd);
    expect(importedEd.editor.getHTML()).toContain("<code>a\\|b</code>");
    expect(importedEd.editor.getHTML()).toContain("<td><p>KEEP</p></td>");
    const resaved = importedEd.storage.getMarkdown();
    expect(resaved).toBe(
      "| Code | Next |\n| --- | --- |\n| `a\\\\|b` | KEEP |\n",
    );
    importedEd.editor.destroy();

    // Rowspan preserves column alignment so Price stays under Price
    const t4 = createTestEditor("");
    t4.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Product" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Price" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  attrs: { rowspan: 2 },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Widget" }],
                    },
                  ],
                },
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "$10" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "$20" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const saved4 = t4.storage.getMarkdown();
    expect(saved4).toBe(
      "| Product | Price |\n| --- | --- |\n| Widget | $10 |\n|  | $20 |\n",
    );
    t4.editor.destroy();
  });

  it("preserves literal entities, angle prompts, URL entities, paren-numbered text, and tricky code fences on round-trip", () => {
    const ed = createTestEditor("");
    ed.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "> prompt" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "&copy; and &#65;" }],
        },
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "query link",
              marks: [
                {
                  type: "link",
                  attrs: {
                    href: "https://example.com/?q=&copy;",
                    title: "title &copy;",
                  },
                },
              ],
            },
          ],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "1) literal item" }],
        },
        {
          type: "codeBlock",
          attrs: { language: "~a`b" },
          content: [{ type: "text", text: "const ok = true;" }],
        },
        {
          type: "paragraph",
          content: [{ type: "text", text: "after fence" }],
        },
      ],
    });
    const saved = ed.storage.getMarkdown();
    expect(saved).not.toContain("\\&gt;");
    expect(saved).toContain("&gt; prompt");
    expect(saved).toContain("\\&copy;");
    expect(saved).toContain("https://example.com/?q=\\&copy;");
    expect(saved).toContain("1\\) literal item");
    expect(saved).toContain("~~~ ~a`b\nconst ok = true;\n~~~");
    ed.editor.commands.setContent(saved);
    const html = ed.editor.getHTML();
    expect(html).toContain("<p>&gt; prompt</p>");
    expect(html).not.toContain("<blockquote>");
    expect(html).toContain("<p>&amp;copy; and &amp;#65;</p>");
    expect(html).toContain('href="https://example.com/?q=&amp;copy;"');
    expect(html).toContain("<p>1) literal item</p>");
    expect(html).toContain(
      '<code class="language-~a`b">const ok = true;</code>',
    );
    expect(html).toContain("<p>after fence</p>");
    ed.editor.destroy();
  });

  it("flattens lone CR in table titles and preserves overflow cells past table serializer limits", () => {
    // Lone \r in link title inside table must not split the Markdown table row
    const crEd = createTestEditor("");
    crEd.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "Link" }],
                    },
                  ],
                },
              ],
            },
            {
              type: "tableRow",
              content: [
                {
                  type: "tableCell",
                  content: [
                    {
                      type: "paragraph",
                      content: [
                        {
                          type: "text",
                          text: "go",
                          marks: [
                            {
                              type: "link",
                              attrs: {
                                href: "https://example.com",
                                title: "a\rb",
                              },
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const crSaved = crEd.storage.getMarkdown();
    expect(crSaved).not.toContain("\r");
    expect(crSaved.trim().split("\n")).toHaveLength(3);
    crEd.editor.destroy();

    // Table wider than 1024 columns preserves overflow cell content after the table
    const wideEd = createTestEditor("");
    wideEd.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { colspan: 1024 },
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "wide-head" }],
                    },
                  ],
                },
                {
                  type: "tableHeader",
                  content: [
                    {
                      type: "paragraph",
                      content: [{ type: "text", text: "overflow-col-1025" }],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const wideSaved = wideEd.storage.getMarkdown();
    expect(wideSaved).toContain("wide-head");
    expect(wideSaved).toContain("overflow-col-1025");
    wideEd.editor.destroy();

    // Table exceeding 100,000 serialized cells preserves trailing row content after the table
    const tallEd = createTestEditor("");
    const rows = [
      {
        type: "tableRow",
        content: [
          {
            type: "tableHeader",
            attrs: { colspan: 1000 },
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "H" }],
              },
            ],
          },
        ],
      },
      ...Array.from({ length: 100 }, (_v, idx) => ({
        type: "tableRow",
        content: [
          {
            type: "tableCell",
            content: [
              {
                type: "paragraph",
                content: [
                  {
                    type: "text",
                    text: idx === 99 ? "overflow-row-101" : `r${idx}`,
                  },
                ],
              },
            ],
          },
        ],
      })),
    ];
    tallEd.editor.commands.setContent({
      type: "doc",
      content: [{ type: "table", content: rows }],
    });
    const tallSaved = tallEd.storage.getMarkdown();
    expect(tallSaved).toContain("overflow-row-101");
    tallEd.editor.destroy();
  });

  it("preserves block images before headings, 0-indexed lists, inline code spaces, and trailing code block newlines", () => {
    // Block image followed by heading stays separated
    const imgHeading = createTestEditor(
      "![pic](https://example.com/a.png)\n\n## Next",
    );
    const savedImg = imgHeading.storage.getMarkdown();
    expect(savedImg).toBe("![pic](https://example.com/a.png)\n\n## Next");
    imgHeading.editor.commands.setContent(savedImg);
    expect(imgHeading.editor.getHTML()).toContain("<h2>Next</h2>");
    imgHeading.editor.destroy();

    // 0-indexed ordered list keeps start=0
    const zeroList = createTestEditor("0. zero\n1. one");
    expect(zeroList.storage.getMarkdown()).toBe("0. zero\n1. one");
    zeroList.editor.commands.setContent(zeroList.storage.getMarkdown());
    expect(zeroList.editor.getHTML()).toContain('start="0"');
    zeroList.editor.destroy();

    // Inline code with significant leading/trailing spaces serializes with CommonMark padding
    const spacedCode = createTestEditor("");
    spacedCode.editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: " foo ", marks: [{ type: "code" }] }],
        },
      ],
    });
    const savedCode = spacedCode.storage.getMarkdown();
    expect(savedCode).toBe("`  foo  `");
    expect(renderMarkdownToHtml(savedCode)).toBe("<p><code> foo </code></p>");
    spacedCode.editor.destroy();

    // Fenced code block with trailing newline round-trips
    const trailingNl = createTestEditor("```ts\nconst x = 1;\n\n```");
    const savedFence = trailingNl.storage.getMarkdown();
    expect(savedFence).toBe("```ts\nconst x = 1;\n\n```");
    trailingNl.editor.commands.setContent(savedFence);
    expect(trailingNl.storage.getMarkdown()).toBe("```ts\nconst x = 1;\n\n```");
    trailingNl.editor.destroy();
  });
});

describe("TasksMarkdownEditor React integration", () => {
  it("renders initial markdown, applies toolbar formatting, syncs external value, and uploads images", async () => {
    const onChange = vi.fn();
    const attUrl =
      "/api/v1/plugins/tasks/http/attachments/download?attachmentId=01J999";
    const onUploadFile = vi.fn().mockResolvedValue(attUrl);

    const { container, rerender } = render(
      <TasksMarkdownEditor
        value="Initial **bold** text"
        onChange={onChange}
        onUploadFile={onUploadFile}
      />,
    );

    expect(container.querySelector("strong")?.textContent).toBe("bold");

    // Click H2 toolbar button and verify onChange receives heading markdown
    fireEvent.click(screen.getByRole("button", { name: "H2" }));
    await waitFor(() => {
      expect(onChange).toHaveBeenCalled();
      const latest = onChange.mock.calls.at(-1)?.[0] as string;
      expect(latest.startsWith("## ")).toBe(true);
    });

    // External value update (switching task) replaces editor document
    rerender(
      <TasksMarkdownEditor
        value={"- item one\n- item two"}
        onChange={onChange}
        onUploadFile={onUploadFile}
      />,
    );
    await waitFor(() => {
      expect(container.querySelectorAll("li")).toHaveLength(2);
    });

    // Pasting an image file uploads it and inserts markdown image syntax
    const editorEl = container.querySelector(".ProseMirror")!;
    const file = new File([new Uint8Array([1, 2, 3])], "diagram.png", {
      type: "image/png",
    });
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: { files: [file], getData: () => "", types: ["Files"] },
    });
    editorEl.dispatchEvent(pasteEvent);
    await waitFor(() => {
      expect(onUploadFile).toHaveBeenCalledWith(file);
      const latest = onChange.mock.calls.at(-1)?.[0] as string;
      expect(latest).toContain(`![diagram.png](${attUrl})`);
    });
  });
});
