import {
  createThreadSection,
  deleteThreadSection,
  normalizeThreadSectionName,
  renameThreadSection,
} from "@cloudroom/db";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";

const SECTION_ERROR_SPECS = {
  duplicate: {
    code: "section_name_conflict",
    message: "Section name already exists",
    status: 409,
  },
  empty_name: {
    code: "invalid_request",
    message: "Section name cannot be empty",
    status: 400,
  },
  not_found: {
    code: "section_not_found",
    message: "Section not found",
    status: 404,
  },
} as const;

function failSection(reason: keyof typeof SECTION_ERROR_SPECS): never {
  const spec = SECTION_ERROR_SPECS[reason];
  throw new ApiError(spec.status, spec.code, spec.message);
}

function normalizeRequiredSectionName(raw: string): string {
  const normalized = normalizeThreadSectionName(raw);
  return normalized ? normalized : failSection("empty_name");
}

export function registerThreadSectionRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const { create, delete: remove, update } = publicApiRoutes.threadSections;

  router.post(create, (context, payload) => {
    const result = createThreadSection(deps.db, deps.hub, {
      name: normalizeRequiredSectionName(payload.name),
    });
    if (result.status !== "created") {
      failSection(result.status);
    }
    return context.json(result.section, 201);
  });

  router.patch(update, (context, payload) => {
    const result = renameThreadSection(deps.db, deps.hub, {
      id: payload.id,
      name: normalizeRequiredSectionName(payload.name),
    });
    if (result.status !== "renamed") {
      failSection(result.status);
    }
    return context.json(result.result);
  });

  router.del(remove, (context, payload) => {
    const deleted = deleteThreadSection(deps.db, deps.hub, { id: payload.id });
    return deleted ? context.json(deleted) : failSection("not_found");
  });
}
