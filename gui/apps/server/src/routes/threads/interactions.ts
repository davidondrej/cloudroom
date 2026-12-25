import { PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import { isHumanClick } from "../../human-click.js";
import { getGateAuthKind } from "../../request-context.js";
import { requirePublicThread } from "../../services/lib/entity-lookup.js";
import type { AppDeps } from "../../types.js";

const INTERACTION_ID_SCHEMA = z
  .string()
  .regex(/^pint_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/);

/**
 * High-trust plugin cards (GPU spend per ADR 0331, DeepAPI spend, computer-use approvals, and
 * Connect Mac-command host picker per #232) require a verified desktop human
 * click or signed-in Connect phone session, never a remote machine or forged call.
 */
const USER_ONLY_INTERACTION_PLUGINS: ReadonlySet<string> = new Set([
  "gpu",
  "computer-use",
  "connect",
  "accounts",
]);

function validateInteractionId(raw: string): string {
  const checked = INTERACTION_ID_SCHEMA.safeParse(raw);
  if (!checked.success) {
    throw new ApiError(
      400,
      "invalid_request",
      "Invalid pending interaction id",
    );
  }
  return checked.data;
}

function assertInteractiveCardCallerAllowed(
  deps: AppDeps,
  context: Parameters<typeof getGateAuthKind>[0] &
    Parameters<typeof isHumanClick>[0] & {
      req: { header(name: string): string | undefined };
    },
  origin: { kind: string; pluginId?: string } | null | undefined,
): void {
  if (
    origin?.kind !== "plugin" ||
    !origin.pluginId ||
    !USER_ONLY_INTERACTION_PLUGINS.has(origin.pluginId)
  ) {
    return;
  }

  const isMachineCaller = getGateAuthKind(context) === "machine";
  const lacksDevOriginFallback =
    deps.config.humanClickPublicKey === undefined &&
    !context.req.header("origin");

  if (isMachineCaller || !isHumanClick(context) || lacksDevOriginFallback) {
    throw new ApiError(
      403,
      "invalid_request",
      "Only the user can answer this card, in the Cloudroom app.",
    );
  }
}

export function registerThreadInteractionRoutes(
  app: Hono,
  deps: AppDeps,
): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const endpoints = publicApiRoutes.threads;

  router.get(endpoints.interactions, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    return context.json(
      deps.pendingInteractions.listPendingThreadInteractions(thread.id),
    );
  });

  router.get(endpoints.interaction, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const interactionId = validateInteractionId(
      context.req.param("interactionId"),
    );
    return context.json(
      deps.pendingInteractions.getThreadInteraction({
        interactionId,
        threadId: thread.id,
      }),
    );
  });

  router.post(endpoints.resolveInteraction, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const interactionId = validateInteractionId(
      context.req.param("interactionId"),
    );
    return context.json(
      deps.pendingInteractions.resolvePendingInteraction({
        interactionId,
        resolution: payload,
        threadId: thread.id,
      }),
    );
  });

  router.post(endpoints.respondToInteraction, (context, payload) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const interactionId = validateInteractionId(
      context.req.param("interactionId"),
    );
    const existing = deps.pendingInteractions.getThreadInteraction({
      interactionId,
      threadId: thread.id,
    });

    assertInteractiveCardCallerAllowed(deps, context, existing.origin);

    const payloadSize = Buffer.byteLength(
      JSON.stringify(payload.value),
      "utf8",
    );
    if (payloadSize > PLUGIN_INTERACTION_MAX_PAYLOAD_BYTES) {
      throw new ApiError(
        413,
        "invalid_request",
        "Interaction response exceeds 64 KiB",
      );
    }

    return context.json(
      deps.pendingInteractions.respondToInteraction({
        interactionId,
        threadId: thread.id,
        value: payload.value,
      }),
    );
  });

  router.post(endpoints.cancelInteraction, (context) => {
    const thread = requirePublicThread(deps.db, context.req.param("id"));
    const interactionId = validateInteractionId(
      context.req.param("interactionId"),
    );
    return context.json(
      deps.pendingInteractions.cancelPluginInteraction({
        interactionId,
        reason: "user",
        threadId: thread.id,
      }),
    );
  });
}
