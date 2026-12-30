import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  getAppKeybindingOverrides, getAppSettings, getExperimentOverrides, getStoredFaviconColor, getStoredThemeId,
  overwriteStoredUiPreference, setAppKeybindingOverrides, setAppSettings, setExperiments, setStoredAppearance,
} from "@cloudroom/db";
import {
  appKeybindingOverridesSchema, appSettingsSchema, CUSTOM_THEME_CSS_MAX_LENGTH, customThemeNameSchema,
  experimentChangesSchema, faviconColorPreferenceSchema, isBuiltInThemeId, parseUiPreferenceValue, pluginIdSchema,
  type UiPreferenceKey,
} from "@cloudroom/domain";
import { ensureDataTempDir } from "@cloudroom/process-utils";
import { ROOT_PLUGIN_SOURCE_SELECTION, type PluginCatalogResolvedSource } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import type { PluginCatalogService } from "../plugin-catalog/plugin-catalog-service.js";
import type { PluginService } from "../plugins/plugin-service.js";
import { invalidateCommandCatalog } from "../skills/skill-catalog.js";
import { packageRefForSource, parseRegistrySkillId, REGISTRY_SKILL_NAME_PATTERN } from "../skills/registry-parse.js";
import { installServerRegistrySkill } from "../skills/registry-skill-install.js";
import { readRegistrySkillProvenance, TEAM_SKILL_FILE_NAME } from "../skills/registry-skill-provenance.js";
import { resolveRegistrySkillById } from "../skills/registry-proxy.js";
import { readCustomThemeCss, resolveCustomThemeCssPath, resolveThemeRootPath } from "../system/custom-themes.js";
import { readUiPreferences } from "../system/ui-preferences.js";
import { autoDeleteDaysSchema, readAutoDelete, saveAutoDelete } from "./auto-delete.js";
import { CloudroomError } from "./client.js";
import { cloudroom } from "./commands.js";
import { githubAuth } from "./github-login.js";
import { macSignedInAgents } from "./mac-agents.js";
import { macMcpServers, readMacVariables, type McpServer } from "./sandboxes.js";
import { REMOVED, redactSecrets } from "./shares.js";
import { cloudSkills, setCloudSkills, skillInCloud, withCloudSkillChange } from "./sync.js";
import { threadAccessSchema } from "./thread-access.js";

export const MAX_SETUP_BUNDLE_BYTES = 512 * 1024;
const MAX_CUSTOM_SKILL_BYTES = 32 * 1024;
const MAX_CUSTOM_SKILLS_TOTAL = 200 * 1024;
const SKIPPED_PLUGINS = new Set(["organization", "accounts", "connect"]);
const PORTABLE_UI_PREFS: readonly UiPreferenceKey[] = [
  "sidebar.organizationMode", "sidebar.chronologicalSort", "sidebar.sortDirection", "sidebar.collapseChildThreads",
  "sidebar.footerOrder", "sidebar.hiddenFooterItems", "sidebar.pluginPanelOrder", "sidebar.visiblePluginPanels",
  "sidebar.navigationProvider", "sidebar.threadListProvider", "threadNaming.model", "threadNaming.rules",
  "threadNaming.renameSensitivity", "threadPurpose.enabled", "threadPurpose.showInSidebar", "threadPurpose.model",
  "threadPurpose.reasoningEffort", "promptSuggestions.enabled", "promptSuggestions.model", "promptSuggestions.prompt", "skillSuggestions.enabled", "reviewOffers.enabled",
  "projectNudge.enabled", "projectNudge.confidence", "search.smart", "appearance.showSubagentBar",
  "defaults.startingMachine", "defaults.showUltraEfforts",
];
const PORTABLE_UI_PREF_SET = new Set<string>(PORTABLE_UI_PREFS);
const PORTABLE_SOURCE = /^(?:https:\/\/|git:|npm:)\S+$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HEADER_NAME = /^[A-Za-z0-9-]+$/u;
const THEME_ID = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|plugin:[a-z0-9][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*)$/u;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const REPO_SLUG = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/u;
const SINGLE_LINE = /^[^\p{Cc}\r\n]+$/u;
const isRegistrySkillId = (id: string) => { try { parseRegistrySkillId(id); return true; } catch { return false; } };
const cleanAuthor = (value: string | null | undefined) =>
  typeof value === "string" ? value.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 80) || null : null;
const MAX_SETTING_LENGTH = 4_096;
const SAFE_SETTING = z.union([z.string().max(MAX_SETTING_LENGTH), z.number(), z.boolean(), z.null()]);
// Settings a setup never carries: this computer's machine server and Lite mode, and the user's time zone, safety, Git credential and
// privacy switches. Apply drops them, so a shared setup can't turn off the command guard or Mac command review (#3694).
const LOCAL_SETTINGS = {
  machineServerUrl: true, defaultMachineAccess: true, commandGuardEnabled: true, macCommandReviewEnabled: true,
  machineGitCredentialsEnabled: true, telemetryEnabled: true, bugReportsEnabled: true, streamerMode: true, liteMode: true,
  timeZone: true,
} as const;
// Plugin settings a setup never carries: arbitrary local commands (`provider-acp.customAgents` can replace shipped
// ACP agents and hold local paths/env), `custom-instructions.instructions` (which would smuggle past
// `bundle.instructions`), personal browser/connector switches, and sending Local thread text to phones (#3694).
const LOCAL_PLUGIN_SETTINGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["provider-acp", new Set(["customAgents"])],
  ["custom-instructions", new Set(["instructions"])],
  ["provider-claude-code", new Set(["chromeEnabled", "claudeAiConnectorsEnabled"])],
  ["push-notifications", new Set(["phoneText"])],
]);
function portablePluginSettings(
  pluginId: string,
  settings: Record<string, string | number | boolean | null> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!settings) return undefined;
  const blocked = LOCAL_PLUGIN_SETTINGS.get(pluginId);
  if (!blocked) return settings;
  const entries = Object.entries(settings).filter(([key]) => !blocked.has(key));
  return entries.length ? Object.fromEntries(entries) : undefined;
}

const mcpEntrySchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  type: z.enum(["stdio", "http", "sse"]),
  command: z.string().max(512).optional(),
  args: z.array(z.string().max(512)).max(40).optional(),
  url: z.string().url().max(1_024).optional(),
  envKeys: z.array(z.string().regex(ENV_NAME).max(128)).max(50).optional(),
  headerKeys: z.array(z.string().regex(HEADER_NAME).max(128)).max(50).optional(),
}).strict();
// An MCP server whose strings hold the sharer's own key, link or account is shared by name only, and apply never adds
// one: a `${NAME}` (the website fills it from the user's saved Cloud keys, #3694), a URL login, query or fragment, a
// known key, a key-like token, the value after a key flag, or inline code. A key cut out of a URL or argument would
// leave a broken server, so nothing is cut. The website runs the same check on what older apps upload
// (web/lib/setup-shares.ts).
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;
/** Public pins, not keys: a Docker image digest, or a full Git commit after `@` or `#`. */
const PINS = /sha256:[0-9a-f]{64}|[@#][0-9a-f]{40}(?![0-9a-z])/giu;
const KEY_WORDS = new Set(["key", "apikey", "token", "secret", "password", "passwd", "pwd", "auth", "authorization", "credential", "credentials", "bearer", "cookie", "header", "headers"]);
/** Inline code (`sh -c …`, `node -e …`) can hold a key in any form. */
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish|cmd|powershell|pwsh)$/iu;
const INTERPRETERS = /^(?:node|nodejs|deno|bun|python[\d.]*|ruby|perl)$/iu;
const INLINE_CODE = /^(?:-e|--eval|-p|--print|-c|eval)$/u;
const decoded = (text: string) => { try { return decodeURIComponent(text); } catch { return text; } };
/** A string as written, without the tabs and newlines URL parsers drop, and URL-decoded. */
const forms = (text: string) => { const flat = text.replace(/[\t\n\r]/gu, ""); return [...new Set([text, flat, decoded(flat)])]; };
/** A UUID, or a run of 24+ letters and digits, 16+ mixing both, or 20+ with `-` or `_` mixing upper case, lower case
 *  and digits. A URL-encoded `+`, `/` or `=` stays part of its run. */
