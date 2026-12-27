import {
  desktopBrowserAcquireRequestSchema,
  desktopBrowserCreateRequestSchema,
  desktopBrowserImportCookiesRequestSchema,
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import type { Context, Hono } from "hono";
import { browserRequestProblem } from "../browser-request-guard.js";
import { ApiError } from "../errors.js";
import {
  acquireDesktopBrowserControl,
  captureDesktopBrowserTab,
  createDesktopBrowserTab,
  desktopBrowserTabAction,
  importDesktopBrowserCookies,
  listDesktopBrowserImportSources,
  listDesktopBrowserInstances,
  listDesktopBrowserTabs,
  openDesktopBrowserConnection,
  releaseDesktopBrowserControl,
} from "../services/desktop-browsers.js";
import type { AppDeps } from "../types.js";

function installBrowserOriginGuard(
  app: Hono,
  deps: AppDeps,
  paths: readonly string[],
): void {
  const middleware = async (context: Context, next: () => Promise<void>) => {
    const issue = browserRequestProblem(context, deps, {
      requireJsonForMutation: true,
    });
    if (issue) {
      const code =
        issue.status === 403 ? "forbidden_origin" : "unsupported_media_type";
      throw new ApiError(issue.status, code, issue.error);
    }
    await next();
  };
  for (const routePath of paths) {
    app.use(routePath, middleware);
  }
}

export function registerDesktopBrowserRoutes(app: Hono, deps: AppDeps): void {
  const endpoints = publicApiRoutes.desktopBrowsers;
  installBrowserOriginGuard(
    app,
    deps,
    Object.values(endpoints).map((entry) => entry.path),
  );

  const router = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (message) =>
      new ApiError(400, "invalid_request", message),
  });

  const respondNoStore = async <T>(
    context: {
      header(name: string, value: string): void;
      json(body: T): Response;
    },
    work: Promise<T>,
  ) => {
    context.header("Cache-Control", "no-store");
    return context.json(await work);
  };

  router.post(endpoints.listInstances, async (c, body) =>
    c.json(await listDesktopBrowserInstances(deps, body.hostId)),
  );
  router.post(endpoints.listTabs, async (c, body) =>
    c.json(await listDesktopBrowserTabs(deps, body)),
  );
  router.post(endpoints.createTab, async (c, body) =>
    c.json(
      await createDesktopBrowserTab(
        deps,
        desktopBrowserCreateRequestSchema.parse(body),
      ),
    ),
  );
  router.post(endpoints.acquireControl, async (c, body) =>
    c.json(
      await acquireDesktopBrowserControl(
        deps,
        desktopBrowserAcquireRequestSchema.parse(body),
      ),
    ),
  );
  router.post(endpoints.openConnection, (c, body) =>
    respondNoStore(c, openDesktopBrowserConnection(deps, body)),
  );
  router.post(endpoints.releaseControl, async (c, body) =>
    c.json(await releaseDesktopBrowserControl(deps, body, true)),
  );
  router.post(endpoints.captureTab, (c, body) =>
    respondNoStore(c, captureDesktopBrowserTab(deps, body)),
  );
  router.post(endpoints.revealTab, async (c, body) =>
    c.json(await desktopBrowserTabAction(deps, body, "reveal")),
  );
  router.post(endpoints.closeTab, async (c, body) =>
    c.json(await desktopBrowserTabAction(deps, body, "close")),
  );
  router.post(endpoints.listImportSources, async (c, body) =>
    c.json(await listDesktopBrowserImportSources(deps, body)),
  );
  router.post(endpoints.importCookies, (c, body) =>
    respondNoStore(
      c,
      importDesktopBrowserCookies(
        deps,
        desktopBrowserImportCookiesRequestSchema.parse(body),
      ),
    ),
  );
}
