import {
  type PublicApiSchema,
  publicApiRoutes,
  typedRoutes,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  closeTerminal,
  getTerminal,
  listTerminals,
  openTerminal,
  readTerminal,
  renameTerminal,
  resizeTerminal,
  restartTerminal,
  typeInto,
} from "../services/terminals/terminals.js";
import type { AppDeps } from "../types.js";

export function registerTerminalRoutes(app: Hono, deps: AppDeps): void {
  const { terminals } = publicApiRoutes;
  const { get, patch, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  get(terminals.list, (c, query) =>
    c.json({ sessions: listTerminals(deps, query) }),
  );
  post(terminals.create, async (c, request) =>
    c.json(await openTerminal(deps, request), 201),
  );
  get(terminals.get, (c) =>
    c.json(getTerminal(deps, c.req.param("terminalId"))),
  );
  patch(terminals.update, (c, { title }) =>
    c.json(renameTerminal(deps, c.req.param("terminalId"), title)),
  );
  post(terminals.restart, async (c) =>
    c.json(await restartTerminal(deps, c.req.param("terminalId")), 201),
  );
  post(terminals.close, (c, request) =>
    c.json(closeTerminal(deps, c.req.param("terminalId"), request)),
  );
  post(terminals.input, (c, { dataBase64 }) =>
    c.json(typeInto(deps, c.req.param("terminalId"), dataBase64)),
  );
  post(terminals.resize, (c, size) =>
    c.json(resizeTerminal(deps, c.req.param("terminalId"), size)),
  );
  get(terminals.output, async (c, query) =>
    c.json(await readTerminal(deps, c.req.param("terminalId"), query)),
  );
}