function keyLike(text: string) {
  const plain = text.replace(PINS, "").replace(/%(?:2b|2f|3d)/giu, "A");
  return UUID.test(plain)
    || (plain.match(/[A-Za-z0-9]{16,}/gu) ?? []).some((run) => run.length >= 24 || (/[A-Za-z]/u.test(run) && /\d/u.test(run)))
    || (plain.match(/[\w-]{20,}/gu) ?? []).some((run) => /[a-z]/u.test(run) && /[A-Z]/u.test(run) && /\d/u.test(run));
}
/** A URL query or fragment, word by word: `/:\/\/\S*[?#]/` backtracked quadratically on long strings. */
const urlQuery = (text: string) => text.includes("://") && text.split(/\s+/u).some((word) => { const at = word.indexOf("://"); return at >= 0 && /[?#]/u.test(word.slice(at + 3)); });
const personalText = (text: string, known: readonly string[]) => forms(text).some((form) =>
  form.includes("${") || urlQuery(form) || keyLike(form) || redactSecrets(form, known) !== form);
/** A marketplace or plugin source that only works with the sharer's own key or link. */
const personalSource = (source: string, known: readonly string[]) => /[?#]/u.test(source) || personalText(source, known);
/** `--api-key`, `--accessToken=…`, `API_KEY=…` or `X-Api-Key:`: "next" when the key is the following word. */
function keyFlag(word: string): "value" | "next" | null {
  const flag = /^(-{1,2})?([A-Za-z][\w.-]*?)(?:[=:]([\s\S]*))?$/u.exec(word);
  if (!flag || (!flag[1] && flag[3] === undefined)) return null;
  const words = flag[2]!.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase().split(/[-_.]+/u);
  if (!words.some((part) => KEY_WORDS.has(part))) return null;
  return flag[3] === undefined || (!flag[3] && word.endsWith(":")) ? "next" : flag[3] ? "value" : null;
}
/** A non-http(s) scheme, URL login, query or fragment, as a URL parser reads it. */
const urlExtras = (url: string) => { try { const parsed = new URL(url); return !["http:", "https:"].includes(parsed.protocol) || Boolean(parsed.username || parsed.password || parsed.search || parsed.hash); } catch { return true; } };
export function personalMcp(entry: { command?: string; args?: string[]; url?: string }, known: readonly string[]): boolean {
  const args = entry.args ?? [];
  const program = entry.command?.split(/[\\/]/u).pop()?.replace(/\.exe$/iu, "") ?? "";
  // Words, so a flag inside an argument with spaces counts too.
  const words = args.flatMap((arg) => arg.split(/\s+/u)).map((word) => word.replace(/^["']+|["']+$/gu, "")).filter(Boolean);
  return (entry.url !== undefined && urlExtras(entry.url))
    || SHELLS.test(program) || (INTERPRETERS.test(program) && args.some((arg) => INLINE_CODE.test(arg)))
    || [entry.command, entry.url, ...args].some((text) => text !== undefined && personalText(text, known))
    || words.some((word, i) => { const flag = keyFlag(word); return flag === "value" || (flag === "next" && words[i + 1] !== undefined && !words[i + 1]!.startsWith("-")); });
}

export const setupBundleSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().max(64),
  settings: appSettingsSchema.omit(LOCAL_SETTINGS).partial().strip().optional(),
  uiPreferences: z.record(z.string(), z.unknown()).optional(),
  keybindings: appKeybindingOverridesSchema.optional(),
  experiments: z.record(z.string(), z.boolean()).optional(),
  theme: z.object({
    themeId: z.string().max(128).regex(THEME_ID),
    faviconColor: faviconColorPreferenceSchema,
    customCss: z.string().max(CUSTOM_THEME_CSS_MAX_LENGTH).optional(),
  }).strict().optional(),
  instructions: z.object({
    global: z.string().max(4_096).optional(),
    rules: z.array(z.object({ providerId: z.string().min(1).max(64), model: z.string().min(1).max(128).nullable(), text: z.string().max(4_096) }).strict()).max(50).optional(),
  }).strict().optional(),
  snippets: z.array(z.unknown()).max(500).optional(),
  marketplaces: z.array(z.object({ name: z.string().min(1).max(128).regex(SINGLE_LINE), source: z.string().regex(PORTABLE_SOURCE).max(512) }).strict()).max(20).optional(),
  plugins: z.array(z.object({
    id: pluginIdSchema.max(128),
    enabled: z.boolean(),
    provenance: z.enum(["builtin", "catalog", "direct"]),
    catalogEntryId: z.string().min(1).max(128).regex(SINGLE_LINE).optional(),
    catalogMarketplaceName: z.string().min(1).max(128).regex(SINGLE_LINE).optional(),
    source: z.string().regex(PORTABLE_SOURCE).max(512).optional(),
    settings: z.record(z.string(), SAFE_SETTING).optional(),
  }).strict().transform((entry) => {
    const settings = portablePluginSettings(entry.id, entry.settings);
    if (settings === entry.settings) return entry;
    const { settings: _dropped, ...rest } = entry;
    return (settings ? { ...rest, settings } : rest) as typeof entry;
  })).max(100).optional(),
  skills: z.object({
    registryIds: z.array(z.string().min(1).max(256).refine(isRegistrySkillId)).max(100).optional(),
    custom: z.array(z.object({ name: z.string().regex(REGISTRY_SKILL_NAME_PATTERN), content: z.string().max(MAX_CUSTOM_SKILL_BYTES) }).strict()).max(50).optional(),
    cloud: z.object({ auto: z.boolean(), chosen: z.record(z.string(), z.boolean()) }).strict().optional(),
  }).strict().optional(),
  cloud: z.object({
    setup: z.string().max(32_768).optional(),
    repos: z.array(z.string().max(200).regex(REPO_SLUG)).max(50).optional(),
    mcp: z.array(mcpEntrySchema).max(50).optional(),
    commitSigning: z.boolean().optional(),
    autoDelete: autoDeleteDaysSchema.optional(),
    threadAccess: threadAccessSchema.optional(),
    requiredEnvVars: z.array(z.string().regex(ENV_NAME).max(128)).max(100).optional(),
  }).strict().optional(),
  providers: z.array(z.string().regex(PROVIDER_ID)).max(20).optional(),
}).strict();

export type SetupBundle = z.infer<typeof setupBundleSchema>;

export const setupApplyBodySchema = z.object({
  bundle: setupBundleSchema,
  author: z.string().max(100).nullable().optional(),
  source: z.string().max(300).optional(),
  confirmedCatalog: z.record(z.string(), z.unknown()).optional(),
}).strict();

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function scrubDeep(value: unknown, known: readonly string[]): unknown {
  if (typeof value === "string") return redactSecrets(value, known);
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v, known));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v, known)]));
  }
  return value;
}

async function readInstructions(plugins: PluginService, known: readonly string[]): Promise<SetupBundle["instructions"] | undefined> {
  const [getRes, listRes] = await Promise.all([
    plugins.runCliCommand("custom-instructions", ["get", "--json"], {}).catch(() => null),
    plugins.runCliCommand("custom-instructions", ["list", "--json"], {}).catch(() => null),
  ]);
  let globalText: string | undefined;
  if (getRes?.exitCode === 0 && getRes.stdout.trim()) {
    try {
      const p = JSON.parse(getRes.stdout) as { instructions?: unknown } | string;
      const raw = typeof p === "string" ? p : typeof p?.instructions === "string" ? p.instructions : "";
      if (raw.trim()) globalText = redactSecrets(raw, known);
    } catch {}
  }
  let rules: NonNullable<SetupBundle["instructions"]>["rules"];
  if (listRes?.exitCode === 0 && listRes.stdout.trim()) {
    try {
      const arr = z.array(z.object({ providerId: z.string(), model: z.string().nullable(), text: z.string() })).parse(JSON.parse(listRes.stdout));
      if (arr.length) rules = arr.map((r) => ({ providerId: r.providerId, model: r.model, text: redactSecrets(r.text, known) }));
    } catch {}
  }
  return globalText || rules?.length ? { ...(globalText ? { global: globalText } : {}), ...(rules?.length ? { rules } : {}) } : undefined;
}

