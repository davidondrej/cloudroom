// Is the Director's model strong enough to direct other agents?
// Only the frontier families are fixed here (David, 2026-11-27). The newest version of each comes from the
// harnesses' own model lists, so a new Opus or Fable needs no release, and the one before it gets flagged.
import { reasoningLevelSchema, type ReasoningLevel } from "@cloudroom/domain";
import { z } from "zod";

/** "5", "5.5", "5-5" or "5_5" after the family word, any spacing; a date like "-20260101" is not a minor version. */
const VERSION = String.raw`[\s._-]*(\d+)(?:[._-](\d)(?!\d))?`;

/** Each family with the version that was newest when this shipped, and the harness that gets new versions first.
 *  `pick: false` is allowed but not recommended, so it gets no button: GPT Sol (David, 2026-12-16), Sonnet and Gemini Carbon (Claude's call). */
const FAMILIES = [
  { pattern: new RegExp(`opus${VERSION}`, "i"), floor: 5.5, home: "claude-code", pick: true },
  { pattern: new RegExp(`gpt${VERSION}[\\s._-]*astra`, "i"), floor: 6.2, home: "codex", pick: true },
  { pattern: new RegExp(`fable${VERSION}`, "i"), floor: 5.2, home: "claude-code", pick: true },
  { pattern: new RegExp(`gemini${VERSION}[\\s._-]*neon`, "i"), floor: 4, home: "acp-antigravity", pick: true },
  { pattern: new RegExp(`gpt${VERSION}[\\s._-]*sol(?![a-z])`, "i"), floor: 6.2, home: "codex", pick: false },
  { pattern: new RegExp(`sonnet${VERSION}`, "i"), floor: 5.5, home: "claude-code", pick: false },
  { pattern: new RegExp(`gemini${VERSION}[\\s._-]*carbon`, "i"), floor: 4, home: "acp-antigravity", pick: false },
] as const;
type Family = (typeof FAMILIES)[number];

/** The harnesses whose model lists set the bar. */
export const HOMES = [...new Set(FAMILIES.map((family) => family.home))];

/** What a harness's model list says about one model. */
export type Listed = { id: string; model: string; displayName: string; defaultReasoningEffort: ReasoningLevel; supportedReasoningEfforts: ReadonlyArray<{ reasoningEffort: ReasoningLevel }>; isDefault?: boolean; localOnly?: boolean };

/** High effort, the Director's default, when the model has it; Codex defaults to Low. */
const effort = (model: Listed): ReasoningLevel => (model.supportedReasoningEfforts.some(({ reasoningEffort }) => reasoningEffort === "high") ? "high" : model.defaultReasoningEffort);

const SMALL_VARIANT = /(?:^|[-_.:/\s])(mini|nano|lite)(?:$|[-_.:/\s])/i;
const LOW_VARIANT = /(?:^|[-_.:/\s])(low|fast|batch)(?:$|[-_.:/\s])/i;
/** Harnesses whose health check verifies a real login, not just an installed binary. */
const VERIFIED_AUTH = new Set(["claude-code", "codex", "acp-antigravity", "acp-grok", "acp-cursor", "pi"]);

export const AUTO_PICK: readonly string[] = [...VERIFIED_AUTH, "uncensored"];

/** "anthropic/claude-opus-5.5-fast" reads as Opus 5.5; a model outside every family (or a mini/nano/lite variant) reads as null. */
function read(model: string): { family: Family; version: number } | null {
  if (SMALL_VARIANT.test(model)) return null;
  for (const family of FAMILIES) {
    const match = family.pattern.exec(model);
    if (match) return { family, version: Number(match[1]) + Number(match[2] ?? 0) / 10 };
  }
  return null;
}

const agentSchema = z.object({ providerId: z.string(), model: z.string(), reasoningLevel: reasoningLevelSchema });
export const modelCheckSchema = z.object({
  /** null: strong enough. "old": an older version of a frontier family. "weak": not a frontier model. */
  problem: z.enum(["old", "weak"]).nullable(),
  /** The model's name as its harness shows it. */
  name: z.string(),
  /** The newest model of each frontier family, on a harness this computer has. */
  picks: z.array(z.object({ name: z.string(), agent: agentSchema })),
});
export type ModelCheck = z.infer<typeof modelCheckSchema>;

