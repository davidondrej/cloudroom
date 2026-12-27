import { z } from "zod";

export const modeSchema = z.enum(["propose", "hybrid", "autonomous"]);
export const scheduleSchema = z.enum(["weekly", "biweekly", "monthly", "manual"]);
export const unusedDaysSchema = z.union([z.literal(30), z.literal(60), z.literal(90)]);

export const configSchema = z.object({
  mode: modeSchema.default("propose"),
  unusedDays: unusedDaysSchema.default(90),
  rewriteBloated: z.boolean().default(true),
  includeThirdParty: z.boolean().default(true),
  schedule: scheduleSchema.default("weekly"),
  notifyThread: z.boolean().default(true),
});

export type CleanupMode = z.infer<typeof modeSchema>;
export type CleanupSchedule = z.infer<typeof scheduleSchema>;
export type CleanupConfig = z.infer<typeof configSchema>;

export const DEFAULT_CONFIG: CleanupConfig = configSchema.parse({});

export const symlinkRecordSchema = z.object({
  linkPath: z.string(),
  target: z.string(),
});

export const proposalSchema = z.object({
  id: z.string(),
  kind: z.enum(["archive-unused", "archive-duplicate", "rewrite-bloated"]),
  skillName: z.string(),
  sourceRoot: z.string(),
  path: z.string(),
  symlinks: z.array(symlinkRecordSchema).default([]),
  reason: z.string(),
  createdAt: z.number(),
  beforeLines: z.number().optional(),
  afterLines: z.number().optional(),
  originalContent: z.string().optional(),
  rewrittenContent: z.string().optional(),
});

export const historyEntrySchema = z.object({
  id: z.string(),
  kind: z.enum(["archived", "rewritten"]),
  skillName: z.string(),
  originalPath: z.string(),
  archivePath: z.string().optional(),
  symlinks: z.array(symlinkRecordSchema).default([]),
  originalContent: z.string().optional(),
  reason: z.string(),
  appliedAt: z.number(),
  restoredAt: z.number().nullable().default(null),
});

export const scanSummarySchema = z.object({
  scanned: z.number(),
  used: z.number(),
  unused: z.number(),
  duplicates: z.number(),
  bloated: z.number(),
});

export const cleanupStateSchema = z.object({
  config: configSchema.default(DEFAULT_CONFIG),
  proposals: z.array(proposalSchema).default([]),
  history: z.array(historyEntrySchema).default([]),
  dismissed: z.record(z.string(), z.number()).default({}),
  lastScanAt: z.number().nullable().default(null),
  lastScheduledScanAt: z.number().nullable().default(null),
  lastSummary: scanSummarySchema.nullable().default(null),
});

export type SymlinkRecord = z.infer<typeof symlinkRecordSchema>;
export type Proposal = z.infer<typeof proposalSchema>;
export type HistoryEntry = z.infer<typeof historyEntrySchema>;
export type ScanSummary = z.infer<typeof scanSummarySchema>;
export type CleanupState = z.infer<typeof cleanupStateSchema>;

export const DEFAULT_STATE: CleanupState = cleanupStateSchema.parse({});

export const SCHEDULE_DAYS: Record<CleanupSchedule, number | null> = {
  weekly: 7,
  biweekly: 14,
  monthly: 30,
  manual: null,
};

export const proposalKey = (kind: Proposal["kind"], targetPath: string): string =>
  `${kind}:${targetPath}`;
