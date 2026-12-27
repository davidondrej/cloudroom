import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { highlightMarkdownCode } from "./markdown-code-highlight.js";
import { highlight } from "./markdown-code-highlighter.js";

vi.mock("./markdown-code-highlighter.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./markdown-code-highlighter.js")>();
  return { ...actual, highlight: vi.fn(actual.highlight) };
});

const stylesheet = readFileSync(
  new URL("./markdown-code-highlight.css", import.meta.url),
  "utf8",
);

function tokens(html: string): Array<[string, string]> {
  return [
    ...html.matchAll(/class="sh__token--(\w+)"[^>]*>([^<]*)<\/span>/g),
  ].map((match) => [match[1]!, match[2]!]);
}

function tokenTypes(html: string): string[] {
  return tokens(html).map(([type]) => type);
}

describe("highlightMarkdownCode", () => {
  const shell = "# install the plugin\nbb plugin install ./plugins/monokai";

  it.each(["sh", "bash", "shell", "zsh", "console", "shellscript"])(
    "lexes a `#` comment in a %s fence as a comment, not a JS sign",
    (language) => {
      const html = highlightMarkdownCode({ code: shell, language });
      expect(tokens(html)).toContainEqual(["comment", "# install the plugin"]);
      expect(tokenTypes(html)).not.toContain("string");
    },
  );

  it.each([null, "text", "plaintext", "ruby", "constructor", "__proto__"])(
    "renders a fence with language %j as escaped plain text",
    (language) => {
      const html = highlightMarkdownCode({
        code: "wait for it's done in\n<b>&</b>",
        language,
      });
      expect(html).toBe(
        '<span class="sh__line">wait for it&#39;s done in</span>\n<span class="sh__line">&lt;b&gt;&amp;&lt;/b&gt;</span>',
      );
    },
  );

  it("keeps the previously mapped aliases highlighted", () => {
    for (const language of ["ts", "mts", "mjs", "vue"]) {
      expect(
        tokens(highlightMarkdownCode({ code: "const a = 1", language })),
      ).toContainEqual(["keyword", "const"]);
    }
    expect(
      tokens(highlightMarkdownCode({ code: "# c\nx = 1", language: "py" })),
    ).toContainEqual(["comment", "# c"]);
    expect(
      tokens(highlightMarkdownCode({ code: "int main() {}", language: "hpp" })),
    ).toContainEqual(["class", "int"]);
    expect(
      tokens(
        highlightMarkdownCode({ code: "a { color: red }", language: "less" }),
      ),
    ).toContainEqual(["property", "color"]);
    expect(
      tokens(highlightMarkdownCode({ code: "fun f() {}", language: "kt" })),
    ).toContainEqual(["keyword", "fun"]);
  });

  it("highlights languages agents emit that v1 never mapped", () => {
    expect(
      tokens(
        highlightMarkdownCode({ code: "# top\nkey: v", language: "yaml" }),
      ),
    ).toContainEqual(["comment", "# top"]);
    expect(
      tokens(
        highlightMarkdownCode({ code: "-- c\nSELECT 1", language: "sql" }),
      ),
    ).toContainEqual(["comment", "-- c"]);
  });

  it("styles every semantic line class emitted for a diff", () => {
    const code = [
      "diff --git a/config.ini b/config.ini",
      "--- a/config.ini",
      "+++ b/config.ini",
      "@@ -1 +1 @@",
      "-enabled=false",
      "+enabled=true",
    ].join("\n");
    const html = highlightMarkdownCode({ code, language: "diff" });

    for (const role of ["add", "remove", "hunk", "meta"]) {
      expect(html).toContain(`sh__line--diff-${role}`);
      expect(stylesheet).toContain(
        `.room-code-highlight .sh__line--diff-${role}`,
      );
    }

    expect(stylesheet).toMatch(
      /\.room-code-highlight \.sh__line\s*\{[^}]*display: inline-block;[^}]*min-width: 100%;[^}]*\}/u,
    );
    expect(stylesheet).toMatch(
      /\.room-code-highlight \.sh__line--diff-add\s*\{[^}]*var\(--diff-added\)[^}]*\}/u,
    );
    expect(stylesheet).toMatch(
      /\.room-code-highlight \.sh__line--diff-remove\s*\{[^}]*var\(--diff-removed\)[^}]*\}/u,
    );
  });

  it("highlights a repeated code block once per language", () => {
    const code = "# cached note\nconst cached = 1;";
    vi.mocked(highlight).mockClear();

    const typescript = highlightMarkdownCode({ code, language: "ts" });
    expect(highlightMarkdownCode({ code, language: "ts" })).toBe(typescript);
    expect(highlight).toHaveBeenCalledTimes(1);

    const shell = highlightMarkdownCode({ code, language: "sh" });
    expect(highlight).toHaveBeenCalledTimes(2);
    expect(tokens(shell)).toContainEqual(["comment", "# cached note"]);
    expect(tokens(typescript)).not.toContainEqual(["comment", "# cached note"]);
    expect(highlightMarkdownCode({ code, language: "sh" })).toBe(shell);
    expect(highlightMarkdownCode({ code, language: null })).not.toBe(shell);
    expect(highlight).toHaveBeenCalledTimes(2);
  });

  it("recomputes code over 128_000 characters and markup over the character budget without evicting cached blocks", () => {
    const thousandLines = "const value = compute(input, { flag: true });\n"
      .repeat(1000)
      .trimEnd();
    const longest = " ".repeat(128_000);
    const tooLong = " ".repeat(128_001);
    const withinBudget = "a+".repeat(26_000);
    const overBudget = "a+".repeat(28_000);
    vi.mocked(highlight).mockClear();

    for (const code of [thousandLines, thousandLines, longest, longest]) {
      highlightMarkdownCode({ code, language: "js" });
    }
    expect(highlight).toHaveBeenCalledTimes(2);

    const tooLongHtml = highlightMarkdownCode({
      code: tooLong,
      language: "js",
    });
    expect(tooLong.length + tooLongHtml.length).toBeLessThan(4_000_000);
    highlightMarkdownCode({ code: tooLong, language: "js" });
    expect(highlight).toHaveBeenCalledTimes(4);

    const withinHtml = highlightMarkdownCode({
      code: withinBudget,
      language: "js",
    });
    expect(withinBudget.length + withinHtml.length).toBeLessThan(3_900_000);
    const overHtml = highlightMarkdownCode({
      code: overBudget,
      language: "js",
    });
    expect(overHtml.length).toBeGreaterThan(4_050_000);
    highlightMarkdownCode({ code: overBudget, language: "js" });
    expect(highlight).toHaveBeenCalledTimes(7);

    highlightMarkdownCode({ code: withinBudget, language: "js" });
    expect(highlight).toHaveBeenCalledTimes(7);
  });

  it("recomputes the least recently used code block past 128 entries and past the character budget", () => {
    const countBlock = (index: number) =>
      `const countEntry${index} = ${index};`;
    for (let index = 0; index < 129; index += 1) {
      highlightMarkdownCode({ code: countBlock(index), language: "js" });
    }
    vi.mocked(highlight).mockClear();

    highlightMarkdownCode({ code: countBlock(1), language: "js" });
    highlightMarkdownCode({ code: countBlock(128), language: "js" });
    expect(highlight).not.toHaveBeenCalled();
    highlightMarkdownCode({ code: countBlock(0), language: "js" });
    expect(highlight).toHaveBeenCalledTimes(1);
    highlightMarkdownCode({ code: countBlock(1), language: "js" });
    expect(highlight).toHaveBeenCalledTimes(1);
    highlightMarkdownCode({ code: countBlock(2), language: "js" });
    expect(highlight).toHaveBeenCalledTimes(2);

    const budgetBlock = (index: number) =>
      `const budget${index} = 0${"+a".repeat(1_500)};`;
    let distinctChars = 0;
    for (let index = 0; index < 20; index += 1) {
      const code = budgetBlock(index);
      distinctChars +=
        code.length + highlightMarkdownCode({ code, language: "ts" }).length;
    }
    expect(distinctChars).toBeGreaterThan(4_000_000);
    vi.mocked(highlight).mockClear();

    highlightMarkdownCode({ code: budgetBlock(19), language: "ts" });
    expect(highlight).not.toHaveBeenCalled();
    highlightMarkdownCode({ code: countBlock(1), language: "js" });
    expect(highlight).toHaveBeenCalledTimes(1);
  });
});
