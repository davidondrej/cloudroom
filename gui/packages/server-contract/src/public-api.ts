import type { ApiSchema } from "@cloudroom/host-daemon-contract/routes";
import { desktopBrowserRoutes } from "./desktop-browsers.js";
import { environmentRoutes } from "./environments.js";
import { filePreviewRoutes, fileRoutes } from "./files.js";
import { hostRoutes } from "./hosts.js";
import { projectRoutes, threadSectionRoutes } from "./projects.js";
import { systemRoutes } from "./system.js";
import { terminalRoutes } from "./terminals.js";
import { queueRoutes, threadRoutes } from "./threads.js";

/** Every call the server answers under /api/v1. */
export const publicApiRoutes = {
  projects: projectRoutes,
  files: fileRoutes,
  filePreviews: filePreviewRoutes,
  desktopBrowsers: desktopBrowserRoutes,
  hosts: hostRoutes,
  terminals: terminalRoutes,
  environments: environmentRoutes,
  threadSections: threadSectionRoutes,
  threads: threadRoutes,
  queue: queueRoutes,
  system: systemRoutes,
};
export type PublicApiSchema = ApiSchema<typeof publicApiRoutes>;
