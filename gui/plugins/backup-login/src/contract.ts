import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const PROVIDERS = [
  "claude-code",
  "codex",
  "acp-cursor",
  "acp-antigravity",
] as const;

export const providerSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof providerSchema>;

export const PROVIDER_LABELS: Record<Provider, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "acp-cursor": "Cursor",
  "acp-antigravity": "Antigravity",
};

export const STATE_CHANGED = "state-changed";

export const providersEnabledSchema = z
  .object({
    "claude-code": z.boolean(),
    codex: z.boolean(),
    "acp-cursor": z.boolean(),
    "acp-antigravity": z.boolean(),
  })
  .strict();

export const configSchema = z
  .object({
    riskAccepted: z.boolean(),
    providers: providersEnabledSchema,
  })
  .strict();

export type BackupLoginConfig = z.infer<typeof configSchema>;

export const DEFAULT_CONFIG: BackupLoginConfig = {
  riskAccepted: false,
  providers: {
    "claude-code": false,
    codex: false,
    "acp-cursor": false,
    "acp-antigravity": false,
  },
};

export const switchRecordSchema = z
  .object({
    at: z.number(),
    provider: providerSchema,
    from: z.string(),
    to: z.string(),
  })
  .strict();

export type SwitchRecord = z.infer<typeof switchRecordSchema>;

export const stateSchema = z
  .object({
    config: configSchema,
    history: z.array(switchRecordSchema),
  })
  .strict();

export type BackupLoginState = z.infer<typeof stateSchema>;

export const backupLoginRpcContract = defineRpcContract({
  getState: { input: z.null(), output: stateSchema },
  setConfig: { input: configSchema, output: stateSchema },
  clearHistory: { input: z.null(), output: stateSchema },
});
