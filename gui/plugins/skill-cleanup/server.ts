import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { draftRewriteProposals, type AiCompleteFn } from "./src/rewriter.js";
import { applyRewriteProposal, archiveProposal, discoverSkills, restoreHistoryEntry, scanGlobalSkills } from "./src/scanner.js";
import {
  cleanupStateSchema,
  configSchema,
  DEFAULT_STATE,
  proposalKey,
  SCHEDULE_DAYS,
  type CleanupState,
  type HistoryEntry,
  type Proposal,
} from "./src/types.js";

const STORAGE_KEY = "state";
const PERSONAL_PROJECT_ID = "proj_personal";
const DAY_MS = 86_400_000;
const DISMISS_TTL_MS = 30 * DAY_MS;
const MAX_HISTORY = 100;
export const STATE_CHANGED_CHANNEL = "state.changed";

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const emptyIn = z.object({}).strict();
const idIn = z.object({ id: z.string().min(1) }).strict();

export const skillCleanupRpcContract = defineRpcContract({
  getState: { input: emptyIn, output: cleanupStateSchema },
  updateConfig: { input: configSchema, output: cleanupStateSchema },
  runScan: { input: emptyIn, output: cleanupStateSchema },
  applyProposal: { input: idIn, output: cleanupStateSchema },
  applyAll: { input: emptyIn, output: cleanupStateSchema },
  dismissProposal: { input: idIn, output: cleanupStateSchema },
  restoreEntry: { input: idIn, output: cleanupStateSchema },
});

export interface SkillCleanupPluginOptions {
  homeDir?: string;
  archiveDir?: string;
  now?: () => number;
  completeAi?: AiCompleteFn;
}

function buildReviewPrompt(proposals: readonly Proposal[], autoApplied: readonly HistoryEntry[]): string {
  const lines = [
    "Skill Cleanup finished a scheduled scan. Summarize these findings concisely and ask which to apply (`room-cli skill-cleanup apply <id>` or Settings → Plugins → Skill Cleanup).",
    "",
  ];
  if (autoApplied.length > 0) {
    lines.push(`Auto-applied (${autoApplied.length}, reversible via \`room-cli skill-cleanup restore <id>\`):`);
    for (const h of autoApplied.slice(0, 10)) lines.push(`- ${h.skillName} (${h.kind}): ${h.reason} [id: ${h.id}]`);
    lines.push("");
  }
  lines.push(`Pending approval (${proposals.length}):`);
  for (const p of proposals.slice(0, 20)) lines.push(`- ${p.skillName} (${p.kind}, ${p.sourceRoot}): ${p.reason} [id: ${p.id}]`);
  if (proposals.length > 20) lines.push(`- ...and ${proposals.length - 20} more in plugin settings`);
  return lines.join("\n");
}

