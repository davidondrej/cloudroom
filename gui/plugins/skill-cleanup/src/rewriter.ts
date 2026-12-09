import { createHash } from "node:crypto";
import type { JsonValue } from "@cloudroom/plugin-sdk";
import type { BloatedCandidate } from "./scanner.js";
import type { Proposal } from "./types.js";

const MAX_REWRITES_PER_SCAN = 2;
const MIN_REDUCTION_RATIO = 0.2;
const MIN_OUTPUT_LINES = 10;

export type AiCompleteFn = (args: {
  readonly prompt: string;
  readonly outputSchema: { [key: string]: JsonValue };
  readonly timeoutMs?: number;
}) => Promise<{ [key: string]: JsonValue }>;

const REWRITE_SCHEMA: { [key: string]: JsonValue } = {
  type: "object",
  additionalProperties: false,
  required: ["shouldRewrite", "reason", "rewrittenMarkdown"],
  properties: {
    shouldRewrite: { type: "boolean" },
    reason: { type: "string" },
    rewrittenMarkdown: { type: "string" },
  },
};

const hasFrontmatter = (text: string): boolean => text.trimStart().startsWith("---");
const lineCount = (text: string): number => text.split(/\r?\n/).length;

function buildPrompt(candidate: BloatedCandidate): string {
  return [
    "Tighten this agent SKILL.md to be concise and minimal while keeping every concrete rule, command, path, threshold, and warning.",
    "Preserve the exact YAML frontmatter block if present. Cut filler, repetition, verbose examples, and fluff.",
    "Set shouldRewrite=false if the file is already tight or cannot safely shrink by at least 20%.",
    `Skill: ${candidate.skillName} (${candidate.lines} lines)`,
    "--- ORIGINAL SKILL.MD ---",
    candidate.content,
  ].join("\n\n");
}

export async function draftRewriteProposals(args: {
  candidates: readonly BloatedCandidate[];
  complete: AiCompleteFn;
  now: number;
  logWarn?: (msg: string) => void;
}): Promise<Proposal[]> {
  const { candidates, complete, now, logWarn } = args;
  const proposals: Proposal[] = [];

  for (const candidate of candidates.slice(0, MAX_REWRITES_PER_SCAN)) {
    try {
      const res = await complete({
        prompt: buildPrompt(candidate),
        outputSchema: REWRITE_SCHEMA,
        timeoutMs: 45_000,
      });
      if (res.shouldRewrite !== true || typeof res.rewrittenMarkdown !== "string") continue;

      const rewritten = res.rewrittenMarkdown.trim() + "\n";
      if (hasFrontmatter(candidate.content) && !hasFrontmatter(rewritten)) continue;

      const afterLines = lineCount(rewritten);
      if (afterLines < MIN_OUTPUT_LINES) continue;
      const reduction = 1 - afterLines / candidate.lines;
      if (reduction < MIN_REDUCTION_RATIO) continue;

      const pct = Math.round(reduction * 100);
      const why = typeof res.reason === "string" && res.reason.trim() ? res.reason.trim() : "Trimmed bloat";
      proposals.push({
        id: `rewrite_${createHash("sha256").update(candidate.skillMdPath).digest("hex").slice(0, 12)}`,
        kind: "rewrite-bloated",
        skillName: candidate.skillName,
        sourceRoot: candidate.sourceRoot,
        path: candidate.skillMdPath,
        symlinks: [],
        reason: `${candidate.lines} → ${afterLines} lines (-${pct}%): ${why}`,
        createdAt: now,
        beforeLines: candidate.lines,
        afterLines,
        originalContent: candidate.content,
        rewrittenContent: rewritten,
      });
    } catch (error) {
      logWarn?.(`Skill rewrite skipped for ${candidate.skillName}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return proposals;
}
