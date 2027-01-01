import { z } from "zod";
import { agentSpecSchema } from "./failover.js";
import { learnedSchema } from "./learn.js";
import { scansMapSchema, type ScanRecord } from "./scan.js";

export const syncedStateSchema = z.object({
  threadId: z.string(),
  at: z.number(),
  mode: z.enum(["learning", "auto", "off"]),
  focus: z.string(),
  focusKey: z.string().optional(),
  promptHash: z.string(),
  lessons: z.record(z.string(), z.string()),
  pingsSinceSweep: z.number().int().nonnegative(),
  sweepsSinceBaseline: z.number().int().nonnegative().default(0),
  /** Thread ID -> stoppedAt ms when last listed, so re-stopped threads are never dropped across the 3m quiet window. */
  sweepThreads: z.record(z.string(), z.number()),
});

/** Harnesses that can run inside a Cloud sandbox (mirrors `CLOUD_HARNESSES` in server/cloudroom/events.ts). */
export const CLOUD_DIRECTOR_PROVIDERS = new Set([
  "codex",
  "pi",
  "uncensored",
  "claude-code",
  ...["grok", "cursor", "fx", "opencode", "hermes-agent", "devin", "droid", "kimi",
    "antigravity", "openclaw", "agent-zero", "a0lite", "dsh"].map((id) => `acp-${id}`),
]);

export interface CloudStatusLike {
  ready?: boolean;
  account?: { id: string } | null;
  signedOut?: boolean;
  selfHosted?: boolean;
  cloudPaused?: boolean;
  cloudLimit?: { kind: string } | null;
  planUsage?: { credits: number | null; creditsLimit: number; extraCredits?: number } | null;
  cloudQueue?: unknown;
  cloudCapacity?: unknown;
}

export function outOfCredits(status: CloudStatusLike | null): boolean {
  const usage = status?.planUsage;
  return status?.cloudLimit?.kind === "credits" || Boolean(usage && usage.credits !== null && usage.credits >= usage.creditsLimit && !usage.extraCredits);
}

/** True when this account can run the Director in Cloud right now. Any missing requirement silently falls back to Local. */
export function canRunDirectorInCloud(
  status: CloudStatusLike | null | undefined,
  providerId: string,
  cloudAuthOk = true,
): boolean {
  if (!cloudAuthOk) return false;
  if (!status || !status.account?.id || status.ready !== true) return false;
  if (status.signedOut || status.selfHosted || status.cloudPaused) return false;
  if (status.cloudLimit || status.cloudQueue || status.cloudCapacity) return false;
  return CLOUD_DIRECTOR_PROVIDERS.has(providerId);
}

export const creditRetrySchema = z.object({ at: z.number(), until: z.number() }).nullable().optional();

const remoteStateSchema = z.object({
  role: z.string().nullable().optional(),
  spawnRole: z.string().nullable().optional(),
  seen: z.record(z.string(), z.number()).optional(),
  last: z.object({ at: z.number(), text: z.string() }).nullable().optional(),
  subject: z.object({ threadId: z.string(), title: z.string(), project: z.string(), at: z.number(), open: z.boolean(), listed: z.record(z.string(), z.number()).optional() }).nullable().optional(),
  spentTurn: z.union([z.string(), z.number()]).nullable().optional(),
  scanPending: z.object({ scannedThreads: z.number(), at: z.number(), projects: z.array(z.string()).optional() }).nullable().optional(),
  scans: scansMapSchema.optional(),
  welcomed: z.string().nullable().optional(),
  offeredMilestones: z.array(z.number().int().positive()).optional(),
  synced: syncedStateSchema.nullable().catch(null).optional(),
  activeAgent: agentSpecSchema.nullable().catch(null).optional(),
  creditRetry: creditRetrySchema,
  limitedAgents: z.record(z.string(), z.number()).catch({}).optional(),
}).passthrough();

/** Extended `/api/desktop/director` answer (backwards-compatible with pre-migration responses). */
export const remoteDirectorSchema = learnedSchema.extend({
  threadId: z.string().nullable().optional(),
  threadIdConflict: z.boolean().optional(),
  environmentConflict: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).nullable().optional(),
  state: remoteStateSchema.optional(),
  pingEnabled: z.boolean().optional(),
  nextPingAt: z.number().nullable().optional(),
  configUpdatedAt: z.number().nullable().optional(),
});
export type RemoteDirector = z.infer<typeof remoteDirectorSchema>;

/** Strip unchanged default role/prompt before syncing to Postgres so future default improvements still reach users. */
export function configForCloud<T extends { role: string; prompt: string }>(
  config: T,
  defaults: { role: string; prompt: string },
): Partial<T> {
  const { role, prompt, ...rest } = config;
  return {
    ...(rest as Partial<T>),
    ...(role === defaults.role ? {} : { role }),
    ...(prompt === defaults.prompt ? {} : { prompt }),
  } as Partial<T>;
}

/** Merge remote and local scan cards, keeping the saved state when either side saved a scan. */
export function mergeScans(
  local: Record<string, ScanRecord>,
  remote: Record<string, ScanRecord> | undefined,
  maxStored: number,
): Record<string, ScanRecord> {
  if (!remote || Object.keys(remote).length === 0) return local;
  const combined: Record<string, ScanRecord> = { ...local };
  for (const [id, rec] of Object.entries(remote)) {
    const prev = combined[id];
    if (!prev || (rec.savedAt !== null && prev.savedAt === null) || rec.at > prev.at) {
      combined[id] = rec;
    }
  }
  return Object.fromEntries(
    Object.entries(combined)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, maxStored),
  );
}
