import {
  contextSnapshotSchema,
  type ContextCategory,
  type ContextEntry,
  type ContextSnapshot,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  modelMatchesSelection,
  resolveLargeClaudeContextWindow,
} from "../sdk-extraction.js";

export interface ClaudeSessionModelContext {
  selectedModel: string | null;
  modelContextWindow: number | null;
}

const nonNegInt = z.number().int().nonnegative();
const labelAndTokens = z.object({ name: z.string().min(1), tokens: nonNegInt });

const rawUsageReportSchema = z.object({
  agents: z
    .array(
      z.object({
        agentType: z.string(),
        source: z.string(),
        tokens: nonNegInt,
      }),
    )
    .default([]),
  autoCompactThreshold: z.number().int().positive().optional(),
  categories: z.array(
    labelAndTokens.extend({ isDeferred: z.boolean().default(false) }),
  ),
  deferredBuiltinTools: z
    .array(labelAndTokens.extend({ isLoaded: z.boolean() }))
    .default([]),
  isAutoCompactEnabled: z.boolean(),
  mcpTools: z
    .array(
      labelAndTokens.extend({
        isLoaded: z.boolean().default(true),
        serverName: z.string(),
      }),
    )
    .default([]),
  memoryFiles: z
    .array(z.object({ path: z.string(), tokens: nonNegInt, type: z.string() }))
    .default([]),
  messageBreakdown: z
    .object({
      assistantMessageTokens: nonNegInt,
      attachmentTokens: nonNegInt,
      redirectedContextTokens: nonNegInt,
      toolCallTokens: nonNegInt,
      toolResultTokens: nonNegInt,
      unattributedTokens: nonNegInt,
      userMessageTokens: nonNegInt,
    })
    .optional(),
  model: z.string().min(1),
  rawMaxTokens: z.number().int().positive(),
  skills: z
    .object({
      skillFrontmatter: z.array(labelAndTokens.extend({ source: z.string() })),
    })
    .optional(),
  systemPromptSections: z.array(labelAndTokens).default([]),
  systemTools: z.array(labelAndTokens).default([]),
  totalTokens: nonNegInt,
});

type RawReport = z.infer<typeof rawUsageReportSchema>;
type RawCategory = RawReport["categories"][number];

function classifyCategoryKind(cat: RawCategory): ContextCategory["kind"] {
  if (cat.isDeferred) return "deferred";
  const key = cat.name.toLowerCase();
  if (key === "free space") return "free";
  if (key === "autocompact buffer" || key === "manual compact buffer") {
    return "reserved";
  }
  return "used";
}

function rawEntriesForCategory(
  report: RawReport,
  cat: RawCategory,
): Array<{ name: string; tokens: number }> {
  switch (cat.name.toLowerCase()) {
    case "system prompt":
      return report.systemPromptSections;
    case "system tools":
      return report.systemTools;
    case "system tools (deferred)":
      return report.deferredBuiltinTools.filter((item) => !item.isLoaded);
    case "mcp tools":
    case "mcp tools (deferred)":
      return report.mcpTools
        .filter((item) => item.isLoaded !== cat.isDeferred)
        .map((item) => ({
          name: `${item.serverName}: ${item.name}`,
          tokens: item.tokens,
        }));
    case "memory files":
      return report.memoryFiles.map((file) => ({
        name: file.path,
        tokens: file.tokens,
      }));
    case "custom agents":
    case "agents":
      return report.agents.map((agent) => ({
        name: `${agent.agentType} (${agent.source})`,
        tokens: agent.tokens,
      }));
    case "skills":
      return report.skills?.skillFrontmatter ?? [];
    case "messages": {
      const m = report.messageBreakdown;
      if (!m) return [];
      return [
        { name: "Tool results", tokens: m.toolResultTokens },
        { name: "Assistant messages", tokens: m.assistantMessageTokens },
        { name: "User messages", tokens: m.userMessageTokens },
        { name: "Tool calls", tokens: m.toolCallTokens },
        { name: "Attachments", tokens: m.attachmentTokens },
        { name: "Redirected context", tokens: m.redirectedContextTokens },
        { name: "Unattributed", tokens: m.unattributedTokens },
      ];
    }
    default:
      return [];
  }
}

