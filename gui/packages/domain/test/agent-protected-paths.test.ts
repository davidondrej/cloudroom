import { describe, expect, it } from "vitest";
import { AGENT_PROTECTED_NAMES, foldFileName, isAgentProtectedPath } from "../src/agent-protected-paths.js";

// Every non-ASCII code point whose APFS fold (NFD and full Unicode case folding, from Unicode 17's CaseFolding.txt and
// UnicodeData.txt) is ASCII, with that fold.
const APFS_ASCII_FOLDS: ReadonlyArray<readonly [string, string]> = [
  ["\u00df", "ss"], // ß
  ["\u017f", "s"], // ſ (long s)
  ["\u037e", ";"], // Greek question mark
  ["\u1e9e", "ss"], // ẞ
  ["\u1fef", "`"], // Greek varia
  ["\u212a", "k"], // Kelvin sign
  ["\ufb00", "ff"],
  ["\ufb01", "fi"],
  ["\ufb02", "fl"],
  ["\ufb03", "ffi"],
  ["\ufb04", "ffl"],
  ["\ufb05", "st"],
  ["\ufb06", "st"],
];

describe("isAgentProtectedPath", () => {
  it("matches Git, agent, editor, and shell settings at any depth", () => {
    for (const path of [
      ".git",
      ".git/config",
      ".git/hooks/pre-commit",
      "sub/.git",
      "vendor/lib/.git/modules/x/config",
      ".gitmodules",
      "deep/down/.gitconfig",
      ".mcp.json",
      ".ripgreprc",
      ".claude/settings.json",
      ".claude/commands/x.md",
      ".codex/config.toml",
      ".agents/skills/x/SKILL.md",
      ".vscode/settings.json",
      "app/.idea/workspace.xml",
      ".bashrc",
      "home/.zshenv",
    ]) {
      expect(isAgentProtectedPath(path), path).toBe(true);
    }
  });

  it("matches every spelling macOS or Windows treats as the same name", () => {
    for (const path of [
      ".GIT/config",
      ".Git",
      ".VSCode/tasks.json",
      ".git./config",
      ".git /config",
      ".git. . /config",
      ".g‌it/config",
      "﻿.git",
      ".git::$INDEX_ALLOCATION/config",
      ".mcp.json:stream",
      "GIT~1/config",
      "x/VSCODE~1",
      "x\\.git\\config",
      ".v\u017fcode/tasks.json",
      ".agent\u017f/skills/x/SKILL.md",
      ".mcp.j\u017fon",
      ".gitmodule\u017f",
      ".pro\ufb01le",
      ".gitcon\ufb01g",
      ".ba\u017fh_pro\ufb01le",
      ".Z\u017fHRC",
      ".vs\u00adcode/tasks.json",
      ".mcp\u200b.json",
      "\u2060.bashrc",
      ".git\ufe0f/config",
    ]) {
      expect(isAgentProtectedPath(path), JSON.stringify(path)).toBe(true);
    }
  });

  it("matches each protected name spelled with any letter that APFS folds to its ASCII letters", () => {
    for (const name of AGENT_PROTECTED_NAMES) {
      for (const [letter, ascii] of APFS_ASCII_FOLDS) {
        for (const upper of [false, true]) {
          const spelled = (upper ? name.toUpperCase() : name).replaceAll(upper ? ascii.toUpperCase() : ascii, letter);
          expect(isAgentProtectedPath(`sub/${spelled}/x`), JSON.stringify(spelled)).toBe(true);
        }
      }
    }
  });

  it("folds a code point into ASCII exactly when APFS does, to the same letters", () => {
    const toAscii = new Map(APFS_ASCII_FOLDS);
    for (const [letter, ascii] of toAscii) expect(foldFileName(letter), JSON.stringify(letter)).toBe(ascii);
    for (let code = 0x80; code <= 0x10ffff; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue;
      const char = String.fromCodePoint(code);
      const folded = foldFileName(char);
      if (folded !== "" && /^[\0-\x7f]+$/u.test(folded)) expect(toAscii.get(char), `U+${code.toString(16)}`).toBe(folded);
    }
  });

  it("folds any name as APFS and Linux's case-insensitive folders do, so settings under other names match too", () => {
    for (const same of [
      ["\u00b5-settings", "\u03bc-settings", "\u039c-SETTINGS"], // micro sign, Greek mu
      ["stra\u00dfe", "STRASSE", "strasse", "STRA\u1e9eE"],
      ["\u03bf\u03b4\u03bf\u03c2", "\u039f\u0394\u039f\u03a3", "\u03bf\u03b4\u03bf\u03c3"], // final sigma
      ["\u03a3x", "\u03c3x", "\u03c2x", "\u03a3\u3164x"],
      ["\u1fb3", "\u03b1\u03b9", "\u0391\u0399", "\u1fbc"], // iota subscript
      ["\u01c5", "\u01c6", "\u01c4"],
      ["\u13a0", "\uab70"], // Cherokee
      ["\u00e9", "e\u0301", "\u00c9"],
      ["\u212a", "k", "K"],
      ["\ufb03", "ffi", "FFI"],
      ["a\u00adb", "ab", "a\u200db"],
    ]) {
      for (const name of same) expect(foldFileName(name), JSON.stringify(name)).toBe(foldFileName(same[0]!));
    }
    for (const [one, other] of [
      ["\u0131", "i"],
      ["\u0130", "i"],
      ["\uff47\uff49\uff54", "git"],
      ["\u00e9", "e"],
    ]) {
      expect(foldFileName(one!), JSON.stringify(one)).not.toBe(foldFileName(other!));
    }
  });

  it("leaves other files alone, including look-alikes", () => {
    for (const path of [
      "",
      ".",
      "results/model.pt",
      ".github/workflows/ci.yml",
      ".gitignore",
      ".gitattributes",
      "my.git",
      "notes.git/x",
      ".git-blame-ignore-revs",
      ".claude-plugin/plugin.json",
      ".codex-cache/x",
      ".agents-notes/x",
      ".vscode-test/x",
      "profile",
      "src/.envrc",
      "run~/x",
      ".g\u0131t",
      ".g\u0130t",
      ".\uff56\uff53\uff43\uff4f\uff44\uff45/tasks.json",
      "results/\ufb01nal.png",
      ".vscode-\ufb01les/x",
      ".v\u017fcode\u0301",
    ]) {
      expect(isAgentProtectedPath(path), path).toBe(false);
    }
  });
});
