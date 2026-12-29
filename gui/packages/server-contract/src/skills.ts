import {
  count,
  flag,
  nonEmpty,
  positive,
  text,
} from "@cloudroom/domain/shapes";
import { z } from "zod";

export const REGISTRY_ENTRY_BATCH_LIMIT = 200;

const identity = { id: nonEmpty, source: nonEmpty, skillId: nonEmpty };

export const registrySkillSchema = z.object({
  ...identity,
  name: nonEmpty,
  installs: count,
  stars: count.nullable(),
  installUrl: text.url().nullable(),
  url: text.url(),
  topic: text.nullable(),
  summary: text.nullable(),
});
export type RegistrySkill = z.infer<typeof registrySkillSchema>;

export const registrySkillsPageSchema = z.object({
  skills: z.array(registrySkillSchema),
  pagination: z.object({
    page: count,
    perPage: positive,
    total: count,
    hasMore: flag,
  }),
  ranking: z.enum(["trending", "all-time"]),
});
export type RegistrySkillsPage = z.infer<typeof registrySkillsPageSchema>;
export type RegistryPagination = RegistrySkillsPage["pagination"];
export type RegistryRanking = RegistrySkillsPage["ranking"];

export const registryRepositoryStarsSchema = z.object({ stars: count });
export type RegistryRepositoryStars = z.infer<
  typeof registryRepositoryStarsSchema
>;

export const registrySkillDetailSchema = z.object({
  ...identity,
  hash: text.nullable(),
  files: z.array(z.object({ path: nonEmpty, contents: text })).nullable(),
});
export type RegistrySkillDetail = z.infer<typeof registrySkillDetailSchema>;
export type RegistrySkillFile = NonNullable<
  RegistrySkillDetail["files"]
>[number];

export const registrySkillEntriesRequestSchema = z.strictObject({
  ids: z.array(nonEmpty).min(1).max(REGISTRY_ENTRY_BATCH_LIMIT),
});
export const registrySkillEntriesResponseSchema = z.object({
  entries: z.array(registrySkillSchema),
});
export type RegistrySkillEntriesResponse = z.infer<
  typeof registrySkillEntriesResponseSchema
>;

export const registrySkillInstallRequestSchema = z.strictObject({
  registrySkillId: nonEmpty,
});
export const registrySkillInstallResponseSchema = z.object({
  ok: z.literal(true),
  filePath: nonEmpty,
  cloudSkippedOwner: nonEmpty.optional(),
});
export type RegistrySkillInstallResponse = z.infer<
  typeof registrySkillInstallResponseSchema
>;

// Team skills (docs/scopes/organizations.md#team-skills).
const teamSkill = z.object({
  name: nonEmpty,
  /** Who shares it: their first name, and the email that says which one. */
  who: text,
  email: text,
  photo: text.nullable(),
  mine: flag,
  description: text,
  hash: nonEmpty,
  at: text,
  /** On this computer. `own`: another skill of the user's has this name, so it is never offered. */
  status: z.enum(["mine", "new", "update", "added", "own"]),
  /** Why the user's last edit did not reach the team, like an API key in it. */
  problem: text.nullable(),
});
export type TeamSkill = z.infer<typeof teamSkill>;
export const teamSkillListSchema = z.object({
  inTeam: flag,
  skills: z.array(teamSkill),
});
export type TeamSkillList = z.infer<typeof teamSkillListSchema>;
export const teamSkillTextSchema = z.object({
  name: nonEmpty,
  hash: nonEmpty,
  content: text,
});
export type TeamSkillText = z.infer<typeof teamSkillTextSchema>;
export const teamSkillNameSchema = z.object({ name: nonEmpty });
export const teamSkillShareSchema = z.object({
  skillId: nonEmpty.optional(),
  name: nonEmpty.optional(),
});
/** `hash`: the text the user was shown. */
export const teamSkillAddSchema = z.object({ name: nonEmpty, hash: nonEmpty });
export const teamSkillAddedSchema = z.object({
  filePath: nonEmpty,
  cloudSkippedOwner: nonEmpty.optional(),
});
export type TeamSkillAdded = z.infer<typeof teamSkillAddedSchema>;