export function createSkillCleanupPlugin(options: SkillCleanupPluginOptions = {}) {
  const now = options.now ?? (() => Date.now());

  return async function plugin(room: RoomPluginApi) {
    const homeDir = options.homeDir ?? homedir();
    const archiveRoot =
      options.archiveDir ??
      (room.server.experimental_dataDir
        ? join(room.server.experimental_dataDir, "plugins", "skill-cleanup", "archive")
        : join(homeDir, ".cloudroom", "skill-cleanup-archive"));
    const completeAi: AiCompleteFn = options.completeAi ?? ((args) => room.experimental_aiServices.complete(args));

    let state: CleanupState = DEFAULT_STATE;
    let scanning = false;

    try {
      const stored = await room.storage.kv.get<unknown>(STORAGE_KEY);
      const parsed = stored != null ? cleanupStateSchema.safeParse(stored) : null;
      if (parsed?.success) state = parsed.data;
    } catch (error) {
      room.log.warn(`Could not load skill-cleanup state: ${errMsg(error)}`);
    }

    async function persist(next: CleanupState): Promise<CleanupState> {
      const trimmed: CleanupState = { ...next, history: next.history.slice(0, MAX_HISTORY) };
      await room.storage.kv.set(STORAGE_KEY, trimmed);
      state = trimmed;
      room.realtime.publish(STATE_CHANGED_CHANNEL, { lastScanAt: trimmed.lastScanAt, proposals: trimmed.proposals.length });
      return trimmed;
    }

    const applyOne = (proposal: Proposal, ts: number): Promise<HistoryEntry> =>
      proposal.kind === "rewrite-bloated"
        ? applyRewriteProposal({ proposal, homeDir, now: ts })
        : archiveProposal({ proposal, homeDir, archiveRoot, now: ts });

    async function runScan(scheduled: boolean): Promise<CleanupState> {
      if (scanning) return state;
      scanning = true;
      try {
        const ts = now();
        // Re-read live: a dismiss can land while this scan awaits.
        const liveDismissed = () => Object.fromEntries(Object.entries(state.dismissed).filter(([, at]) => ts - at < DISMISS_TTL_MS));
        const dismissed = liveDismissed();
        const { unusedDays, rewriteBloated, mode, notifyThread } = state.config;
        const usageRes = await room.sdk.system.skillUsage({ days: unusedDays === 30 ? "30" : "90" });
        const usageByName = new Map(
          usageRes.skills.map((s) => [s.name, unusedDays === 60 ? s.daily.slice(-60).reduce((a, b) => a + b, 0) : s.total]),
        );

        const scanned = await scanGlobalSkills({ homeDir, config: state.config, usageByName, now: ts });
        const freshArchives = scanned.archiveProposals.filter((p) => !dismissed[proposalKey(p.kind, p.path)]);
        const rewriteProposals =
          rewriteBloated && scanned.bloatedCandidates.length > 0
            ? await draftRewriteProposals({
                candidates: scanned.bloatedCandidates.filter((c) => !dismissed[proposalKey("rewrite-bloated", c.skillMdPath)]),
                complete: completeAi,
                now: ts,
                logWarn: (msg) => room.log.warn(msg),
              })
            : [];

        const autoApplied: HistoryEntry[] = [];
        const pending: Proposal[] = [];
        for (const proposal of [...freshArchives, ...rewriteProposals]) {
          const auto = mode === "autonomous" || (mode === "hybrid" && proposal.kind !== "rewrite-bloated");
          if (liveDismissed()[proposalKey(proposal.kind, proposal.path)]) continue;
          if (!auto) {
            pending.push(proposal);
            continue;
          }
          try {
            autoApplied.push(await applyOne(proposal, ts));
          } catch (error) {
            room.log.warn(`Auto-apply skipped for ${proposal.skillName}: ${errMsg(error)}`);
            pending.push(proposal);
          }
        }

        const next = await persist({
          ...state,
          proposals: pending,
          history: [...autoApplied, ...state.history],
          dismissed: liveDismissed(),
          lastScanAt: ts,
          lastScheduledScanAt: scheduled ? ts : state.lastScheduledScanAt,
          lastSummary: scanned.summary,
        });

        if (scheduled && notifyThread && pending.length > 0) {
          await room.sdk.threads
            .spawn({
              projectId: PERSONAL_PROJECT_ID,
              title: `Skill Cleanup: ${pending.length} suggestion${pending.length === 1 ? "" : "s"}`,
              environment: { type: "project-default" },
              prompt: buildReviewPrompt(pending, autoApplied),
            })
            .catch((error) => room.log.warn(`Could not open skill-cleanup review thread: ${errMsg(error)}`));
        }
        return next;
      } finally {
        scanning = false;
      }
    }

    async function applyById(id: string): Promise<CleanupState> {
      const target = state.proposals.find((p) => p.id === id);
      if (!target) throw new Error(`Proposal not found: ${id}`);
      const ts = now();
      const targetPath = await realpath(target.path).catch(() => target.path);
      if (target.kind !== "rewrite-bloated" && (await discoverSkills(homeDir, state.config, ts)).hasLinkedFile(targetPath)) {
        throw new Error("Another skill links into this folder. Run a fresh scan.");
      }
      const entry = await applyOne(target, ts);
      return persist({ ...state, proposals: state.proposals.filter((p) => p.id !== id), history: [entry, ...state.history] });
    }

    async function applyAllProposals(): Promise<CleanupState> {
      const ts = now();
      const applied: HistoryEntry[] = [];
      const failed: Proposal[] = [];
      const proposals = state.proposals;
      const { hasLinkedFile } = await discoverSkills(homeDir, state.config, ts);
      for (const p of proposals) {
        if (p.kind !== "rewrite-bloated" && hasLinkedFile(await realpath(p.path).catch(() => p.path))) continue;
        try {
          applied.push(await applyOne(p, ts));
        } catch (error) {
          room.log.warn(`Apply failed for ${p.skillName}: ${errMsg(error)}`);
          failed.push(p);
        }
      }
      return persist({ ...state, proposals: failed, history: [...applied, ...state.history] });
    }

    async function dismissById(id: string): Promise<CleanupState> {
      const target = state.proposals.find((p) => p.id === id);
      if (!target) return state;
      return persist({
        ...state,
        proposals: state.proposals.filter((p) => p.id !== id),
        dismissed: { ...state.dismissed, [proposalKey(target.kind, target.path)]: now() },
      });
    }

    async function restoreById(id: string): Promise<CleanupState> {
      const entry = state.history.find((h) => h.id === id);
      if (!entry) throw new Error(`History entry not found: ${id}`);
      if (entry.restoredAt !== null) return state;
      await restoreHistoryEntry({ entry, homeDir });
      const ts = now();
      return persist({ ...state, history: state.history.map((h) => (h.id === id ? { ...h, restoredAt: ts } : h)) });
    }

    room.background.schedule("cleanup-daily", "0 10 * * *", async () => {
      const days = SCHEDULE_DAYS[state.config.schedule];
      if (days === null || now() - (state.lastScheduledScanAt ?? 0) < days * DAY_MS) return;
      try {
        await runScan(true);
      } catch (error) {
        room.log.warn(`Scheduled skill cleanup failed: ${errMsg(error)}`);
      }
    });

    room.rpc.register(skillCleanupRpcContract, {
      getState: async () => state,
      updateConfig: async (next) => persist({ ...state, config: configSchema.parse(next) }),
      runScan: async () => runScan(false),
      applyProposal: async ({ id }) => applyById(id),
      applyAll: async () => applyAllProposals(),
      dismissProposal: async ({ id }) => dismissById(id),
      restoreEntry: async ({ id }) => restoreById(id),
    });

    room.cli.register({
      name: "skill-cleanup",
      summary: "Scan, archive, or restore global skills",
      commands: [
        { name: "status", summary: "Show settings, pending proposals, and recent history", usage: "room-cli skill-cleanup status [--json]" },
        { name: "scan", summary: "Run a global skill scan now", usage: "room-cli skill-cleanup scan [--json]" },
        { name: "apply", summary: "Apply one proposal ID or all pending proposals", usage: "room-cli skill-cleanup apply <id|all>" },
        { name: "dismiss", summary: "Dismiss a pending proposal by ID", usage: "room-cli skill-cleanup dismiss <id>" },
        { name: "restore", summary: "Restore an archived or rewritten skill by history ID", usage: "room-cli skill-cleanup restore <id>" },
      ],
      async run(argv) {
        const [cmd, arg] = argv;
        const json = argv.includes("--json");
        const ok = (next: CleanupState, text: string) => ({ exitCode: 0, stdout: json ? `${JSON.stringify(next, null, 2)}\n` : `${text}\n` });
        try {
          if (!cmd || cmd === "status") {
            return ok(
              state,
              [
                `Mode: ${state.config.mode} | Unused: ${state.config.unusedDays}d | Schedule: ${state.config.schedule}`,
                `Pending proposals: ${state.proposals.length}`,
                ...state.proposals.map((p) => `  ${p.id}  [${p.kind}] ${p.skillName} (${p.sourceRoot}) — ${p.reason}`),
                `History entries: ${state.history.length}`,
                ...state.history.slice(0, 10).map((h) => `  ${h.id}  [${h.kind}${h.restoredAt ? ", restored" : ""}] ${h.skillName}`),
              ].join("\n"),
            );
          }
          if (cmd === "scan") {
            const next = await runScan(false);
            return ok(next, `Scanned ${next.lastSummary?.scanned ?? 0} skills. Pending proposals: ${next.proposals.length}.`);
          }
          if (cmd === "apply" && arg) {
            const next = arg === "all" ? await applyAllProposals() : await applyById(arg);
            return ok(next, `Applied. Remaining proposals: ${next.proposals.length}.`);
          }
          if (cmd === "dismiss" && arg) {
            if (!state.proposals.some((p) => p.id === arg)) throw new Error(`Proposal not found: ${arg}`);
            return ok(await dismissById(arg), `Dismissed ${arg}.`);
          }
          if (cmd === "restore" && arg) {
            return ok(await restoreById(arg), `Restored ${arg}.`);
          }
          return { exitCode: 2, stderr: "Usage: room-cli skill-cleanup <status|scan|apply <id|all>|dismiss <id>|restore <id>>\n" };
        } catch (error) {
          return { exitCode: 1, stderr: `${errMsg(error)}\n` };
        }
      },
    });
  };
}

export default createSkillCleanupPlugin();
