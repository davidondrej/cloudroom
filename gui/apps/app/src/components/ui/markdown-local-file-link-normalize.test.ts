import { describe, expect, it } from "vitest";
import { normalizeLocalFileMarkdownLinks } from "./markdown-local-file-link-normalize.js";

describe("normalizeLocalFileMarkdownLinks", () => {
  it("wraps absolute local link destinations that contain literal spaces", () => {
    const content = [
      "[Candidate Changelog \u2014 Since 0.9.1](",
      "/Users/brsbl/Moss/Notes/Agent Workspaces/bb Workspace/workstreams/",
      "moss-skills-distribution-discovery/",
      "Candidate%20Changelog%20%E2%80%94%20Since%200.9.1/",
      "Candidate%20Changelog%20%E2%80%94%20Since%200.9.1.md)",
    ].join("");

    expect(normalizeLocalFileMarkdownLinks(content)).toBe(
      [
        "[Candidate Changelog \u2014 Since 0.9.1](",
        "</Users/brsbl/Moss/Notes/Agent Workspaces/bb Workspace/workstreams/",
        "moss-skills-distribution-discovery/",
        "Candidate%20Changelog%20%E2%80%94%20Since%200.9.1/",
        "Candidate%20Changelog%20%E2%80%94%20Since%200.9.1.md>)",
      ].join(""),
    );
  });

  it("leaves already valid and non-local markdown links alone", () => {
    expect(
      normalizeLocalFileMarkdownLinks("[file](/workspace/src/app.ts)"),
    ).toBe("[file](/workspace/src/app.ts)");
    expect(
      normalizeLocalFileMarkdownLinks('[file](/workspace/src/app.ts "Title")'),
    ).toBe('[file](/workspace/src/app.ts "Title")');
    expect(
      normalizeLocalFileMarkdownLinks("[docs](https://example.test/a b)"),
    ).toBe("[docs](https://example.test/a b)");
    expect(
      normalizeLocalFileMarkdownLinks("[file](</workspace/path with/app.ts>)"),
    ).toBe("[file](</workspace/path with/app.ts>)");
  });

  it("preserves link titles when wrapping local destinations with literal spaces", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        '[file](/Users/me/My Notes/app.md "Double title")',
      ),
    ).toBe('[file](</Users/me/My Notes/app.md> "Double title")');
    expect(
      normalizeLocalFileMarkdownLinks(
        "[file](/Users/me/My Notes/app.md 'Single title')",
      ),
    ).toBe("[file](</Users/me/My Notes/app.md> 'Single title')");
    expect(
      normalizeLocalFileMarkdownLinks(
        "[file](/Users/me/My Notes/app.md (Parenthesized title))",
      ),
    ).toBe("[file](</Users/me/My Notes/app.md> (Parenthesized title))");
  });

  it("does not absorb malformed quoted titles into local destinations", () => {
    const content = '[a](/Users/me/My Notes/x.md "evil) [b](/foo/bar")';

    expect(normalizeLocalFileMarkdownLinks(content)).toBe(content);
  });

  it("unescapes markdown destination punctuation before wrapping", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        String.raw`[a](/Users/me/foo bar\)/x.md)`,
      ),
    ).toBe("[a](</Users/me/foo bar)/x.md>)");
  });

  it("wraps local file destinations with section fragments", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[file](/Users/me/My Notes/app.md#section)",
      ),
    ).toBe("[file](</Users/me/My Notes/app.md#section>)");
  });

  it("does not rewrite code spans or fenced code blocks", () => {
    const content = [
      "`[inline](/Users/me/Agent Workspaces/file.md)`",
      "",
      "```md",
      "[code](/Users/me/Agent Workspaces/file.md)",
      "```",
      "",
      "[real](/Users/me/Agent Workspaces/file.md)",
    ].join("\n");

    expect(normalizeLocalFileMarkdownLinks(content)).toBe(
      [
        "`[inline](/Users/me/Agent Workspaces/file.md)`",
        "",
        "```md",
        "[code](/Users/me/Agent Workspaces/file.md)",
        "```",
        "",
        "[real](</Users/me/Agent Workspaces/file.md>)",
      ].join("\n"),
    );
  });

  it("does not rewrite indented code blocks", () => {
    const content = [
      "Paragraph.",
      "",
      "    [code](/Users/me/Agent Workspaces/file.md)",
      "",
      "[real](/Users/me/Agent Workspaces/file.md)",
    ].join("\n");

    expect(normalizeLocalFileMarkdownLinks(content)).toBe(
      [
        "Paragraph.",
        "",
        "    [code](/Users/me/Agent Workspaces/file.md)",
        "",
        "[real](</Users/me/Agent Workspaces/file.md>)",
      ].join("\n"),
    );
  });

  it("turns Windows drive destinations into forward-slash paths Markdown keeps intact", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[config](C:\\src\\repo\\.config\\app.json) and [doc](C:/src/repo/README.md:12)",
      ),
    ).toBe(
      "[config](<C:/src/repo/.config/app.json>) and [doc](<C:/src/repo/README.md:12>)",
    );
  });

  it("keeps parentheses that follow a Windows path separator in the destination", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[draft](C:\\docs\\(draft).md) then [old]( C:\\docs\\(old)\\notes.md) end",
      ),
    ).toBe(
      "[draft](<C:/docs/(draft).md>) then [old]( <C:/docs/(old)/notes.md>) end",
    );
  });

  it("turns Windows drive folder destinations into forward-slash paths", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[src](C:\\Users\\me\\proj\\src\\) and [proj](C:\\Users\\me\\proj)",
      ),
    ).toBe("[src](<C:/Users/me/proj/src/>) and [proj](<C:/Users/me/proj>)");
  });

  it("wraps Windows drive destinations that contain spaces", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[notes](C:\\Users\\me\\My Notes\\plan.md)",
      ),
    ).toBe("[notes](<C:/Users/me/My Notes/plan.md>)");
  });

  it("turns backslashes into slashes inside angle-bracket Windows destinations", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[config](<C:\\src\\repo\\.config\\app.json>) and [doc](<C:/src/repo/README.md>)",
      ),
    ).toBe(
      "[config](<C:/src/repo/.config/app.json>) and [doc](<C:/src/repo/README.md>)",
    );
  });

  it("does not reinterpret link-like text inside normalized local destinations", () => {
    const cases = [
      [String.raw`[path](C:\dir\](/ .))`, String.raw`[path](<C:/dir/](/ .)>)`],
      [
        String.raw`[path]( C:\dir\](/ .))`,
        String.raw`[path]( <C:/dir/](/ .)>)`,
      ],
      ["[path](/](/ .))", "[path](</](/ .)>)"],
      ["[path]( \t/](/ .))", "[path]( \t</](/ .)>)"],
      ["[path](file:///](/ .))", "[path](<file:///](/ .)>)"],
      ["[path]( file:///](/ .))", "[path]( <file:///](/ .)>)"],
    ];

    for (const [content, normalized] of cases) {
      expect(normalizeLocalFileMarkdownLinks(content)).toBe(normalized);
      expect(normalizeLocalFileMarkdownLinks(normalized)).toBe(normalized);
    }
  });

  it("leaves a drive-like scheme that is not a file path alone", () => {
    const content = "[x](C:not-a-path) and [mail](mailto:me@example.com)";
    expect(normalizeLocalFileMarkdownLinks(content)).toBe(content);
  });

  it("handles repeated unclosed link destinations without rescanning the line", () => {
    const content = "[x](".repeat(16_000);
    expect(normalizeLocalFileMarkdownLinks(content)).toBe(content);
  }, 1_000);

  it("handles repeated escaped closing brackets without rescanning the line", () => {
    const content = String.raw`\](`.repeat(16_000);
    expect(normalizeLocalFileMarkdownLinks(content)).toBe(content);
  }, 1_000);

  it("handles complex titles, nested brackets, code spans, and fences accurately", () => {
    expect(
      normalizeLocalFileMarkdownLinks(
        "[![img](/Users/me/My Images/a.png)](/Users/me/My Notes/b.md)",
      ),
    ).toBe("[![img](</Users/me/My Images/a.png>)](</Users/me/My Notes/b.md>)");

    expect(
      normalizeLocalFileMarkdownLinks(
        "[a](/Users/me/My (1) Notes/x.md (Title (nested)))",
      ),
    ).toBe("[a](</Users/me/My (1) Notes/x.md> (Title (nested)))");

    expect(
      normalizeLocalFileMarkdownLinks(
        String.raw`[a](/Users/me/My Notes/x.md "Title with \"quotes\"")`,
      ),
    ).toBe(String.raw`[a](</Users/me/My Notes/x.md> "Title with \"quotes\"")`);

    expect(
      normalizeLocalFileMarkdownLinks(
        "x ```inline``` [a](/Users/me/My Notes/x.md)",
      ),
    ).toBe("x ```inline``` [a](</Users/me/My Notes/x.md>)");

    expect(
      normalizeLocalFileMarkdownLinks(
        String.raw`[see \[index\] and ` +
          "`arr[0]`" +
          "](/Users/me/My Notes/x.md)",
      ),
    ).toBe(
      String.raw`[see \[index\] and ` +
        "`arr[0]`" +
        "](</Users/me/My Notes/x.md>)",
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        "[a](/Users/me/My Notes/a.md) " +
          "`\\[`" +
          " stray](/Users/me/My Notes/b.md)",
      ),
    ).toBe(
      "[a](</Users/me/My Notes/a.md>) " +
        "`\\[`" +
        " stray](/Users/me/My Notes/b.md)",
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        String.raw`\`` +
          "`[a](/Users/me/My Notes/a.md)` and [b](/Users/me/My Notes/b.md)",
      ),
    ).toBe(
      String.raw`\`` +
        "`[a](/Users/me/My Notes/a.md)` and [b](</Users/me/My Notes/b.md>)",
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        String.raw`[a \`` + "`code`](/Users/me/My Notes/a.md)",
      ),
    ).toBe(String.raw`[a \`` + "`code`](</Users/me/My Notes/a.md>)");

    expect(
      normalizeLocalFileMarkdownLinks(
        ["```foo `bar`", "[a](/Users/me/My Notes/a.md)", "end ```"].join("\n"),
      ),
    ).toBe(
      ["```foo `bar`", "[a](/Users/me/My Notes/a.md)", "end ```"].join("\n"),
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        ["# Heading with `", "[a](/Users/me/My Notes/a.md) `x`"].join("\n"),
      ),
    ).toBe(
      ["# Heading with `", "[a](</Users/me/My Notes/a.md>) `x`"].join("\n"),
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        '[![icon](icon.png "variant ]")](/Users/me/My Notes/a.md)',
      ),
    ).toBe('[![icon](icon.png "variant ]")](</Users/me/My Notes/a.md>)');

    expect(
      normalizeLocalFileMarkdownLinks(
        ["[See", "![icon](icon.png)](/Users/me/My Notes/a.md)"].join("\n"),
      ),
    ).toBe(
      ["[See", "![icon](icon.png)](</Users/me/My Notes/a.md>)"].join("\n"),
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        ["[a](<C:\\foo", "> [b](<C:\\ok\\x.md>)"].join("\n"),
      ),
    ).toBe(["[a](<C:\\foo", "> [b](<C:/ok/x.md>)"].join("\n"));

    expect(
      normalizeLocalFileMarkdownLinks(
        ["[a](/Users/me/My Notes/a.md\\", "/b.md)"].join("\n"),
      ),
    ).toBe(["[a](/Users/me/My Notes/a.md\\", "/b.md)"].join("\n"));

    expect(
      normalizeLocalFileMarkdownLinks(
        [
          "Example ``[doc](/Users/me/My Notes/a.md) and `file`",
          "continued``.",
        ].join("\n"),
      ),
    ).toBe(
      [
        "Example ``[doc](/Users/me/My Notes/a.md) and `file`",
        "continued``.",
      ].join("\n"),
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        '[one](a.md "type `` or `") [notes](/Users/me/My Notes/a.md) `code`',
      ),
    ).toBe(
      '[one](a.md "type `` or `") [notes](</Users/me/My Notes/a.md>) `code`',
    );

    expect(
      normalizeLocalFileMarkdownLinks(
        '[ref](a.md "[b\\](/A B/c\\`d.md)") [doc](/A B/doc.md) `ok`',
      ),
    ).toBe('[ref](a.md "[b\\](</A B/c`d.md>)") [doc](</A B/doc.md>) `ok`');

    expect(
      normalizeLocalFileMarkdownLinks('[doc](/my notes.md "a\\\rb")'),
    ).toBe('[doc](</my notes.md> "a\\\rb")');

    expect(
      normalizeLocalFileMarkdownLinks(
        [
          "````md",
          "```",
          "[inside](/Users/me/My Notes/a.md)",
          "````",
          "~~~",
          "[tilde](/Users/me/My Notes/b.md)",
          "~~~",
          "[outside](/Users/me/My Notes/c.md)",
        ].join("\n"),
      ),
    ).toBe(
      [
        "````md",
        "```",
        "[inside](/Users/me/My Notes/a.md)",
        "````",
        "~~~",
        "[tilde](/Users/me/My Notes/b.md)",
        "~~~",
        "[outside](</Users/me/My Notes/c.md>)",
      ].join("\n"),
    );
  });

  it("stays linear on adversarial angle-bracket, paren, backtick, and title inputs", () => {
    const angle = "[a](<C:\\".repeat(16_000) + ">";
    expect(normalizeLocalFileMarkdownLinks(angle)).toBe(angle);

    const nestedNonLocal = "[a]( ".repeat(8_000) + ")".repeat(8_000);
    expect(normalizeLocalFileMarkdownLinks(nestedNonLocal)).toBe(
      nestedNonLocal,
    );

    const backticks =
      "x " + "`".repeat(16_000) + " [a](/Users/me/My Notes/x.md)";
    expect(normalizeLocalFileMarkdownLinks(backticks)).toBe(
      "x " + "`".repeat(16_000) + " [a](</Users/me/My Notes/x.md>)",
    );

    const alternatingBackticks =
      "x " + "` ".repeat(8_000) + "[a](/Users/me/My Notes/x.md)";
    expect(normalizeLocalFileMarkdownLinks(alternatingBackticks)).toBe(
      "x " + "` ".repeat(8_000) + "[a](</Users/me/My Notes/x.md>)",
    );

    const parenTitle =
      "[a](/Users/me/My Notes/x.md" + " (x".repeat(16_000) + "))";
    expect(normalizeLocalFileMarkdownLinks(parenTitle)).toBe(parenTitle);

    const quoteSpam =
      "[a](/Users/me/My Notes/x.md" + ' "a'.repeat(16_000) + ")";
    expect(normalizeLocalFileMarkdownLinks(quoteSpam)).toBe(quoteSpam);
  }, 1_000);
});
