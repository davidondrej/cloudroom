import { providerForkSchema } from "@cloudroom/domain";
import { z } from "zod";
import { PROVIDER_BRIDGE_PROTOCOL_VERSION } from "./version.js";

const positiveInt = () => z.number().int().positive();

const DEFAULT_GRAMMAR_RANGE: [number, number] = [
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
  PROVIDER_BRIDGE_PROTOCOL_VERSION,
];

export const bridgeGrammarVersionsSchema = z
  .tuple([positiveInt(), positiveInt()])
  .refine(([low, high]) => low <= high, {
    message: "grammarVersions must be an ascending [min, max] range",
  });

export type BridgeGrammarVersions = z.infer<typeof bridgeGrammarVersionsSchema>;

export function negotiateGrammarVersion(
  runtime: BridgeGrammarVersions,
  bridge: BridgeGrammarVersions,
): number | null {
  const overlapStart = Math.max(runtime[0], bridge[0]);
  const overlapEnd = Math.min(runtime[1], bridge[1]);
  return overlapStart <= overlapEnd ? overlapEnd : null;
}

export const bridgeSteerModeSchema = z.enum(["inject", "queue"]);
export type BridgeSteerMode = z.infer<typeof bridgeSteerModeSchema>;

const skillsCapabilitiesSchema = z.object({
  configure: z.boolean().default(false),
});

export const bridgeCapabilitiesSchema = z
  .object({
    sessionRestore: z.boolean().default(false),
    threadArchive: z.boolean().default(false),
    threadRename: z.boolean().default(false),
    threadGoalClear: z.boolean().default(false),
    threadGoalSet: z.boolean().default(false),
    fork: providerForkSchema.default("none"),
    approvalEnforcedBy: z.enum(["runtime", "provider"]).default("runtime"),
    grammarVersions: bridgeGrammarVersionsSchema.default(DEFAULT_GRAMMAR_RANGE),
    steerMode: bridgeSteerModeSchema.default("queue"),
    /** When true, `thread/stop` with `keepSession` also settles accepted turns before `turn/started`. */
    stopsUnopenedTurns: z.boolean().default(false),
    skills: skillsCapabilitiesSchema.default({ configure: false }),
  })
  .passthrough();

export type BridgeCapabilities = z.infer<typeof bridgeCapabilitiesSchema>;

const clientIdentitySchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
});

export const initializeParamsSchema = z
  .object({
    protocolVersion: positiveInt(),
    client: clientIdentitySchema,
    grammarVersions: bridgeGrammarVersionsSchema.default(DEFAULT_GRAMMAR_RANGE),
  })
  .passthrough();

export const initializeResultSchema = z
  .object({
    protocolVersion: positiveInt(),
    capabilities: z.preprocess(
      (raw) => (raw === undefined || raw === null ? {} : raw),
      bridgeCapabilitiesSchema,
    ),
  })
  .passthrough();

export type InitializeResult = z.infer<typeof initializeResultSchema>;
