import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import type { AppDeps } from "../types.js";

export function registerTerminalRoutes(app: Hono, deps: AppDeps): void {
  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });
  const endpoints = publicApiRoutes.terminals;
  const service = deps.terminalSessions;

  router.get(endpoints.list, (context, query) =>
    context.json({ sessions: service.listTerminals({ query }) }),
  );

  router.post(endpoints.create, async (context, payload) =>
    context.json(await service.createTerminal({ payload }), 201),
  );

  router.get(endpoints.get, (context) =>
    context.json(
      service.getTerminal({ terminalId: context.req.param("terminalId") }),
    ),
  );

  router.patch(endpoints.update, (context, payload) =>
    context.json(
      service.renameTerminal({
        payload,
        terminalId: context.req.param("terminalId"),
      }),
    ),
  );

  router.post(endpoints.restart, async (context) =>
    context.json(
      await service.restartTerminal({
        terminalId: context.req.param("terminalId"),
      }),
      201,
    ),
  );

  router.post(endpoints.close, async (context, payload) =>
    context.json(
      await service.closeTerminal({
        payload,
        terminalId: context.req.param("terminalId"),
      }),
    ),
  );

  router.post(endpoints.input, (context, payload) =>
    context.json(
      service.sendTerminalInput({
        payload,
        terminalId: context.req.param("terminalId"),
      }),
    ),
  );

  router.post(endpoints.resize, (context, payload) =>
    context.json(
      service.resizeTerminal({
        payload,
        terminalId: context.req.param("terminalId"),
      }),
    ),
  );

  router.get(endpoints.output, async (context, query) =>
    context.json(
      await service.readTerminalOutput({
        query,
        terminalId: context.req.param("terminalId"),
      }),
    ),
  );
}
