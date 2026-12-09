import { stat } from "node:fs/promises";
import path from "node:path";
import { getProjectSourceByHost } from "@cloudroom/db";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { isColocatedPrimaryHost } from "../hosts/local-file-stream.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";

/** Checked in order. `.cloudroom/logo.*` lets a user (or agent) pick a logo for any folder. */
const LOGO_FILES = [
  ".cloudroom/logo.svg",
  ".cloudroom/logo.png",
  ".cloudroom/logo.jpg",
  ".cloudroom/logo.webp",
  "logo.svg",
  "logo.png",
  "icon.svg",
  "icon.png",
  "favicon.svg",
  "favicon.png",
  "favicon.ico",
  "public/favicon.svg",
  "public/logo.svg",
  "public/logo.png",
  "public/icon.svg",
  "public/icon.png",
  "public/apple-touch-icon.png",
  "public/favicon.png",
  "public/favicon.ico",
  "app/icon.svg",
  "app/icon.png",
  "app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "src/app/favicon.ico",
  "static/favicon.svg",
  "static/favicon.png",
  "static/favicon.ico",
  "assets/logo.svg",
  "assets/logo.png",
  "assets/icon.png",
  "branding/logo.svg",
  "branding/logo.png",
  ".github/logo.svg",
  ".github/logo.png",
  "docs/logo.svg",
  "docs/logo.png",
  "web/app/icon.svg",
  "web/app/icon.png",
  "web/public/favicon.svg",
  "web/public/favicon.ico",
];
const MAX_LOGO_BYTES = 1024 * 1024;
const CACHE_MS = 5 * 60 * 1000;
const cache = new Map<string, { at: number; logo: ProjectLogo | null }>();

export interface ProjectLogo {
  hostId: string;
  path: string;
  rootPath: string;
}

/** Finds a logo file in the project's folder on this machine. Never wakes or calls another host. */
export async function findProjectLogo(
  deps: Pick<LoggedWorkSessionDeps, "config" | "db" | "hub">,
  projectId: string,
): Promise<ProjectLogo | null> {
  const hostId = readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir });
  if (hostId === null || !isColocatedPrimaryHost(deps, hostId)) return null;
  const source = getProjectSourceByHost(deps.db, projectId, hostId);
  if (!source || source.type !== "local_path") return null;
  const key = `${projectId}\0${source.path}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.logo;
  let logo: ProjectLogo | null = null;
  for (const file of LOGO_FILES) {
    const info = await stat(path.join(source.path, file)).catch(() => null);
    if (info?.isFile() && info.size > 0 && info.size <= MAX_LOGO_BYTES) {
      logo = { hostId, path: path.join(source.path, file), rootPath: source.path };
      break;
    }
  }
  cache.set(key, { at: Date.now(), logo });
  return logo;
}
