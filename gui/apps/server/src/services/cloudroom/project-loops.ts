import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { getAppSettings, getProject } from "@cloudroom/db";
import { isExperiment, PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { ensureDataTempDir } from "@cloudroom/process-utils";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { cloudroomSystemPrompt } from "../threads/custom-instructions.js";
import { resolveClaudeAutoCompactWindowForCloud } from "./host-bridge.js";
import { helperConfig, macAccess } from "./previews.js";
import { envRefusal, cloudRepository, localFiles, localProjectPath, pack, projectRemote, workspaceId, workspaceName } from "./project-copy.js";

type Deps = Pick<AppDeps, "db" | "hub" | "config">;
// The web's limit for a loop's packed .env files (web/lib/cloud-start.ts ENV_LIMIT).
const ENV_LIMIT = 256_000 / 4 * 3; // Packed bytes before base64 encoding.

/** A project's .env files on this Mac, packed like a Cloud thread's copy: base64 of a .tgz. Empty when the folder has
 *  none, or when they are other projects' secrets (#1120), so a copy saved before is replaced; null when there is no folder
 *  or it can't be read, so nothing replaces the loops' saved copy. Listed and packed from the folder's real path,
 *  resolved once, so a folder swapped for a link meanwhile sends nothing (`pack`). */
export async function packedEnv(root: string | undefined, repository: string | null, dataDir: string, secrets?: string[]): Promise<string | null> {
  if (!root) return null;
  if (envRefusal(root, repository)) return "";
  const top = await realpath(root).catch(() => null);
  const files = top === null ? null : await localFiles(top, "env").catch(() => null);
  if (top === null || files === null) return null;
  if (!files.length) return "";
  const dir = await mkdtemp(join(ensureDataTempDir(dataDir), "cloudroom-loop-env-"));
  try {
    const archive = join(dir, "env.tgz");
    if (!(await pack(top, files, archive)).packed.length) return "";
    if ((await stat(archive)).size > ENV_LIMIT) {
      if (secrets && (!secrets.includes(".env") || isExperiment(secrets))) return null;
      throw new ApiError(400, "cloud_automation", "The project's .env files are too large to copy (over 190 KB).");
    }
    return (await readFile(archive)).toString("base64");
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** What a Cloud loop made from a project needs, which a Cloud thread start sends too (ADR 20261101-004659): its GitHub repo,
 *  folder, .env files, and the app's system prompt and guards. The website adds the agent. */
export async function projectLoopSettings(deps: Deps, projectId: string, vps: boolean, model?: string, secrets?: string[]): Promise<Record<string, unknown>> {
  const project = getProject(deps.db, projectId);
  if (!project) throw new ApiError(404, "cloud_automation", "Project not found.");
  const root = localProjectPath(deps, project.id);
  // The folder's repo, so a loop made after its origin changed never clones the old one (#2548).
  const repository = cloudRepository(await projectRemote(deps, project, root));
  if (!repository) throw new ApiError(400, "cloud_automation", "This project needs a GitHub or GitLab.com remote. Create its Cloud loop from a Cloud thread in it instead.");
  const settings = getAppSettings(deps.db), systemPrompt = cloudroomSystemPrompt(deps.db, "cloud", { vps });
  const env = await packedEnv(root, repository, deps.config.dataDir, secrets);
  const autoCompactWindow = await resolveClaudeAutoCompactWindowForCloud("loop", projectId, model ?? "", () => {});
  return {
    repository, workspace: workspaceId(project.id), folder: workspaceName(project.name), project_name: project.name,
    ...(env === null ? {} : { env }),
    ...(autoCompactWindow && autoCompactWindow >= 100_000 ? { auto_compact_window: autoCompactWindow } : {}),
    start: {
      command_guard_enabled: settings.commandGuardEnabled,
      strip_ai_co_authors: settings.stripAiCoAuthorsEnabled,
      ...(settings.codexContextWindow !== null ? { codex_context_window: settings.codexContextWindow } : {}),
      ...(systemPrompt ? { system_prompt: systemPrompt } : {}),
    },
  };
}

const sentEnv = new Map<string, string>();
/** At each Cloud thread start in a project, its loops get the project's current .env files, sent only when they
 *  changed since the last send (fixes #680). Never blocks or fails the start. */
export function syncLoopEnv(deps: Deps, sandboxes: { automations(body: Record<string, unknown>): Promise<unknown> }, projectId: string | null | undefined): void {
  if (!projectId) return;
  void (async () => {
    const root = localProjectPath(deps, projectId);
    if (!root) return;
    const env = await packedEnv(root, cloudRepository(getProject(deps.db, projectId)?.gitRemoteUrl ?? null), deps.config.dataDir);
    if (env === null) return;
    const hash = createHash("sha256").update(env).digest("hex");
    if (sentEnv.get(projectId) === hash) return;
    await sandboxes.automations({ action: "env", project: projectId, env });
    sentEnv.set(projectId, hash);
  })().catch((error: unknown) => console.warn(`The project's loops did not get its .env files: ${error instanceof Error ? error.message : String(error)}`));
}

/** A Cloud loop's home: the one computer its runs use for Mac commands (docs/scopes/local-access.md). */
type LoopHome = { device: string; picker: string; name: string };
export type HomedLoop = { id: string; session_id?: string | null; new_thread?: boolean; allow_mac?: boolean | null; project_id?: string | null; computer?: LoopHome };

/** This computer as a loop's home, or null before its helper is set up and while its computer access is off. */
export async function loopHome(deps: Deps, sandboxes: { computerIdentity(): Promise<{ name: string } | null> }): Promise<LoopHome | null> {
  const [helper, access, me] = await Promise.all([helperConfig(deps), macAccess(deps), sandboxes.computerIdentity()]);
  return helper?.device && helper.computer && me && access && access !== "off" ? { device: helper.device, picker: helper.computer, name: me.name } : null;
}

const adopted = new Set<string>();
/** Makes this computer the home of its loops that have none: one just `made` here, or one in its own projects, like a
 *  Cloud agent's (each computer has its own project IDs, #237). Saved in the background, one try per loop and app run. */
export function adoptLoops(deps: Pick<Deps, "db">, sandboxes: { automations(body: Record<string, unknown>): Promise<unknown> }, home: LoopHome, loops: HomedLoop[], made: boolean): void {
  const ours = ({ project_id: id }: HomedLoop) => made || Boolean(id && id !== PERSONAL_PROJECT_ID && getProject(deps.db, id));
  const homeless = loops.filter((loop) => loop.new_thread && loop.allow_mac !== false && !loop.computer && !adopted.has(loop.id) && ours(loop));
  for (const loop of homeless) { loop.computer = home; adopted.add(loop.id); }
  void (async () => { for (const { id } of homeless) await sandboxes.automations({ action: "update", id, computer: home }).catch(() => {}); })();
}