function newestVersions(lists: ReadonlyMap<string, readonly Listed[]>): Map<Family, number> {
  const newest = new Map<Family, number>(FAMILIES.map((family) => [family, family.floor]));
  for (const models of lists.values()) {
    for (const { id } of models) {
      const known = read(id);
      if (known && known.version > (newest.get(known.family) ?? 0)) newest.set(known.family, known.version);
    }
  }
  return newest;
}

export function checkModel(agent: { providerId: string; model: string }, lists: ReadonlyMap<string, readonly Listed[]>): ModelCheck {
  const newest = newestVersions(lists);
  const isNewest = (model: string, family: Family) => {
    const known = read(model);
    return known?.family === family && known.version >= (newest.get(family) ?? 0);
  };
  const current = read(agent.model);
  const problem = agent.providerId === "uncensored" ? null : current === null ? "weak" : isNewest(agent.model, current.family) ? null : "old";
  const listed = lists.get(agent.providerId)?.find(({ id, model }) => id === agent.model || model === agent.model);
  // Each family's newest model, from its own harness first, then from the Director's harness. The shortest id skips "[1m]", "-fast" and "-batch".
  const picks = FAMILIES.filter(({ pick }) => pick).flatMap((family) => {
    for (const providerId of [family.home, agent.providerId]) {
      const [best] = (lists.get(providerId) ?? []).filter(({ id }) => isNewest(id, family)).sort((a, b) => a.id.length - b.id.length);
      if (best) return [{ name: best.displayName, agent: { providerId, model: best.model || best.id, reasoningLevel: effort(best) } }];
    }
    return [];
  });
  return { problem, name: listed?.displayName ?? agent.model, picks };
}

/** Pick the strongest default harness + model from verified authenticated harnesses (never unverified ACP binaries or local-only models). */
export function pickDefaultAgent(readyProviders: readonly string[], lists: ReadonlyMap<string, readonly Listed[]>): z.infer<typeof agentSchema> | null {
  const eligible = new Map<string, Listed[]>();
  for (const id of readyProviders) {
    if (!AUTO_PICK.includes(id)) continue;
    const models = lists.get(id)?.filter((item) => !item.localOnly);
    if (models?.length) eligible.set(id, models);
  }
  if (!eligible.size) return null;
  const ready = [...eligible.keys()];
  const newest = newestVersions(eligible);
  const candidates = ready.flatMap((providerId, rank) => {
    const verified = VERIFIED_AUTH.has(providerId);
    return eligible.get(providerId)!.flatMap((item) => {
      const model = item.model || item.id;
      const known = read(model);
      if (!known) return [];
      const atBar = known.version >= (newest.get(known.family) ?? 0);
      const isHome = providerId === known.family.home;
      const tier = atBar && known.family.pick && isHome ? 0 : atBar && known.family.pick ? 1 : atBar ? 2 : 3;
      return [{ providerId, model, item, verified, tier, family: FAMILIES.indexOf(known.family), isHome, rank, version: known.version, low: LOW_VARIANT.test(model) }];
    });
  });
  candidates.sort(
    (a, b) =>
      Number(b.verified) - Number(a.verified) ||
      a.tier - b.tier ||
      a.family - b.family ||
      Number(b.isHome) - Number(a.isHome) ||
      a.rank - b.rank ||
      b.version - a.version ||
      Number(a.low) - Number(b.low) ||
      a.model.length - b.model.length,
  );
  const picked = candidates[0];
  if (picked) return { providerId: picked.providerId, model: picked.model, reasoningLevel: effort(picked.item) };
  const providerId = ready.includes("uncensored") ? "uncensored" : ready[0]!;
  const models = eligible.get(providerId)!;
  const fallback = models.find((item) => item.isDefault) ?? models[0]!;
  return { providerId, model: fallback.model || fallback.id, reasoningLevel: effort(fallback) };
}
