import {
  registrySkillEntriesRequestSchema,
  registrySkillInstallRequestSchema,
  type RegistrySkill,
} from "@cloudroom/server-contract";
import type { Context } from "hono";
import type { z } from "zod";
import { ApiError } from "../../errors.js";
import { noteSkillDone } from "../../services/cloudroom/activation.js";
import { cloudroom } from "../../services/cloudroom/commands.js";
import {
  githubRepoForSource,
  hasLoadableSkillContent,
  hasUnsafePathSegment,
  packageRefForSource,
  parsePageParameter,
  parsePerPageParameter,
  REGISTRY_SKILL_NAME_PATTERN,
  REGISTRY_SOURCE_PATTERN,
} from "../../services/skills/registry-parse.js";
import {
  fetchRegistryRepositoryStars,
  fetchRegistrySkillDetail,
  listRegistrySkills,
  resolveRegistrySkillById,
} from "../../services/skills/registry-proxy.js";
import { installServerRegistrySkill } from "../../services/skills/registry-skill-install.js";
import { invalidateCommandCatalog } from "../../services/skills/skill-catalog.js";
import type { AppDeps } from "../../types.js";

const MAX_SOURCE_CHARS = 2_048;

function isAcceptableRegistrySource(
  value: string | undefined,
): value is string {
  return (
    value !== undefined &&
    value.length > 0 &&
    value.length <= MAX_SOURCE_CHARS &&
    REGISTRY_SOURCE_PATTERN.test(value)
  );
}

async function parseJsonOrThrow<TSchema extends z.ZodType>(
  context: Context,
  schema: TSchema,
  errorMessage: string,
): Promise<z.output<TSchema>> {
  const raw: unknown = await context.req.json().catch(() => null);
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new ApiError(400, "invalid_request", errorMessage);
  }
  return result.data;
}

export class SkillsRegistryController {
  constructor(private readonly deps: AppDeps) {}

  async list(context: Context): Promise<Response> {
    const q = context.req.query("q") ?? "";
    const page = parsePageParameter(context.req.query("page"));
    const perPage = parsePerPageParameter(context.req.query("perPage"));
    const data = await this.guardRegistryUpstream(() =>
      listRegistrySkills(q, page, perPage),
    );
    return context.json(data);
  }

  async lookupSingle(context: Context): Promise<Response> {
    const id = context.req.query("id");
    if (id === undefined) {
      throw new ApiError(
        400,
        "invalid_request",
        "Expected a registry skill ID",
      );
    }
    return context.json(
      await this.guardRegistryUpstream(() => resolveRegistrySkillById(id)),
    );
  }

  async lookupBatch(context: Context): Promise<Response> {
    const { ids } = await parseJsonOrThrow(
      context,
      registrySkillEntriesRequestSchema,
      "Expected registry skill ids",
    );
    const settled = await Promise.allSettled(
      Array.from(new Set(ids), (id) => resolveRegistrySkillById(id)),
    );
    const entries: RegistrySkill[] = settled.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    return context.json({ entries });
  }

  async repositoryStars(context: Context): Promise<Response> {
    const source = context.req.query("source");
    if (
      !isAcceptableRegistrySource(source) ||
      githubRepoForSource(source) === null
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "Expected a valid GitHub repository source",
      );
    }
    const stars = await fetchRegistryRepositoryStars(source);
    if (stars === null) {
      throw new ApiError(
        503,
        "registry_repository_stars_unavailable",
        "GitHub repository stars are unavailable",
      );
    }
    return context.json({ stars });
  }

  async detail(context: Context): Promise<Response> {
    const source = context.req.query("source");
    const skillId = context.req.query("skillId");
    if (
      !isAcceptableRegistrySource(source) ||
      hasUnsafePathSegment(source) ||
      skillId === undefined ||
      !REGISTRY_SKILL_NAME_PATTERN.test(skillId)
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "Expected a valid source and skillId",
      );
    }
    const detail = await this.guardRegistryUpstream(() =>
      fetchRegistrySkillDetail(source, skillId),
    );
    if (!hasLoadableSkillContent(detail)) {
      throw new ApiError(
        404,
        "registry_skill_unavailable",
        "Registry skill source is unavailable",
      );
    }
    return context.json(detail);
  }

  async install(context: Context): Promise<Response> {
    const { registrySkillId } = await parseJsonOrThrow(
      context,
      registrySkillInstallRequestSchema,
      "Expected registrySkillId",
    );
    const entry = await resolveRegistrySkillById(registrySkillId);
    const installed = await installServerRegistrySkill({
      dataDir: this.deps.config.dataDir,
      packageRef: packageRefForSource(entry.source),
      registrySkillId: entry.id,
      skillId: entry.skillId,
      userSkillsRootPath: this.deps.config.userSkillsRootPath,
    });
    invalidateCommandCatalog();
    void noteSkillDone(this.deps).catch(() => {});

    const cloudSync = await cloudroom(this.deps)
      .syncSkillNow(entry.skillId)
      .catch((error: unknown) => {
        this.deps.logger.warn(
          { error },
          "Added skill could not be synced to cloud sandboxes",
        );
        return { skippedOwner: null };
      });

    return context.json({
      ok: true,
      ...installed,
      ...(cloudSync.skippedOwner
        ? { cloudSkippedOwner: cloudSync.skippedOwner }
        : {}),
    });
  }

  private async guardRegistryUpstream<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError && error.status < 500) {
        throw error;
      }
      this.deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        "skills.sh registry fetch failed",
      );
      throw new ApiError(
        503,
        "skills_registry_unavailable",
        "skills.sh is unavailable",
      );
    }
  }
}
