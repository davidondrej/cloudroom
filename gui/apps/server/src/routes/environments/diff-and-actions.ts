import type { PublicApiSchema, typedRoutes } from "@cloudroom/server-contract";
import type { AppDeps } from "../../types.js";
import { registerEnvironmentActionRoutes } from "./action-routes.js";
import {
  registerEnvironmentDiffRoutes,
  toWorkspaceDiffTarget,
} from "./diff-routes.js";

export { toWorkspaceDiffTarget };

export function registerEnvironmentDiffAndActionRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  registerEnvironmentDiffRoutes(router, deps);
  registerEnvironmentActionRoutes(router, deps);
}
