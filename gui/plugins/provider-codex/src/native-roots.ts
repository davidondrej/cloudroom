import fs from "node:fs/promises";
import path from "node:path";
import type { PluginProviderDeclaration } from "@cloudroom/plugin-sdk";
import {
  experimental_filterResolvedNativeRoots,
  experimental_resolveVendorPluginRoots,
  type ExperimentalNativeRootsResolveAnswer,
  type ExperimentalVendorPlugin,
} from "@cloudroom/plugin-sdk/host";
import { z } from "zod";
import { resolveCodexHome } from "./codex-home.js";

export const CODEX_NATIVE_ROOTS_DECLARATION: Pick<
  PluginProviderDeclaration,
  "experimental_nativeSkillRoots" | "experimental_resolvesNativeRoots"
> = {
  experimental_nativeSkillRoots: {
    user: [".codex/skills", ".agents/skills"],
    project: [".codex/skills", { path: ".agents/skills", ancestors: true }],
  },
  experimental_resolvesNativeRoots: true,
};

export type CodexResolvedSkillRoot = NonNullable<
  ExperimentalNativeRootsResolveAnswer["skills"]
>[number];

export interface ResolveCodexNativeRootsArgs {
  homeDir: string;
  env: Readonly<Record<string, string | undefined>>;
}

const PLUGIN_SECTION_RE =
  /^\s*\[plugins\.(?:"((?:\\.|[^"\\])*)"|([^\]\s]+))\]\s*(?:#.*)?$/u;
const ANY_SECTION_RE = /^\s*\[/u;
const ENABLED_LINE_RE = /^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/u;

const manifestSchema = z
  .object({
    name: z.string().min(1).optional(),
    skills: z.union([z.string(), z.array(z.string())]).optional(),
  })
  .passthrough();

const TOML_ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
};

function unescapeTomlString(raw: string): string {
  return raw.replace(/\\(.)/gu, (_, ch: string) => TOML_ESCAPES[ch] ?? ch);
}

export function readCodexEnabledPluginSettingsFromToml(
  content: string,
): ReadonlyMap<string, boolean> {
  const flags = new Map<string, boolean>();
  let activePlugin: string | null = null;

  for (const line of content.split(/\r?\n/u)) {
    const header = PLUGIN_SECTION_RE.exec(line);
    if (header) {
      activePlugin =
        header[1] !== undefined
          ? unescapeTomlString(header[1])
          : (header[2] ?? null);
      continue;
    }
    if (ANY_SECTION_RE.test(line)) {
      activePlugin = null;
      continue;
    }
    if (activePlugin === null) continue;

    const setting = ENABLED_LINE_RE.exec(line);
    if (setting) {
      flags.set(activePlugin, setting[1] === "true");
    }
  }

  return flags;
}

async function listSortedSubdirs(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

async function findManifestPath(pluginRoot: string): Promise<string | null> {
  for (const dir of [".codex-plugin", ".claude-plugin"]) {
    const file = path.join(pluginRoot, dir, "plugin.json");
    try {
      return (await fs.lstat(file)).isFile() ? file : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return null;
}

async function readManifestFile(pluginRoot: string) {
  const manifestPath = await findManifestPath(pluginRoot);
  if (!manifestPath) return null;
  try {
    const raw = await fs.readFile(manifestPath, "utf8");
    const parsed = manifestSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function pickNewestCachedVersion(
  pluginCacheDir: string,
): Promise<string | null> {
  const versionDirs = await listSortedSubdirs(pluginCacheDir);
  let bestPath: string | null = null;
  let bestMtime = -Infinity;

  for (const versionName of versionDirs) {
    const candidateRoot = path.join(pluginCacheDir, versionName);
    if (!(await findManifestPath(candidateRoot))) continue;
    try {
      const rootStat = await fs.stat(candidateRoot);
      if (rootStat.mtimeMs > bestMtime) {
        bestMtime = rootStat.mtimeMs;
        bestPath = candidateRoot;
      }
    } catch {
      continue;
    }
  }

  return bestPath;
}

async function collectEnabledVendorPlugins(
  codexHome: string,
): Promise<ExperimentalVendorPlugin[]> {
  let enabledByPlugin: ReadonlyMap<string, boolean>;
  try {
    const toml = await fs.readFile(path.join(codexHome, "config.toml"), "utf8");
    enabledByPlugin = readCodexEnabledPluginSettingsFromToml(toml);
  } catch {
    enabledByPlugin = new Map();
  }

  const cacheBase = path.join(codexHome, "plugins", "cache");
  const resolved: ExperimentalVendorPlugin[] = [];

  for (const marketplace of await listSortedSubdirs(cacheBase)) {
    const marketplaceDir = path.join(cacheBase, marketplace);
    for (const pluginName of await listSortedSubdirs(marketplaceDir)) {
      const qualifiedId = `${pluginName}@${marketplace}`;
      if (enabledByPlugin.get(qualifiedId) === false) continue;

      const rootPath = await pickNewestCachedVersion(
        path.join(marketplaceDir, pluginName),
      );
      if (rootPath === null) continue;

      const manifest = await readManifestFile(rootPath);
      if (!manifest) continue;

      resolved.push({
        rootPath,
        name: manifest.name ?? pluginName,
        origin: "user",
        skills: manifest.skills,
      });
    }
  }

  return resolved;
}

export async function resolveCodexNativeRoots(
  args: ResolveCodexNativeRootsArgs,
): Promise<ExperimentalNativeRootsResolveAnswer> {
  const codexHome = resolveCodexHome(args.homeDir, args.env);
  const userSkillsDir = path.join(codexHome, "skills");
  const vendorPlugins = await collectEnabledVendorPlugins(codexHome);
  const vendorRoots = await experimental_resolveVendorPluginRoots({
    plugins: vendorPlugins,
    layout: "claude",
  });

  const allSkills: CodexResolvedSkillRoot[] = [
    { path: userSkillsDir, origin: "user", shape: "skills" },
    {
      path: path.join(userSkillsDir, ".system"),
      origin: "user",
      shape: "skills",
    },
    ...vendorRoots.skills,
  ];

  const filtered = experimental_filterResolvedNativeRoots(
    { skills: allSkills },
    { warn: console.warn },
  );
  return { skills: filtered.answer.skills };
}
