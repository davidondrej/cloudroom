import type { Hono } from "hono";
import type { AppDeps } from "../../types.js";
import { registerThreadActionRoutes } from "./actions.js";
import { registerThreadBaseRoutes } from "./base.js";
import { registerThreadDataRoutes } from "./data.js";
import { registerThreadInteractionRoutes } from "./interactions.js";
import { registerThreadTabRoutes } from "./tabs.js";

const THREAD_ROUTE_REGISTRARS = [
  registerThreadBaseRoutes,
  registerThreadActionRoutes,
  registerThreadDataRoutes,
  registerThreadInteractionRoutes,
  registerThreadTabRoutes,
] as const;

export function registerThreadRoutes(app: Hono, deps: AppDeps): void {
  for (const register of THREAD_ROUTE_REGISTRARS) {
    register(app, deps);
  }
}
