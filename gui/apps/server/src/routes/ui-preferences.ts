import {
  isUiPreferenceKey,
  parseUiPreferenceValue,
  UI_PREFERENCE_KEYS,
  type UiPreferenceKey,
} from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  readUiPreferences,
  resetUiPreference,
  writeUiPreference,
} from "../services/system/ui-preferences.js";
import type { AppDeps } from "../types.js";

class UiPreferencesController {
  constructor(private readonly deps: AppDeps) {}

  listAll() {
    return { preferences: readUiPreferences(this.deps) };
  }

  update(rawKey: string, value: unknown, expectedRevision: number) {
    const key = this.requireKey(rawKey);
    const validated = parseUiPreferenceValue(key, value);
    if (!validated.success) {
      throw new ApiError(
        400,
        "invalid_request",
        `Invalid value for UI preference '${key}': ${validated.message}`,
      );
    }
    const outcome = writeUiPreference(this.deps, {
      expectedRevision,
      key,
      value: validated.value,
    });
    if (outcome.outcome === "conflict") {
      throw new ApiError(
        409,
        "ui_preference_conflict",
        "UI preference changed on another client",
        { details: { currentRevision: outcome.revision } },
      );
    }
    return { key, ...outcome.entry };
  }

  reset(rawKey: string) {
    const key = this.requireKey(rawKey);
    return { key, ...resetUiPreference(this.deps, key) };
  }

  private requireKey(rawKey: string): UiPreferenceKey {
    if (isUiPreferenceKey(rawKey)) {
      return rawKey;
    }
    throw new ApiError(
      404,
      "ui_preference_not_found",
      `Unknown UI preference '${rawKey}'. Known preferences: ${UI_PREFERENCE_KEYS.join(", ")}.`,
    );
  }
}

export function registerUiPreferenceRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const controller = new UiPreferencesController(deps);
  const {
    resetUiPreference: resetRoute,
    uiPreferences,
    updateUiPreference,
  } = publicApiRoutes.system;

  router.get(uiPreferences, (context) => context.json(controller.listAll()));
  router.put(updateUiPreference, (context, payload) =>
    context.json(
      controller.update(
        context.req.param("key"),
        payload.value,
        payload.expectedRevision,
      ),
    ),
  );
  router.del(resetRoute, (context) =>
    context.json(controller.reset(context.req.param("key"))),
  );
}