function buildCategoryEntries(
  report: RawReport,
  cat: RawCategory,
): ContextEntry[] {
  const raw = rawEntriesForCategory(report, cat);
  const sum = raw.reduce((acc, item) => acc + item.tokens, 0);
  if (sum > cat.tokens) return [];

  const counts = new Map<string, number>();
  const out: ContextEntry[] = [];
  for (const item of raw) {
    if (item.tokens <= 0) continue;
    const seq = counts.get(item.name) ?? 0;
    counts.set(item.name, seq + 1);
    out.push({
      id: JSON.stringify([item.name, seq]),
      label: item.name,
      tokens: item.tokens,
    });
  }
  return out;
}

function effectiveContextWindow(
  report: RawReport,
  sessionCtx: ClaudeSessionModelContext | undefined,
): number {
  // Claude Code v2.1.334+ puts the compact threshold in rawMaxTokens;
  // restore the full model context window here.
  let size = report.rawMaxTokens;
  const knownLarge = resolveLargeClaudeContextWindow(report.model);
  if (knownLarge !== null && knownLarge > size) size = knownLarge;

  const sessionWin = sessionCtx?.modelContextWindow ?? null;
  const selected = sessionCtx?.selectedModel ?? null;
  const selectionCompatible =
    !selected ||
    selected === "default" ||
    selected === "best" ||
    modelMatchesSelection(report.model, selected);
  if (sessionWin !== null && sessionWin > size && selectionCompatible) {
    size = sessionWin;
  }
  return size;
}

export function normalizeClaudeContextUsage(
  value: unknown,
  metadata: Pick<
    ContextSnapshot,
    "capturedAt" | "providerSessionId" | "providerTurnId"
  >,
  sessionModelContext?: ClaudeSessionModelContext,
): ContextSnapshot {
  const report = rawUsageReportSchema.parse(value);
  const contextWindowTokens = effectiveContextWindow(
    report,
    sessionModelContext,
  );
  const expanded = contextWindowTokens > report.rawMaxTokens;
  const occupiedTokens = expanded
    ? report.categories.reduce((acc, cat) => {
        const kind = classifyCategoryKind(cat);
        return kind === "used" || kind === "reserved" ? acc + cat.tokens : acc;
      }, 0)
    : 0;

  const seenNames = new Map<string, number>();
  const categories = report.categories.map((cat) => {
    const seq = seenNames.get(cat.name) ?? 0;
    seenNames.set(cat.name, seq + 1);
    const kind = classifyCategoryKind(cat);
    const tokens =
      expanded && kind === "free"
        ? Math.max(0, contextWindowTokens - occupiedTokens)
        : cat.tokens;
    return {
      entries: buildCategoryEntries(report, cat),
      id: JSON.stringify(["claude", cat.name, seq]),
      kind,
      label: cat.name,
      tokens,
    };
  });

  return contextSnapshotSchema.parse({
    ...metadata,
    autoCompactAtTokens: report.isAutoCompactEnabled
      ? (report.autoCompactThreshold ?? null)
      : null,
    categories,
    contextWindowTokens,
    estimated: true,
    model: report.model,
    usedTokens: report.totalTokens,
  });
}

const CONTEXT_READ_TIMEOUT_MS = 5_000;

export class ClaudeContextUsageCollector {
  private generation = 0;

  invalidate(): void {
    this.generation += 1;
  }

  async capture(args: {
    isCurrent: () => boolean;
    providerSessionId: string;
    publish: (snapshot: ContextSnapshot) => void;
    read: () => Promise<unknown>;
    sessionModelContext?: () => ClaudeSessionModelContext;
  }): Promise<void> {
    const token = ++this.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        args.read(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), CONTEXT_READ_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
      if (raw === null || token !== this.generation || !args.isCurrent()) {
        return;
      }
      args.publish(
        normalizeClaudeContextUsage(
          raw,
          {
            capturedAt: new Date().toISOString(),
            providerSessionId: args.providerSessionId,
            providerTurnId: null,
          },
          args.sessionModelContext?.(),
        ),
      );
    } catch {
      // Ignore context-usage probe failures; they are best-effort telemetry.
    } finally {
      clearTimeout(timer);
    }
  }
}
