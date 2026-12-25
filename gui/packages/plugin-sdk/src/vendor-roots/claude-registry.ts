import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  ExperimentalClaudePluginRoots,
  ExperimentalClaudePluginRootsArgs,
  ExperimentalVendorPlugin,
} from "../vendor-plugin-roots.js";
import {
  isInsideRoot,
  walkVendorPluginRoots,
  type VendorRootOrigin,
} from "./plugin-walk.js";

const CLAUDE_FOLDER = ".claude";
const MANIFEST_REL_PATH = path.join(".claude-plugin", "plugin.json");
const INSTALLED_REGISTRY_FILE = "installed_plugins.json";

const installScopeSchema = z.enum(["managed", "project", "local", "user"]);
type InstallScope = z.infer<typeof installScopeSchema>;

const settingsFileSchema = z
  .object({
    enabledPlugins: z.record(z.string(), z.boolean()).optional(),
  })
  .passthrough();

const installedEntrySchema = z
  .object({
    gitCommitSha: z.string().nullable().optional(),
    installPath: z.string().min(1),
    scope: installScopeSchema,
  })
  .passthrough();

const installedRegistrySchema = z
  .object({
    plugins: z.record(z.string(), z.array(installedEntrySchema)),
  })
  .passthrough();

const pathListSchema = z.union([z.string(), z.array(z.string())]);

const pluginManifestSchema = z
  .object({
    name: z.string().min(1).optional(),
    defaultEnabled: z.boolean().optional(),
    skills: pathListSchema.optional(),
    commands: pathListSchema.optional(),
  })
  .passthrough();
type ParsedManifest = z.infer<typeof pluginManifestSchema>;

const uuidStringSchema = z
  .string()
  .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);

const accountConfigSchema = z.object({
  oauthAccount: z
    .object({
      organizationUuid: uuidStringSchema,
      accountUuid: uuidStringSchema,
    })
    .nullish()
    .catch(null),
});

const syncedManifestSchema = z.object({
  plugins: z.array(
    z
      .object({
        name: z.string(),
        generation: z.number().int().min(2).optional().catch(undefined),
      })
      .nullable()
      .catch(null),
  ),
});

interface ClaudeDirectories {
  readonly claudeDir: string;
  readonly cwd: string | null;
  readonly homeDir: string;
}

interface InstalledRecord {
  readonly id: string;
  readonly installPath: string;
  readonly scope: InstallScope;
  readonly gitCommitSha: string | null;
}

function expandHomePath(homeDir: string, rawPath: string): string {
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return path.resolve(homeDir, rawPath);
}

function computeClaudeConfigDir(
  homeDir: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const override = env.CLAUDE_CONFIG_DIR?.trim();
  return override
    ? expandHomePath(homeDir, override)
    : path.join(homeDir, CLAUDE_FOLDER);
}

