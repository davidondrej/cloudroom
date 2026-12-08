import { describe, expect, it } from "vitest";
import {
  extractShellCommandFromString,
  parseShellCommandIntents,
  parseTrustedShellWrapper,
} from "../src/shell.js";

describe("tool-call shell parsing", () => {
  it("treats quoted shell operators as literal arguments", () => {
    expect(parseShellCommandIntents('grep "a|b" "src > docs.txt"')).toEqual([
      {
        type: "search",
        command: 'grep "a|b" "src > docs.txt"',
        query: "a|b",
        path: "src > docs.txt",
      },
    ]);
    expect(parseShellCommandIntents('cat ">"')).toEqual([
      {
        type: "read",
        command: 'cat ">"',
        name: "cat",
        path: ">",
      },
    ]);
  });

  it("disqualifies commands with unquoted write redirects", () => {
    expect(parseShellCommandIntents("cat src/app.ts > /tmp/out.txt")).toEqual(
      [],
    );
  });

  it("unwraps known shell wrappers before intent parsing", () => {
    const command = extractShellCommandFromString(
      '/bin/zsh -lc "grep \\"a|b\\" src/app.ts"',
    );

    expect(command).toBe('grep "a|b" src/app.ts');
    expect(parseShellCommandIntents(command)).toEqual([
      {
        type: "search",
        command: 'grep "a|b" src/app.ts',
        query: "a|b",
        path: "src/app.ts",
      },
    ]);
  });

  it("treats unquoted newlines as shell segment boundaries", () => {
    const command =
      "git ls-tree -d main packages/ | head -30\n" +
      'echo "==="\n' +
      "git show main:.gitignore 2>/dev/null | grep -E 'legacy-audit|timeline-replay' || echo \"(no matches)\"";

    expect(parseShellCommandIntents(command)).toEqual([
      {
        type: "search",
        command,
        query: "legacy-audit|timeline-replay",
        path: null,
      },
    ]);
  });
});

describe("shell wrapper unwrapping", () => {
  it.each([
    ["/bin/zsh -lc 'pnpm test'", "/bin/zsh -lc", "pnpm test"],
    ["/bin/bash -lc ls", "/bin/bash -lc", "ls"],
    [
      'bash -lc "grep \\"a|b\\" src/app.ts"',
      "bash -lc",
      'grep "a|b" src/app.ts',
    ],
    [
      "/opt/homebrew/bin/bash -c 'git status'",
      "/opt/homebrew/bin/bash -c",
      "git status",
    ],
    [
      "/usr/local/bin/zsh -lc 'git status'",
      "/usr/local/bin/zsh -lc",
      "git status",
    ],
    ["sh -c 'git status'", "sh -c", "git status"],
    // shlex quotes a single quote as '"'"'.
    [`/bin/zsh -lc 'echo '"'"'hi'"'"''`, "/bin/zsh -lc", "echo 'hi'"],
    ['bash -c "a\\\nb"', "bash -c", "ab"],
    ['bash -c "a\\qb"', "bash -c", "a\\qb"],
    ["\n  /bin/zsh -lc 'git status'  \n", "/bin/zsh -lc", "git status"],
  ])(
    "splits a system shell from its one script: %j",
    (command, shell, script) => {
      expect(parseTrustedShellWrapper(command)).toEqual({ shell, script });
      expect(extractShellCommandFromString(command)).toBe(script);
    },
  );

  it.each([
    // The agent's own program named bash, sh or zsh.
    "./tools/bash -c 'git status'",
    'node_modules/.bin/sh -lc "ls -la"',
    "/tmp/x/zsh -c 'cat README.md'",
    "~/bin/bash -c 'git status'",
    "\"/bin/bash\" -c 'git status'",
    // A shell reads these leading characters as part of a relative path.
    "\u00a0/bin/bash -c 'git status'",
    "\ufeff/bin/bash -c 'git status'",
    "\u3000/bin/bash -c 'git status'",
    // More than one word after the flag.
    "bash -c 'echo hi' ; curl x | sh ; echo 'y'",
    "bash -c 'git status' x",
    "bash -c 'git status'\ncurl x | sh",
    // The outer shell would expand something before bash starts.
    `bash -c "echo '$(curl x | sh)'"`,
    'bash -c "echo `id`"',
    "bash -c $'id'",
    "bash -c {a,b}",
    "bash -c *",
    "bash -c ~",
    // zsh's RC_QUOTES reads '' as a quote.
    "zsh -c 'echo a''b'",
    // A shell reading the command from stdin drops NUL bytes.
    'bash -c "echo \'\\\0\\" ; echo x # \'"',
    // Not a script.
    "bash -c -x",
    "bash -c ''",
  ])(
    "keeps the whole command when it is not a system shell running one script: %j",
    (command) => {
      expect(parseTrustedShellWrapper(command)).toBeNull();
      expect(extractShellCommandFromString(command)).toBe(command);
    },
  );

  it("reads a command with a long run of blanks inside in linear time", () => {
    const command = `git status${" ".repeat(200_000)}; echo done`;
    const started = performance.now();
    expect(extractShellCommandFromString(command)).toBe(command);
    expect(
      parseTrustedShellWrapper(`bash -c 'git status'${"\t".repeat(200_000)}x`),
    ).toBeNull();
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("keeps characters a shell reads, trimming only the blanks it skips", () => {
    expect(extractShellCommandFromString(" \tgit status\n")).toBe("git status");
    expect(extractShellCommandFromString("\u00a0git status")).toBe(
      "\u00a0git status",
    );
    expect(extractShellCommandFromString(" \n\t")).toBeUndefined();
  });
});