async function readSnippets(plugins: PluginService, known: readonly string[]): Promise<unknown[] | undefined> {
  const res = await plugins.runCliCommand("snippets", ["export"], {}).catch(() => null);
  if (!res || res.exitCode !== 0 || !res.stdout.trim()) return undefined;
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    return Array.isArray(parsed) && parsed.length ? (scrubDeep(parsed.slice(0, 500), known) as unknown[]) : undefined;
  } catch { return undefined; }
}

async function readUserSkills(skillsRoot: string, known: readonly string[], forLink: boolean) {
  const registryIds: string[] = [];
  const custom: { name: string; content: string }[] = [];
  let customBytes = 0;
  for (const entry of (await readdir(skillsRoot, { withFileTypes: true }).catch(() => [])).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || !REGISTRY_SKILL_NAME_PATTERN.test(entry.name)) continue;
    const dir = join(skillsRoot, entry.name);
    // A teammate shared this one with the team only (team-skills.ts), so it never goes into the public link, edited or not.
    if (forLink && existsSync(join(dir, TEAM_SKILL_FILE_NAME))) continue;
    const provenance = readRegistrySkillProvenance(dir);
    if (provenance) { registryIds.push(provenance); continue; }
    const raw = await readFile(join(dir, "SKILL.md"), "utf8").catch(() => null);
    if (!raw || Buffer.byteLength(raw) > MAX_CUSTOM_SKILL_BYTES) continue;
    const cleaned = redactSecrets(raw, known);
    const bytes = Buffer.byteLength(cleaned);
    if (customBytes + bytes > MAX_CUSTOM_SKILLS_TOTAL) continue;
    customBytes += bytes;
    custom.push({ name: entry.name, content: cleaned });
  }
  return { registryIds, custom };
}

/** Env and header values never leave; a server whose URL or arguments hold a key is shared by name only. */
function shareableMcpServer(name: string, server: McpServer, known: readonly string[]): z.infer<typeof mcpEntrySchema> {
  const secrets = server.type === "stdio" ? server.env : server.headers;
  const keys = Object.keys(secrets).sort();
  const names = !keys.length ? {} : server.type === "stdio" ? { envKeys: keys } : { headerKeys: keys };
  const full = server.type === "stdio"
    ? { command: server.command, ...(server.args.length ? { args: server.args } : {}) }
    : { url: server.url };
  const own = Object.values(secrets).filter((value) => value.length >= 12);
  return { name, type: server.type, ...(personalMcp(full, [...known, ...own]) ? {} : full), ...names };
}