async function loadValidatedJson<T>(
  filePath: string,
  schema: z.ZodType<T>,
): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function listDirSafe(dirPath: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function hasRegularManifest(dirPath: string): Promise<boolean> {
  try {
    const info = await fs.lstat(path.join(dirPath, MANIFEST_REL_PATH));
    return info.isFile();
  } catch {
    return false;
  }
}

function loadPluginManifest(dirPath: string): Promise<ParsedManifest | null> {
  return loadValidatedJson(
    path.join(dirPath, MANIFEST_REL_PATH),
    pluginManifestSchema,
  );
}

function splitMarketplaceId(
  fullId: string,
): { pluginName: string; marketplace: string } | null {
  const at = fullId.lastIndexOf("@");
  if (at <= 0 || at === fullId.length - 1) return null;
  return {
    pluginName: fullId.slice(0, at),
    marketplace: fullId.slice(at + 1),
  };
}

function checkEnabled(
  overrides: ReadonlyMap<string, boolean>,
  pluginKey: string,
  manifest: ParsedManifest,
): boolean {
  return overrides.get(pluginKey) ?? manifest.defaultEnabled ?? true;
}

function buildVendorEntry(
  rootPath: string,
  name: string,
  origin: VendorRootOrigin,
  manifest: ParsedManifest,
): ExperimentalVendorPlugin {
  return {
    rootPath,
    name,
    origin,
    skills: manifest.skills,
    commands: manifest.commands,
  };
}

async function loadEnabledOverrides(
  dirs: ClaudeDirectories,
): Promise<ReadonlyMap<string, boolean>> {
  const paths = [path.join(dirs.claudeDir, "settings.json")];
  if (dirs.cwd !== null) {
    paths.push(
      path.join(dirs.cwd, CLAUDE_FOLDER, "settings.json"),
      path.join(dirs.cwd, CLAUDE_FOLDER, "settings.local.json"),
    );
  }
  const merged = new Map<string, boolean>();
  for (const file of paths) {
    const parsed = await loadValidatedJson(file, settingsFileSchema);
    if (!parsed?.enabledPlugins) continue;
    for (const [id, enabled] of Object.entries(parsed.enabledPlugins)) {
      merged.set(id, enabled);
    }
  }
  return merged;
}

async function loadInstalledRecords(
  dirs: ClaudeDirectories,
): Promise<InstalledRecord[]> {
  const filePath = path.join(
    dirs.claudeDir,
    "plugins",
    INSTALLED_REGISTRY_FILE,
  );
  const registry = await loadValidatedJson(filePath, installedRegistrySchema);
  if (!registry) return [];

  const records: InstalledRecord[] = [];
  for (const [id, list] of Object.entries(registry.plugins)) {
    for (const item of list) {
      records.push({
        id,
        installPath: expandHomePath(dirs.homeDir, item.installPath),
        scope: item.scope,
        gitCommitSha: item.gitCommitSha ?? null,
      });
    }
  }
  return records;
}

async function locateCachedPluginDir(
  dirs: ClaudeDirectories,
  record: InstalledRecord,
): Promise<string | null> {
  const parsedId = splitMarketplaceId(record.id);
  if (!parsedId) return null;

  const cacheDir = path.join(
    dirs.claudeDir,
    "plugins",
    "cache",
    parsedId.marketplace,
    parsedId.pluginName,
  );
  const candidates: Array<{ rootPath: string; mtimeMs: number }> = [];
  for (const dirent of await listDirSafe(cacheDir)) {
    if (!dirent.isDirectory()) continue;
    const candidate = path.join(cacheDir, dirent.name);
    if (!(await hasRegularManifest(candidate))) continue;
    try {
      const info = await fs.stat(candidate);
      candidates.push({ rootPath: candidate, mtimeMs: info.mtimeMs });
    } catch {
      continue;
    }
  }

  const prefix = record.gitCommitSha?.slice(0, 12);
  if (prefix) {
    const matched = candidates.find((c) =>
      path.basename(c.rootPath).startsWith(prefix),
    );
    if (matched) return matched.rootPath;
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.rootPath ?? null;
}

async function collectRegistryPlugins(
  dirs: ClaudeDirectories,
  overrides: ReadonlyMap<string, boolean>,
): Promise<ExperimentalVendorPlugin[]> {
  const results: ExperimentalVendorPlugin[] = [];
  for (const record of await loadInstalledRecords(dirs)) {
    const isProjectScoped =
      record.scope === "project" || record.scope === "local";
    if (
      isProjectScoped &&
      (dirs.cwd === null || !isInsideRoot(dirs.cwd, record.installPath))
    ) {
      continue;
    }

    const rootPath = (await hasRegularManifest(record.installPath))
      ? record.installPath
      : await locateCachedPluginDir(dirs, record);
    if (rootPath === null) continue;

    const manifest = await loadPluginManifest(rootPath);
    if (!manifest || !checkEnabled(overrides, record.id, manifest)) continue;

    const parsedId = splitMarketplaceId(record.id);
    const name =
      manifest.name ?? parsedId?.pluginName ?? path.basename(rootPath);
    results.push(
      buildVendorEntry(
        rootPath,
        name,
        isProjectScoped ? "project" : "user",
        manifest,
      ),
    );
  }
  return results;
}

async function isDropInPluginDir(
  entry: Dirent,
  entryPath: string,
  origin: VendorRootOrigin,
): Promise<boolean> {
  if (entry.isDirectory()) {
    return hasRegularManifest(entryPath);
  }
  if (!entry.isSymbolicLink() || origin !== "user") {
    return false;
  }
  try {
    const target = await fs.stat(entryPath);
    return target.isDirectory() && (await hasRegularManifest(entryPath));
  } catch {
    return false;
  }
}

async function collectDropInSkillsDirPlugins(
  skillsRoot: string,
  origin: VendorRootOrigin,
  overrides: ReadonlyMap<string, boolean>,
): Promise<ExperimentalVendorPlugin[]> {
  const entries = (await listDirSafe(skillsRoot)).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const results: ExperimentalVendorPlugin[] = [];
  for (const entry of entries) {
    const candidateDir = path.join(skillsRoot, entry.name);
    if (!(await isDropInPluginDir(entry, candidateDir, origin))) continue;
    const manifest = await loadPluginManifest(candidateDir);
    if (!manifest) continue;
    const name = manifest.name ?? entry.name;
    if (!checkEnabled(overrides, `${name}@skills-dir`, manifest)) continue;
    results.push(buildVendorEntry(candidateDir, name, origin, manifest));
  }
  return results;
}

async function isAccountSyncDisabled(
  dirs: ClaudeDirectories,
): Promise<boolean> {
  const checkFiles = [path.join(dirs.claudeDir, "settings.json")];
  if (dirs.cwd !== null) {
    checkFiles.push(path.join(dirs.cwd, CLAUDE_FOLDER, "settings.local.json"));
  }
  for (const file of checkFiles) {
    const settings = await loadValidatedJson(file, settingsFileSchema);
    if (settings?.syncClaudeAiPlugins === false) {
      return true;
    }
  }
  return false;
}

async function loadSyncedAccountBucket(
  dirs: ClaudeDirectories,
  env: ExperimentalClaudePluginRootsArgs["env"],
): Promise<string | null> {
  const legacyCfg = await loadValidatedJson(
    path.join(dirs.claudeDir, ".config.json"),
    accountConfigSchema,
  );
  const globalDir = env.CLAUDE_CONFIG_DIR?.trim()
    ? dirs.claudeDir
    : dirs.homeDir;
  const cfg =
    legacyCfg ??
    (await loadValidatedJson(
      path.join(globalDir, ".claude.json"),
      accountConfigSchema,
    ));
  const account = cfg?.oauthAccount;
  if (!account) return null;
  return `${account.organizationUuid}_${account.accountUuid}`.toLowerCase();
}

async function collectSyncedAccountPlugins(
  dirs: ClaudeDirectories,
  env: ExperimentalClaudePluginRootsArgs["env"],
  overrides: ReadonlyMap<string, boolean>,
  existing: readonly ExperimentalVendorPlugin[],
): Promise<ExperimentalVendorPlugin[]> {
  const syncedRoot = path.join(dirs.claudeDir, "plugins", "synced");
  if ((await listDirSafe(syncedRoot)).length === 0) return [];
  if (await isAccountSyncDisabled(dirs)) return [];

  const bucketName = await loadSyncedAccountBucket(dirs, env);
  if (bucketName === null) return [];

  const bucketDir = path.join(syncedRoot, bucketName);
  const syncedManifest = await loadValidatedJson(
    path.join(bucketDir, "manifest.json"),
    syncedManifestSchema,
  );
  if (!syncedManifest) return [];

  const takenNames = new Set(existing.map((p) => p.name.toLowerCase()));
  const results: ExperimentalVendorPlugin[] = [];

  for (const row of syncedManifest.plugins) {
    const sanitized = row?.name
      .replace(/[<>:"|?*\\/]/g, "_")
      .replace(/[. ]+$/, "");
    if (!row || !sanitized) continue;

    const folderName = row.generation
      ? `${sanitized}~g${row.generation}`
      : sanitized;
    const rootPath = path.join(bucketDir, folderName);
    const manifest = (await loadPluginManifest(rootPath)) ?? {};
    const name = manifest.name ?? sanitized;
    const lowerName = name.toLowerCase();

    if (takenNames.has(lowerName)) continue;
    takenNames.add(lowerName);

    if (!checkEnabled(overrides, `${name}@synced`, manifest)) continue;
    results.push(buildVendorEntry(rootPath, name, "user", manifest));
  }
  return results;
}

export async function resolveClaudeCodePluginRoots(
  args: ExperimentalClaudePluginRootsArgs,
): Promise<ExperimentalClaudePluginRoots> {
  const dirs: ClaudeDirectories = {
    claudeDir: computeClaudeConfigDir(args.homeDir, args.env),
    cwd: args.cwd === null ? null : path.resolve(args.cwd),
    homeDir: args.homeDir,
  };

  const overrides = await loadEnabledOverrides(dirs);
  const plugins = await collectRegistryPlugins(dirs, overrides);

  if (dirs.cwd !== null) {
    plugins.push(
      ...(await collectDropInSkillsDirPlugins(
        path.join(dirs.cwd, CLAUDE_FOLDER, "skills"),
        "project",
        overrides,
      )),
    );
  }
  plugins.push(
    ...(await collectDropInSkillsDirPlugins(
      path.join(dirs.claudeDir, "skills"),
      "user",
      overrides,
    )),
  );
  plugins.push(
    ...(await collectSyncedAccountPlugins(dirs, args.env, overrides, plugins)),
  );

  const roots = await walkVendorPluginRoots({ plugins, layout: "claude" });
  return { claudeDir: dirs.claudeDir, ...roots };
}
