import { z } from "zod";
import { learnedSchema } from "./learn.js";
import { syncedStateSchema } from "./prompt.js";
import { scansMapSchema, type ScanRecord } from "./scan.js";

/** Harnesses that can run inside a Cloud sandbox (mirrors `CLOUD_HARNESSES` in server/cloudroom/events.ts). */
export const CLOUD_DIRECTOR_PROVIDERS = new Set([
  "codex",
  "pi",
  "claude-code",
  "acp-cursor",
  "acp-fx",
  "acp-opencode",
  "acp-hermes-agent",
  "acp-devin",
  "acp-droid",
  "acp-kimi",
  "acp-antigravity",
  "acp-openclaw",
  "acp-agent-zero",
]);

export interface CloudStatusLike {
  ready?: boolean;
  account?: { id: string } | null;
  signedOut?: boolean;
  selfHosted?: boolean;
  cloudPaused?: boolean;
  cloudLimit?: unknown;
  cloudQueue?: unknown;
  cloudCapacity?: unknown;
}

/** True when this account can run the Director in Cloud right now. Any missing requirement silently falls back to Local. */
export function canRunDirectorInCloud(status: CloudStatusLike | null | undefined, providerId: string): boolean {
  if (!status || !status.account?.id || status.ready !== true) return false;
  if (status.signedOut || status.selfHosted || status.cloudPaused) return false;
  if (status.cloudLimit || status.cloudQueue || status.cloudCapacity) return false;
  return CLOUD_DIRECTOR_PROVIDERS.has(providerId);
}

const remoteStateSchema = z.object({
  role: z.string().nullable().optional(),
  spawnRole: z.string().nullable().optional(),
  seen: z.record(z.string(), z.number()).optional(),
  last: z.object({ at: z.number(), text: z.string() }).nullable().optional(),
  subject: z.object({ threadId: z.string(), title: z.string(), project: z.string(), at: z.number(), open: z.boolean() }).nullable().optional(),
  spentTurn: z.union([z.string(), z.number()]).nullable().optional(),
  scanPending: z.object({ scannedThreads: z.number(), at: z.number(), projects: z.array(z.string()).optional() }).nullable().optional(),
  scans: scansMapSchema.optional(),
  welcomed: z.string().nullable().optional(),
  offeredMilestones: z.array(z.number().int().positive()).optional(),
  synced: syncedStateSchema.nullable().catch(null).optional(),
}).passthrough();

/** Extended `/api/desktop/director` answer (backwards-compatible with pre-migration responses). */
export const remoteDirectorSchema = learnedSchema.extend({
  threadId: z.string().nullable().optional(),
  threadIdConflict: z.boolean().optional(),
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
