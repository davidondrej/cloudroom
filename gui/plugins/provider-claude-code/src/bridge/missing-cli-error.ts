const CLI_GUIDANCE_RULES: ReadonlyArray<{
  code: "cli_missing" | "cli_placeholder";
  guidance: string;
  pattern: RegExp;
}> = [
  {
    code: "cli_missing",
    guidance:
      "Cloudroom could not find the Claude Code CLI on this machine. Install Claude Code (https://claude.com/claude-code), or set ROOM_CLAUDE_CODE_EXECUTABLE to the full path of the claude binary, then restart Cloudroom.",
    pattern: /Native CLI binary for .+ not found/,
  },
  {
    // npm 12 can skip postinstall leaving Claude's placeholder binary (#1074).
    code: "cli_placeholder",
    guidance:
      "Claude Code can't start: `claude` is still Claude Code's placeholder, because npm skipped its setup script, and Cloudroom could not finish it. Run `npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@latest` (with sudo if your npm installs need it), then send your message again.",
    pattern: /\bspawn ENOEXEC\b/,
  },
];

function matchCliRule(message: string) {
  return CLI_GUIDANCE_RULES.find((rule) => rule.pattern.test(message)) ?? null;
}

export function claudeCliGuidance(message: string): string | null {
  return matchCliRule(message)?.guidance ?? null;
}

export function translateMissingClaudeCliError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const matched = matchCliRule(error.message);
  if (!matched) return error;
  return Object.assign(new Error(matched.guidance, { cause: error }), {
    code: matched.code,
  });
}