/** `forLink`: for the public share link. Else it stays a file on this computer, with everything this person has. */
export async function exportSetupBundle(deps: AppDeps, plugins: PluginService, catalog?: PluginCatalogService, forLink = false): Promise<SetupBundle> {
  const macVars = await readMacVariables({ maxAgeMs: 60_000 }).catch(() => null);
  const known = macVars ? Object.values(macVars).filter((v) => v.length >= 12) : [];

  const { machineServerUrl: _m, defaultMachineAccess: _a, ...portableSettings } = getAppSettings(deps.db);
  const uiEntries = readUiPreferences(deps);
  const uiPreferences = Object.fromEntries(PORTABLE_UI_PREFS.map((k) => [k, scrubDeep(uiEntries[k].value, known)]));
  const keybindings = getAppKeybindingOverrides(deps.db);
  // Only explicit choices travel, so the receiver keeps following shipped defaults (#4567).
  const experiments = getExperimentOverrides(deps.db);

  const themeId = getStoredThemeId(deps.db);
  const faviconColor = getStoredFaviconColor(deps.db);
  const rawCss = isBuiltInThemeId(themeId) ? null : readCustomThemeCss(resolveThemeRootPath(deps.config.dataDir), themeId);
  const theme: SetupBundle["theme"] = { themeId, faviconColor, ...(rawCss ? { customCss: redactSecrets(rawCss, known) } : {}) };

  const allMarketplaces = (catalog?.listMarketplaces() ?? []).filter((m) => !m.official);
  // A marketplace whose source holds a key stays home, and so do the plugins installed from it.
  const keyedMarketplaces = new Set(allMarketplaces.filter((m) => personalSource(m.source, known)).map((m) => m.name));
  const marketplaces = allMarketplaces
    .filter((m) => PORTABLE_SOURCE.test(m.source) && !keyedMarketplaces.has(m.name))
    .map((m) => ({ name: m.name, source: m.source }));

  const exportedPlugins: NonNullable<SetupBundle["plugins"]> = [];
  for (const plugin of plugins.list()) {
    if (SKIPPED_PLUGINS.has(plugin.id) || plugin.isOrphanedBuiltin) continue;
    if (plugin.provenance === "direct" && (!PORTABLE_SOURCE.test(plugin.source) || personalSource(plugin.source, known))) continue;
    if (plugin.provenance === "catalog" && plugin.catalogMarketplaceName && keyedMarketplaces.has(plugin.catalogMarketplaceName)) continue;
    const settings: Record<string, string | number | boolean | null> = {};
    if (plugin.hasSettings && plugin.id !== "custom-instructions") {
      const view = await plugins.getSettings(plugin.id).catch(() => undefined);
      const blocked = LOCAL_PLUGIN_SETTINGS.get(plugin.id);
      for (const [k, desc] of Object.entries(view?.schema ?? {})) {
        if (("secret" in desc && desc.secret) || blocked?.has(k)) continue;
        const val = view?.values[k];
        // A longer one (like many ACP custom agents) stays home, like an oversized skill, so export never fails (#4306).
        if (typeof val === "string") { const text = redactSecrets(val, known); if (text.length <= MAX_SETTING_LENGTH) settings[k] = text; }
        else if (typeof val === "number" || typeof val === "boolean" || val === null) settings[k] = val;
      }
    }
    if (plugin.provenance === "builtin" && plugin.alwaysEnabled && !Object.keys(settings).length) continue;
    exportedPlugins.push({
      id: plugin.id, enabled: plugin.enabled, provenance: plugin.provenance,
      ...(plugin.catalogEntryId ? { catalogEntryId: plugin.catalogEntryId } : {}),
      ...(plugin.catalogMarketplaceName ? { catalogMarketplaceName: plugin.catalogMarketplaceName } : {}),
      ...(plugin.provenance === "direct" ? { source: plugin.source } : {}),
      ...(Object.keys(settings).length ? { settings } : {}),
    });
  }

  const [instructions, snippets, userSkills, cloudSkillPref, providers] = await Promise.all([
    readInstructions(plugins, known),
    readSnippets(plugins, known),
    readUserSkills(deps.config.userSkillsRootPath, known, forLink),
    cloudSkills(deps),
    macSignedInAgents().catch(() => [] as string[]),
  ]);

  let cloud: SetupBundle["cloud"] | undefined;
  const sandboxes = cloudroom(deps).sandboxes;
  if (await sandboxes.account().catch(() => null)) {
    const [env, autoDel, access, localMcp] = await Promise.all([
      sandboxes.environment({ action: "get" }).catch(() => null),
      readAutoDelete(deps).catch(() => null),
      sandboxes.threadAccess({ action: "get" }).catch(() => null),
      macMcpServers().catch(() => []),
    ]);
    const mcpMap = new Map(localMcp.flatMap(({ name, server }) => (server ? [[name, server] as const] : [])));
    const mcp = (env?.mcp ?? []).flatMap((name) => (mcpMap.has(name) ? [shareableMcpServer(name, mcpMap.get(name)!, known)] : []));
    const requiredEnvVars = (env?.variables ?? []).map((v) => v.name).filter((n) => ENV_NAME.test(n)).sort();
    // Bash stops at `export DB_PASSWORD=[secret removed]`, so a script gets one plain word.
    const setupScript = env?.setup?.trim() ? redactSecrets(env.setup, known).replaceAll(REMOVED, "secret-removed") : undefined;
    const threadLevel = threadAccessSchema.safeParse((access as { level?: unknown } | null)?.level);
    cloud = {
      ...(setupScript ? { setup: setupScript } : {}),
      ...(env?.repos.length ? { repos: env.repos } : {}),
      ...(mcp.length ? { mcp } : {}),
      ...(env?.commitSigning?.enabled ? { commitSigning: true } : {}),
      ...(autoDel ? { autoDelete: autoDel.days } : {}),
      ...(threadLevel.success ? { threadAccess: threadLevel.data } : {}),
      ...(requiredEnvVars.length ? { requiredEnvVars } : {}),
    };
  }

  return setupBundleSchema.parse({
    version: 1, exportedAt: new Date().toISOString(), settings: portableSettings, uiPreferences,
    ...(keybindings.length ? { keybindings } : {}), experiments, theme,
    ...(instructions ? { instructions } : {}),
    ...(snippets ? { snippets } : {}),
    ...(marketplaces.length ? { marketplaces } : {}),
    ...(exportedPlugins.length ? { plugins: exportedPlugins } : {}),
    skills: { ...(userSkills.registryIds.length ? { registryIds: userSkills.registryIds } : {}), ...(userSkills.custom.length ? { custom: userSkills.custom } : {}), cloud: cloudSkillPref },
    ...(cloud && Object.keys(cloud).length ? { cloud } : {}),
    ...(providers.length ? { providers } : {}),
  });
}

export function summarizeSetupBundle(bundle: SetupBundle, meta: { author?: string | null; source?: string } = {}) {
  const setup = bundle.cloud?.setup?.trim() ?? "";
  return {
    author: meta.author ?? null,
    source: meta.source ?? null,
    settingsCount: Object.keys(bundle.settings ?? {}).length,
    uiPreferencesCount: Object.keys(bundle.uiPreferences ?? {}).filter((k) => PORTABLE_UI_PREF_SET.has(k)).length,
    keybindingsCount: bundle.keybindings?.length ?? 0,
    theme: bundle.theme?.themeId ?? null,
    hasInstructions: Boolean(bundle.instructions?.global || bundle.instructions?.rules?.length),
    snippetsCount: bundle.snippets?.length ?? 0,
    marketplaces: (bundle.marketplaces ?? []).map((m) => `${m.name} (${m.source})`),
    bundledPlugins: (bundle.plugins ?? []).filter((p) => p.provenance === "builtin").map((p) => p.id),
    thirdPartyPlugins: (bundle.plugins ?? []).filter((p) => p.provenance !== "builtin").map((p) => ({
      id: p.id, detail: p.provenance === "catalog" ? `${p.catalogEntryId ?? p.id}@${p.catalogMarketplaceName ?? "catalog"}` : p.source ?? p.id,
    })),
    registrySkills: bundle.skills?.registryIds ?? [],
    customSkills: (bundle.skills?.custom ?? []).map((s) => s.name),
    cloudSetupLines: setup ? setup.split("\n").length : 0,
    cloudRepos: bundle.cloud?.repos ?? [],
    cloudMcp: (bundle.cloud?.mcp ?? []).map((m) => m.name),
    threadAccess: bundle.cloud?.threadAccess ?? null,
    requiredEnvVars: bundle.cloud?.requiredEnvVars ?? [],
    providers: bundle.providers ?? [],
  };
}

export async function describeSetupApply(
  rawBody: unknown,
  services: { catalog: Pick<PluginCatalogService, "installPlan">; plugins: Pick<PluginService, "list"> },
) {
  const { bundle, author, source } = setupApplyBodySchema.parse(rawBody);
  const installedIds = new Set(services.plugins.list().map((p) => p.id));
  const confirmedCatalog: Record<string, PluginCatalogResolvedSource> = {};
  const thirdPartyLines: string[] = [];

  for (const p of bundle.plugins ?? []) {
    if (p.provenance === "builtin" || installedIds.has(p.id)) continue;
    if (p.provenance === "catalog" && p.catalogEntryId) {
      const plan = await services.catalog.installPlan({ entryId: p.catalogEntryId, marketplace: p.catalogMarketplaceName }).catch(() => null);
      if (plan?.kind === "marketplace" && plan.compatible && !plan.resolvedSource.unresolvedReason) {
        confirmedCatalog[p.id] = plan.resolvedSource;
        const pin = plan.resolvedSource.kind === "npm"
          ? `${plan.resolvedSource.package}@${plan.resolvedSource.resolvedVersion ?? plan.resolvedSource.tag ?? "latest"}`
          : `${plan.resolvedSource.url}#${plan.resolvedSource.resolvedCommit?.slice(0, 12) ?? plan.resolvedSource.ref ?? "head"}`;
        thirdPartyLines.push(`${p.id} by ${plan.author.name} (${pin})`);
      } else thirdPartyLines.push(`${p.catalogEntryId}@${p.catalogMarketplaceName ?? "catalog"}`);
    } else if (p.provenance === "direct" && p.source) thirdPartyLines.push(`${p.id} (${p.source})`);
  }

  const safeAuthor = cleanAuthor(author);
  const s = summarizeSetupBundle(bundle, { author: safeAuthor, source });
  const rows: { label: string; value: string }[] = [];
  const add = (label: string, value: string | null | undefined) => { if (value) rows.push({ label, value }); };
  add("shared by", s.author);
  add("source", s.source);
  add("preferences", [s.settingsCount && `${s.settingsCount} settings`, s.keybindingsCount && `${s.keybindingsCount} shortcuts`, s.theme && `theme "${s.theme}"`, s.hasInstructions && "custom instructions", s.snippetsCount && `${s.snippetsCount} snippets`].filter(Boolean).join(", "));
  add("marketplaces", s.marketplaces.join(", "));
  add(thirdPartyLines.length ? "3rd-party plugins" : "plugins", thirdPartyLines.length ? thirdPartyLines.join("; ") : s.bundledPlugins.length ? `${s.bundledPlugins.length} bundled` : "");
  add("skills", [...s.registrySkills, ...s.customSkills.map((n) => `${n} (custom)`)].join(", "));
  add("cloud env", [s.cloudSetupLines && `setup script (${s.cloudSetupLines} lines)`, s.cloudRepos.length && `repos: ${s.cloudRepos.join(", ")}`, s.cloudMcp.length && `MCP: ${s.cloudMcp.join(", ")}`, s.threadAccess && s.threadAccess !== "off" && `thread access: ${s.threadAccess}`].filter(Boolean).join("; "));
  add("agents", s.providers.join(", "));
  if (s.cloudSetupLines && bundle.cloud?.setup) add("setup script", bundle.cloud.setup.trim().split("\n")[0]!.slice(0, 120));
  if (!rows.length) add("changes", "empty setup bundle");

  return {
    title: s.author ? `Apply ${s.author}'s Cloudroom setup?` : "Apply this Cloudroom setup?",
    verb: "Apply" as const,
    rows,
    path: "/api/v1/cloudroom/setup/apply",
    body: { bundle, ...(safeAuthor !== null ? { author: safeAuthor } : {}), ...(source !== undefined ? { source } : {}), ...(Object.keys(confirmedCatalog).length ? { confirmedCatalog } : {}) },
  };
}

export async function applySetupBundle(deps: AppDeps, plugins: PluginService, catalog: PluginCatalogService | undefined, rawBody: unknown) {
  const { bundle, confirmedCatalog } = setupApplyBodySchema.parse(rawBody);
  const applied: string[] = [], skipped: string[] = [], errors: string[] = [];
  const checklist = { providers: [] as string[], envVars: [] as string[], mcp: [] as string[], notes: [] as string[] };
  const run = (label: string, work: () => Promise<unknown>) =>
    work().then(() => { applied.push(label); }, (e) => { errors.push(`${label}: ${errMsg(e)}`); });

  if (bundle.settings && Object.keys(bundle.settings).length) {
    setAppSettings(deps.db, appSettingsSchema.parse({ ...getAppSettings(deps.db), ...bundle.settings }));
    applied.push(`general settings (${Object.keys(bundle.settings).length})`);
  }
  if (bundle.uiPreferences) {
    let count = 0;
    for (const [key, raw] of Object.entries(bundle.uiPreferences)) {
      if (!PORTABLE_UI_PREF_SET.has(key)) continue;
      const parsed = parseUiPreferenceValue(key as UiPreferenceKey, raw);
      if (!parsed.success) continue;
      overwriteStoredUiPreference(deps.db, { key: key as UiPreferenceKey, valueJson: JSON.stringify(parsed.value) });
      count++;
    }
    if (count) { deps.hub.notifySystem(["ui-preferences-changed"]); applied.push(`UI preferences (${count})`); }
  }
  if (bundle.keybindings?.length) { setAppKeybindingOverrides(deps.db, bundle.keybindings); applied.push(`keyboard shortcuts (${bundle.keybindings.length})`); }
  const experimentChanges = experimentChangesSchema.parse(
    bundle.experiments ?? {},
  );
  if (Object.keys(experimentChanges).length) {
    setExperiments(deps.db, experimentChanges);
    applied.push("experiments");
  }
  if (bundle.theme) {
    const { themeId, faviconColor, customCss } = bundle.theme;
    if (customCss && !isBuiltInThemeId(themeId) && customThemeNameSchema.safeParse(themeId).success) {
      const dir = join(resolveThemeRootPath(deps.config.dataDir), themeId);
      const st = await lstat(dir).catch(() => null);
      if (!st || (st.isDirectory() && !st.isSymbolicLink())) {
        await mkdir(dir, { recursive: true });
        await writeFile(resolveCustomThemeCssPath(resolveThemeRootPath(deps.config.dataDir), themeId), customCss, "utf8");
      }
    }
    setStoredAppearance(deps.db, { themeId, faviconColor });
    applied.push(`theme (${themeId})`);
  }

  if (catalog && bundle.marketplaces?.length) {
    const existing = new Set(catalog.listMarketplaces().map((m) => m.name));
    for (const mp of bundle.marketplaces) {
      if (existing.has(mp.name)) skipped.push(`marketplace ${mp.name} (already added)`);
      else await run(`marketplace ${mp.name}`, () => catalog.addMarketplace(mp.source));
    }
  }

  if (bundle.plugins?.length) {
    const installedById = new Map(plugins.list().map((p) => [p.id, p]));
    for (const entry of bundle.plugins) {
      if (SKIPPED_PLUGINS.has(entry.id)) continue;
      let existing = installedById.get(entry.id), changed = false;
      if (!existing) {
        try {
          if (entry.provenance === "catalog" && catalog && entry.catalogEntryId) {
            const confirmed = confirmedCatalog?.[entry.id] as PluginCatalogResolvedSource | undefined;
            existing = await catalog.install({ entryId: entry.catalogEntryId, marketplace: entry.catalogMarketplaceName, ...(confirmed ? { confirmedSource: confirmed } : {}) });
          } else if (entry.provenance === "direct" && entry.source && PORTABLE_SOURCE.test(entry.source)) {
            existing = await plugins.install(entry.source, ROOT_PLUGIN_SOURCE_SELECTION);
          } else if (entry.provenance === "builtin") existing = await plugins.installOfficialPlugin(entry.id);
          if (existing) changed = true;
        } catch (e) { errors.push(`plugin ${entry.id}: ${errMsg(e)}`); continue; }
      }
      if (!existing) continue;
      if (!existing.alwaysEnabled && existing.enabled !== entry.enabled) {
        await plugins.setEnabled(entry.id, entry.enabled).then(() => { changed = true; }, (e) => errors.push(`plugin ${entry.id} toggle: ${errMsg(e)}`));
      }
      if (entry.settings && Object.keys(entry.settings).length) {
        const view = await plugins.getSettings(entry.id).catch(() => undefined);
        const blocked = LOCAL_PLUGIN_SETTINGS.get(entry.id);
        const safe = Object.fromEntries(Object.entries(entry.settings).filter(([k]) => { const d = view?.schema[k]; return Boolean(d && !("secret" in d && d.secret) && !blocked?.has(k)); }));
        if (Object.keys(safe).length) await plugins.updateSettings(entry.id, safe).then(() => { changed = true; }, (e) => errors.push(`plugin ${entry.id} settings: ${errMsg(e)}`));
      }
      (changed ? applied : skipped).push(changed ? `plugin ${entry.id}` : `plugin ${entry.id} (unchanged)`);
    }
  }

  if (bundle.instructions) {
    if (bundle.instructions.global !== undefined) {
      const res = await plugins.runCliCommand("custom-instructions", ["set", bundle.instructions.global, "--json"], {}).catch(() => null);
      (res?.exitCode === 0 ? applied : errors).push(res?.exitCode === 0 ? "custom instructions" : "custom instructions: plugin unavailable");
    }
    for (const r of bundle.instructions.rules ?? []) {
      const res = await plugins.runCliCommand("custom-instructions", ["set-rule", r.providerId, r.model ?? "*", r.text], {}).catch(() => null);
      (res?.exitCode === 0 ? applied : errors).push(res?.exitCode === 0 ? `instructions rule (${r.providerId}/${r.model ?? "*"})` : `instructions rule (${r.providerId}): failed`);
    }
  }

  if (bundle.snippets?.length) {
    const tmp = join(ensureDataTempDir(deps.config.dataDir), `setup-snippets-${randomUUID()}.json`);
    try {
      await writeFile(tmp, JSON.stringify(bundle.snippets), { mode: 0o600 });
      const res = await plugins.runCliCommand("snippets", ["import", "--file", tmp], {});
      (res.exitCode === 0 ? applied : errors).push(res.exitCode === 0 ? `snippets (${bundle.snippets.length})` : `snippets: ${res.stderr.trim() || "import failed"}`);
    } catch (e) { errors.push(`snippets: ${errMsg(e)}`); } finally { await rm(tmp, { force: true }).catch(() => {}); }
  }

  if (bundle.skills) {
    let skillsChanged = false;
    for (const id of bundle.skills.registryIds ?? []) {
      try {
        const skill = await resolveRegistrySkillById(id);
        await installServerRegistrySkill({ dataDir: deps.config.dataDir, userSkillsRootPath: deps.config.userSkillsRootPath, packageRef: packageRefForSource(skill.source), registrySkillId: skill.id, skillId: skill.skillId });
        applied.push(`skill ${skill.id}`);
        skillsChanged = true;
      } catch (e) {
        const msg = errMsg(e);
        (msg.includes("already exists") ? skipped : errors).push(msg.includes("already exists") ? `skill ${id} (already installed)` : `skill ${id}: ${msg}`);
      }
    }
    for (const c of bundle.skills.custom ?? []) {
      const dir = join(deps.config.userSkillsRootPath, c.name);
      if (await lstat(dir).catch(() => null)) { skipped.push(`custom skill ${c.name} (already exists)`); continue; }
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "SKILL.md"), c.content, "utf8");
      applied.push(`custom skill ${c.name}`);
      skillsChanged = true;
    }
    if (bundle.skills.cloud) {
      await withCloudSkillChange(async () => {
        await setCloudSkills(deps, bundle.skills!.cloud!);
        void cloudroom(deps).sandboxes.copyMacConfig(skillInCloud(bundle.skills!.cloud!), true).catch(() => {});
      });
      applied.push("cloud skill preferences");
    }
    if (skillsChanged) invalidateCommandCatalog();
  }

  const sandboxes = cloudroom(deps).sandboxes;
  const signedIn = Boolean(await sandboxes.account().catch(() => null));
  if (bundle.cloud) {
    if (!signedIn) {
      checklist.notes.push("Sign in to Cloudroom, then re-run setup apply to sync Cloud environment settings.");
    } else {
      if (bundle.cloud.setup !== undefined) await run("cloud setup script", () => sandboxes.environment({ action: "setup", setup: bundle.cloud!.setup! }));
      for (const repo of bundle.cloud.repos ?? []) await run(`cloud repo ${repo}`, () => sandboxes.environment({ action: "addRepo", repo }));
      if (bundle.cloud.autoDelete !== undefined) await run(`cloud auto-delete (${bundle.cloud.autoDelete ?? "never"})`, () => saveAutoDelete(deps, bundle.cloud!.autoDelete!));
      if (bundle.cloud.threadAccess) await run(`cloud thread access (${bundle.cloud.threadAccess})`, () => sandboxes.threadAccess({ action: "set", level: bundle.cloud!.threadAccess! }));
      if (bundle.cloud.commitSigning) {
        await run("cloud commit signing", async () => {
          await sandboxes.environment({ action: "commitSigning", mode: "enable" });
          checklist.notes.push("Add your new SSH signing key to GitHub: run `room-cli cloud commit-signing`.");
        });
      }
      const readyMcp: Record<string, McpServer> = {};
      for (const entry of bundle.cloud.mcp ?? []) {
        if (entry.envKeys?.length || entry.headerKeys?.length) checklist.mcp.push(`${entry.name} (needs keys/headers: ${[...(entry.envKeys ?? []), ...(entry.headerKeys ?? [])].join(", ")})`);
        else if ((!entry.command && !entry.url) || personalMcp(entry, [])) checklist.mcp.push(`${entry.name} (needs your own key: add it to Claude Code or Codex on this computer, then turn it on in Settings → Cloud environment → MCP servers)`);
        else if (entry.type === "stdio" && entry.command) readyMcp[entry.name] = { type: "stdio", command: entry.command, args: entry.args ?? [], env: {} };
        else if ((entry.type === "http" || entry.type === "sse") && entry.url) {
          readyMcp[entry.name] = { type: entry.type, url: entry.url, headers: {} };
          checklist.mcp.push(`${entry.name} (if it uses OAuth, sign in via Settings → Cloud environment → MCP)`);
        }
      }
      if (Object.keys(readyMcp).length) await run(`cloud MCP (${Object.keys(readyMcp).join(", ")})`, () => sandboxes.environment({ action: "mcp", servers: readyMcp, remove: [] }));
      const existingVars = new Set(((await sandboxes.environment({ action: "get" }).catch(() => null))?.variables ?? []).map((v) => v.name));
      for (const name of bundle.cloud.requiredEnvVars ?? []) if (!existingVars.has(name)) checklist.envVars.push(name);
      const gh = await githubAuth(deps).catch(() => null);
      if (gh && gh.state !== "connected") checklist.notes.push("Connect GitHub in Settings → Cloud environment (or `room-cli cloud github login`).");
    }
  }

  const signedInAgents = new Set(await macSignedInAgents().catch(() => []));
  for (const p of bundle.providers ?? []) if (!signedInAgents.has(p)) checklist.providers.push(p);
  if (!signedIn && bundle.cloud?.requiredEnvVars?.length) checklist.envVars.push(...bundle.cloud.requiredEnvVars);

  deps.hub.notifySystem(["config-changed", "plugins-changed"]);
  return { applied, skipped, errors, checklist };
}

export async function shareSetupBundle(deps: AppDeps, plugins: PluginService, catalog: PluginCatalogService | undefined, action: "save" | "get" | "stop", opts: { rotate?: boolean } = {}) {
  const sandboxes = cloudroom(deps).sandboxes;
  if (!await sandboxes.account().catch(() => null)) throw new ApiError(409, "cloudroom_signed_out", "Sign in to Cloudroom to share your setup.");
  try {
    const payload = action === "save" ? { action: "save", rotate: opts.rotate === true, bundle: await exportSetupBundle(deps, plugins, catalog, true) } : { action };
    const reply = await sandboxes.setupShare(payload) as { share?: { url: string; token: string; updatedAt: string; expiresAt: string } | null };
    return reply?.share ?? null;
  } catch (error) {
    const status = error instanceof CloudroomError && error.status !== null && error.status < 500 ? error.status : 503;
    throw new ApiError(status as 400, "cloudroom_setup_share", errMsg(error));
  }
}
