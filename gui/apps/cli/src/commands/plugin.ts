import { watch } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Command } from "commander";
import { z } from "zod";
import {
  parseDataDirEnvValue,
  resolveProdDataDir,
} from "@cloudroom/config/runtime";
import {
  derivePluginId,
  jsonValueSchema,
  LEGACY_BB_PLUGIN_SDK_NPM_VERSION,
  PLUGIN_SDK_NPM_VERSION,
  PLUGIN_SDK_PACKAGE_NAME,
  PLUGIN_SDK_VERSION,
} from "@cloudroom/domain";
import {
  pluginCliCall,
  RESERVED_ROOM_CLI_COMMANDS,
} from "@cloudroom/domain/plugin-cli";
import {
  buildPluginApp,
  buildPluginHost,
  buildPluginServer,
  createPluginDevLoop,
  PLUGIN_TOOLCHAIN_PINS,
  resolvePluginBuildToolchain,
  type PluginBuildToolchain,
} from "@cloudroom/plugin-build";
import { RoomHttpError, pluginMutationResponseSchema } from "@cloudroom/sdk";
import {
  CURATED_PLUGIN_MARKETPLACE_NAME,
  type InstalledPlugin,
  type PluginApplyUpdateResult,
  type PluginCatalogInstallPlan,
  type PluginCatalogResolvedSource,
  type PluginUpdateCheckEntry,
} from "@cloudroom/server-contract";
import {
  migratePluginToPackageLayout,
  resolvePluginSdkLayout,
  scaffoldPlugin,
  setPluginSdkPin,
  syncPluginTypes,
  type PluginPackageLayoutMigration,
} from "@cloudroom/templates/plugin-scaffold";
import { action } from "../action.js";
import { cliFetch, createCliRoomSdk } from "../client.js";
import { exitWhenIdle, runPluginCliCommand } from "../plugin-cli-proxy.js";
import { renderBorderlessTable } from "../table.js";
import { resolveRoomCliVersion } from "../version.js";
import {
  getErrorMessage,
  outputJson,
  type JsonOutputOptions,
} from "./helpers.js";

const PLUGIN_NAME_RE =
  /^(?:@[a-z0-9][a-z0-9-]*\/)?(?:room|bb)-plugin-[a-z0-9][a-z0-9-]*$/;
const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*$/;
const QUALIFIED_CATALOG_RE = /^([a-z0-9][a-z0-9-]*)@([a-z0-9][a-z0-9-]*)$/u;
const NEGATIVE_NUM_RE = /^-(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

const settingDescriptorSchema = z.object({
  type: z.enum(["string", "number", "boolean", "select", "project"]),
  label: z.string(),
  description: z.string().optional(),
  secret: z.literal(true).optional(),
  default: z.union([z.string(), z.number().finite(), z.boolean()]).optional(),
  options: z.array(z.string()).optional(),
});
const settingsReplySchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  schema: z.record(z.string(), settingDescriptorSchema).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
});
const tokenReplySchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  token: z.string().optional(),
});
const logsReplySchema = z.object({
  ok: z.boolean(),
  error: z.string().optional(),
  lines: z.array(z.string()).optional(),
});
const pkgMetaSchema = z.object({
  name: z.string().optional(),
  version: z.string().optional(),
});
const manifestSectionSchema = z.object({
  server: z.unknown().optional(),
  app: z.unknown().optional(),
  host: z.unknown().optional(),
});
const manifestSchema = z.object({
  room: manifestSectionSchema.optional(),
  bb: manifestSectionSchema.optional(),
});
function manifestSection(
  manifest: z.infer<typeof manifestSchema> | null | undefined,
): z.infer<typeof manifestSectionSchema> | undefined {
  return manifest?.room ?? manifest?.bb;
}
const secretFlagSchema = z.object({ set: z.boolean().optional() });
const scaffoldDepsSchema = z.object({
  dependencies: z.record(z.string(), z.string()).default({}),
  devDependencies: z.record(z.string(), z.string()).default({}),
});

type SettingDescriptor = z.infer<typeof settingDescriptorSchema>;
type SettingsReply = z.infer<typeof settingsReplySchema>;

const UPDATE_LABELS: Record<PluginUpdateCheckEntry["outcome"], string> = {
  current: "current",
  "update-available": "update available",
  pinned: "pinned",
  incompatible: "incompatible",
  unavailable: "unavailable",
};

export function resolveNewPluginTarget(
  name: string,
): { directoryName: string; packageName: string } | null {
  const pkg = name.startsWith("@")
    ? name
    : name.startsWith("room-plugin-") || name.startsWith("bb-plugin-")
      ? name
      : `room-plugin-${name}`;
  if (!PLUGIN_NAME_RE.test(pkg)) return null;
  const id = derivePluginId(pkg);
  if (RESERVED_ROOM_CLI_COMMANDS.includes(id)) return null;
  return {
    packageName: pkg,
    directoryName: pkg.slice(pkg.indexOf("/") + 1),
  };
}

function getToolchainRoot(): string {
  const raw = process.env.ROOM_DATA_DIR;
  const homeDir = homedir();
  const dataDir =
    raw && raw.trim()
      ? parseDataDirEnvValue({ homeDir, rawDataDir: raw })
      : resolveProdDataDir({ homeDir });
  return join(dataDir, "plugins");
}

function loadBuildToolchain(): Promise<PluginBuildToolchain> {
  return resolvePluginBuildToolchain(getToolchainRoot(), {
    onFetchStart: () => {
      const pins = Object.entries(PLUGIN_TOOLCHAIN_PINS)
        .map(([k, v]) => `${k}@${v}`)
        .join(", ");
      console.log("Downloading the plugin build toolchain (one time)…");
      console.log(`  ${pins}`);
    },
    onFetchDone: (ms) => {
      console.log(`Toolchain ready (${(ms / 1000).toFixed(1)}s)`);
    },
  });
}

async function readManifestFile(
  rootDir: string,
): Promise<z.infer<typeof manifestSchema> | null> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(join(rootDir, "package.json"), "utf8"),
    );
    return manifestSchema.parse(parsed);
  } catch {
    return null;
  }
}

async function assertValidPluginDir(
  rootDir: string,
): Promise<z.infer<typeof manifestSchema>> {
  const manifest = await readManifestFile(rootDir);
  if (!manifest) {
    console.error(
      `No readable package.json in ${rootDir} — run from a plugin directory or pass its path.`,
    );
    process.exit(1);
  }
  if (typeof manifestSection(manifest)?.server !== "string") {
    console.error(
      `${rootDir} is not a Cloudroom plugin — package.json has no "room.server" entry.`,
    );
    process.exit(1);
  }
  return manifest;
}

function sdkTargetFor(packageName: string | null): {
  packageName: string;
  npmVersion: string;
} {
  if (packageName === "@get-bb/plugin-sdk") {
    return {
      packageName: "@get-bb/plugin-sdk",
      npmVersion: LEGACY_BB_PLUGIN_SDK_NPM_VERSION,
    };
  }
  return {
    packageName: PLUGIN_SDK_PACKAGE_NAME,
    npmVersion: PLUGIN_SDK_NPM_VERSION,
  };
}

function checkStaleSdkPin(
  pin: string | null,
  packageName: string | null,
): void {
  const target = sdkTargetFor(packageName);
  if (!pin || !EXACT_SEMVER_RE.test(pin) || pin === target.npmVersion) {
    return;
  }
  console.warn(
    `This plugin pins ${target.packageName} ${pin}; this Cloudroom pins ${target.npmVersion} — \`room-cli plugin types\` updates the pin.`,
  );
}

async function syncTypesIfVendored(
  rootDir: string,
  hasApp: boolean,
): Promise<void> {
  const layout = await resolvePluginSdkLayout(rootDir);
  if (layout.kind === "package") {
    checkStaleSdkPin(layout.pin, layout.packageName);
    return;
  }
  let synced: Awaited<ReturnType<typeof syncPluginTypes>>;
  try {
    synced = await syncPluginTypes({ rootDir, app: hasApp });
  } catch (err) {
    console.warn(`Could not refresh types/ — ${getErrorMessage(err)}`);
    return;
  }
  const written = synced.filter((f) => f.outcome === "written");
  if (written.length > 0) {
    console.log(
      `Refreshed SDK declarations: ${written.map((f) => f.path).join(", ")}`,
    );
  }
  console.log(
    `This plugin vendors types/ — \`room-cli plugin migrate\` switches it to the ${PLUGIN_SDK_PACKAGE_NAME} npm package.`,
  );
}

async function runNpm(
  args: readonly string[],
  opts: { cwd?: string; killSignal?: NodeJS.Signals; timeout?: number },
): Promise<{ stderr: string; stdout: string }> {
  const { exec, execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  if (process.platform === "win32") {
    return promisify(exec)(["npm", ...args].join(" "), opts);
  }
  return promisify(execFile)("npm", [...args], opts);
}

async function checkNpmSdkPublished(): Promise<void> {
  let state: "published" | "missing" | "unknown";
  try {
    const { stdout } = await runNpm(
      ["view", `${PLUGIN_SDK_PACKAGE_NAME}@${PLUGIN_SDK_NPM_VERSION}`, "version", "--json"],
      { timeout: 5_000, killSignal: "SIGKILL" },
    );
    state = stdout.trim() ? "published" : "missing";
  } catch (err) {
    const combined = [
      (err as { stderr?: unknown }).stderr,
      (err as { stdout?: unknown }).stdout,
      err instanceof Error ? err.message : "",
    ]
      .filter((v): v is string => typeof v === "string")
      .join("\n");
    state =
      combined.includes("E404") || combined.includes("404 Not Found")
        ? "missing"
        : "unknown";
  }

  if (state === "published") return;
  if (state === "unknown") {
    console.warn(
      `Warning: could not reach the npm registry to verify that ${PLUGIN_SDK_PACKAGE_NAME} ${PLUGIN_SDK_NPM_VERSION} — the version this Cloudroom pins — is published.`,
    );
    console.warn(
      "  If `npm install` fails to resolve it, the version may not be on your registry yet.",
    );
    return;
  }
  console.warn(
    `Warning: ${PLUGIN_SDK_PACKAGE_NAME} ${PLUGIN_SDK_NPM_VERSION} — the version this Cloudroom pins — was not found on npm.`,
  );
  console.warn(
    "  `npm install` in the new plugin will fail until that version publishes.",
  );
  console.warn(
    "  To work around it, pack the SDK from a cloudroom checkout and point the",
  );
  console.warn("  devDependency at the tarball:");
  console.warn(
    "    (cd <cloudroom-repo>/gui && node packages/plugin-sdk/scripts/pack-cloudroom-sdk.mjs --pack /tmp)",
  );
  console.warn(
    `    npm pkg set devDependencies.${PLUGIN_SDK_PACKAGE_NAME}="file:/tmp/cloudroom-dev-plugin-sdk-${PLUGIN_SDK_VERSION}.tgz"`,
  );
}

async function hasPackageInNodeModules(
  startDir: string,
  pkgName: string,
): Promise<boolean> {
  const parts = pkgName.split("/");
  let dir = startDir;
  while (true) {
    try {
      await access(join(dir, "node_modules", ...parts));
      return true;
    } catch {
      const up = dirname(dir);
      if (up === dir) return false;
      dir = up;
    }
  }
}

async function verifyScaffoldDeps(targetDir: string): Promise<string | null> {
  let names: string[];
  try {
    const parsed = scaffoldDepsSchema.parse(
      JSON.parse(await readFile(join(targetDir, "package.json"), "utf8")),
    );
    names = [
      ...Object.keys(parsed.dependencies),
      ...Object.keys(parsed.devDependencies),
    ];
  } catch {
    return "the generated package.json could not be read back";
  }
  const missing: string[] = [];
  for (const name of names) {
    if (!(await hasPackageInNodeModules(targetDir, name))) missing.push(name);
  }
  return missing.length === 0
    ? null
    : `${missing.sort().join(", ")} missing from node_modules`;
}

function formatNpmTail(cause: unknown): string {
  if (!cause || typeof cause !== "object") return "";
  const pick = (field: "stderr" | "stdout") => {
    const raw = field in cause ? (cause as Record<string, unknown>)[field] : "";
    return typeof raw === "string"
      ? raw.trim().split("\n").slice(-8).join("\n")
      : "";
  };
  const snippet = pick("stderr") || pick("stdout");
  if (!snippet) return "";
  return `\n${snippet
    .split("\n")
    .map((l) => `  ${l}`)
    .join("\n")}`;
}

async function runScaffoldNpmInstall(targetDir: string): Promise<boolean> {
  try {
    await runNpm(["install", "--include=dev", "--no-fund", "--no-audit"], {
      cwd: targetDir,
    });
  } catch (err) {
    console.warn(
      `Could not run npm install — run it in the plugin directory before \`room-cli plugin build\`.${formatNpmTail(err)}`,
    );
    return false;
  }
  const gap = await verifyScaffoldDeps(targetDir);
  if (gap !== null) {
    console.warn(
      `npm install reported success but ${gap} — run \`npm install --include=dev\` in the plugin directory before \`room-cli plugin build\`.`,
    );
    return false;
  }
  console.log("Installed dependencies (npm install).");
  return true;
}

async function requestPluginsApi(
  baseUrl: string,
  suffix: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  body?: unknown,
): Promise<unknown> {
  const res = await cliFetch(`${baseUrl}/api/v1/plugins${suffix}`, {
    method,
    ...(body !== undefined
      ? {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(
      `Unexpected response from /api/v1/plugins${suffix} (${res.status}): ${text.slice(0, 200)}`,
    );
  }
  if (!res.ok && res.status !== 400 && res.status !== 404 && res.status !== 422) {
    throw new Error(`/api/v1/plugins${suffix} failed: HTTP ${res.status}`);
  }
  return data;
}

/** `plugin build`: compiles the plugin into dist/ and prints what it wrote. `plugin publish` runs it first. */
async function buildPluginDist(rootDir: string): Promise<void> {
  const version = resolveRoomCliVersion();
  const manifest = await readManifestFile(rootDir);
  const section = manifestSection(manifest);
  const hasApp = typeof section?.app === "string";
  const hasHost = typeof section?.host === "string";
  if (typeof section?.server === "string") {
    await syncTypesIfVendored(rootDir, hasApp);
  }
  const tc = await loadBuildToolchain();
  const serverOut = await buildPluginServer(rootDir, version, tc);
  const outputs = [serverOut.jsPath, serverOut.mapPath, serverOut.metaPath];
  if (hasApp) {
    const appOut = await buildPluginApp(rootDir, version, tc);
    outputs.push(appOut.jsPath, appOut.cssPath, appOut.metaPath);
  }
  if (hasHost) {
    const hostOut = await buildPluginHost(rootDir, version, tc);
    outputs.push(hostOut.jsPath, hostOut.mapPath, hostOut.metaPath);
  }
  for (const outPath of outputs) {
    console.log(relative(process.cwd(), outPath));
  }
}

/** Publishes or unpublishes on cloudroom.dev, through the app, as the signed-in Cloudroom account. */
async function requestPublishedPlugin(
  baseUrl: string,
  body: { action: "publish"; path: string } | { action: "hide"; id: string },
): Promise<{ id: string; version?: string }> {
  const res = await cliFetch(`${baseUrl}/api/v1/cloudroom/account/plugins`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; version?: string; message?: string };
  if (!res.ok || !data.id) failExit({ error: data.message ?? `Request failed: HTTP ${res.status}` });
  return { id: data.id, version: data.version };
}

function failExit(res: { error?: string }): never {
  console.error(res.error ?? "Command failed");
  process.exit(1);
}

function emitMutationJson(
  opts: JsonOutputOptions,
  res: { ok: boolean },
): boolean {
  if (!outputJson(opts, res)) return false;
  // Set the code and return: process.exit() here cuts piped JSON off at the 64 KiB pipe buffer (#5684).
  if (!res.ok) process.exitCode = 1;
  return true;
}

async function requireConfirmation(
  prompt: string,
  nonTtyError: string,
  skip: boolean,
): Promise<void> {
  if (skip) return;
  if (!process.stdin.isTTY) {
    console.error(nonTtyError);
    process.exit(1);
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const ans = (await rl.question(`${prompt} [y/N] `)).trim().toLowerCase();
  rl.close();
  if (ans !== "y" && ans !== "yes") {
    console.log("Aborted.");
    process.exit(1);
  }
}

function fmtDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function fmtIso(ts: number): string {
  const d = new Date(ts);
  return Number.isFinite(d.getTime()) ? d.toISOString() : String(ts);
}

function renderPluginSummary(p: InstalledPlugin): void {
  const state = p.enabled ? p.status : "disabled";
  const detail = p.statusDetail ? `  (${p.statusDetail})` : "";
  console.log(`${p.id}@${p.version}  ${state}${detail}`);
  console.log(`  source: ${p.source}`);
  if (p.handlerStats && p.handlerStats.count > 0) {
    const errs =
      p.handlerStats.errorCount > 0
        ? `, ${p.handlerStats.errorCount} errors`
        : "";
    console.log(
      `  handlers: ${p.handlerStats.count} calls / ${fmtDuration(p.handlerStats.totalMs)} total / ${fmtDuration(p.handlerStats.maxMs)} max${errs}`,
    );
  }
  for (const svc of p.services ?? []) {
    console.log(`  service ${svc.name}: ${svc.state}`);
  }
  for (const sched of p.schedules ?? []) {
    const last = sched.lastStatus ? `, last: ${sched.lastStatus}` : "";
    const err = sched.lastError ? ` (${sched.lastError})` : "";
    console.log(
      `  schedule ${sched.name} (${sched.cron}): next ${new Date(sched.nextRunAt).toISOString()}${last}${err}`,
    );
  }
  if (p.cliCommand) {
    const clash = RESERVED_ROOM_CLI_COMMANDS.includes(p.cliCommand.name)
      ? ` (core command "room-cli ${p.cliCommand.name}" takes precedence)`
      : "";
    console.log(
      `  command: ${pluginCliCall(p.id, p.cliCommand.name)} — ${p.cliCommand.summary}${clash}`,
    );
  }
}

function renderSettings(res: SettingsReply): void {
  const schema = res.schema ?? {};
  const values = res.values ?? {};
  const keys = Object.keys(schema);
  if (keys.length === 0) {
    console.log("This plugin declares no settings.");
    return;
  }
  for (const k of keys) {
    const desc = schema[k];
    if (!desc) continue;
    const tags = [
      desc.type,
      ...(desc.secret ? ["secret"] : []),
      ...(desc.options ? [`options: ${desc.options.join("|")}`] : []),
    ].join(", ");
    let valText: string;
    if (desc.secret) {
      const parsed = secretFlagSchema.safeParse(values[k]);
      valText = parsed.success && parsed.data.set ? "[set]" : "[not set]";
    } else {
      valText = values[k] === undefined ? "(unset)" : JSON.stringify(values[k]);
    }
    console.log(`${k} = ${valText}  (${tags})`);
    console.log(
      `  ${desc.label}${desc.description ? ` — ${desc.description}` : ""}`,
    );
  }
}

function coerceSettingValue(
  desc: SettingDescriptor,
  key: string,
  raw: string,
): string | number | boolean {
  if (desc.type === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    console.error(`Setting "${key}" is a boolean — pass true or false.`);
    process.exit(1);
  }
  if (desc.type === "select" && !desc.options?.includes(raw)) {
    console.error(
      `Setting "${key}" must be one of: ${desc.options?.join(", ") ?? ""}`,
    );
    process.exit(1);
  }
  if (desc.type === "number") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed === "number" && Number.isFinite(parsed)) return parsed;
    console.error(`Setting "${key}" is a number — pass a finite number.`);
    process.exit(1);
  }
  return raw;
}

function applyTagPrefix(source: string, prefix: string): string {
  const at = source.lastIndexOf("@");
  const spec = at > 0 ? source.slice(at + 1) : "";
  if ((!source.startsWith("git:") && !/^https?:\/\//iu.test(source)) || !spec) {
    throw new Error(
      "--tag-prefix applies to a git: source with a semver range, such as git:github.com/acme/repo@^1.2.0.",
    );
  }
  if (spec.startsWith("semver:") || spec.startsWith("ref:")) {
    throw new Error(
      `Use --tag-prefix or an explicit "${spec.split(":")[0] ?? ""}:" spec, not both.`,
    );
  }
  return `${source.slice(0, at)}@semver:${prefix}:${spec}`;
}

type InstallTarget =
  | { kind: "source"; source: string; summary: string }
  | { kind: "catalog"; plan: PluginCatalogInstallPlan };

async function resolveInstallTarget(
  baseUrl: string,
  input: string,
): Promise<InstallTarget> {
  if (
    input.startsWith("path:") ||
    input.startsWith("npm:") ||
    input.startsWith("git:") ||
    input.startsWith("builtin:")
  ) {
    if (input.startsWith("path:")) {
      const abs = resolve(input.slice(5));
      return { kind: "source", source: `path:${abs}`, summary: `Installing ${abs}` };
    }
    return { kind: "source", source: input, summary: `Installing ${input}` };
  }
  if (/^https?:\/\//iu.test(input)) {
    return { kind: "source", source: input, summary: `Installing ${input}` };
  }
  if (
    input.includes("/") ||
    input.includes("\\") ||
    input.startsWith(".") ||
    input.startsWith("~")
  ) {
    const abs = resolve(input);
    return { kind: "source", source: `path:${abs}`, summary: `Installing ${abs}` };
  }

  const sdk = createCliRoomSdk(baseUrl);
  const qualified = QUALIFIED_CATALOG_RE.exec(input);
  if (qualified) {
    return {
      kind: "catalog",
      plan: await sdk.plugins.catalog.installPlan({
        entryId: qualified[1] ?? "",
        marketplace: qualified[2] ?? "",
      }),
    };
  }
  if (!input.includes("@")) {
    const { results } = await sdk.plugins.catalog.search({ query: input });
    if (results.some((r) => r.entryId === input)) {
      return {
        kind: "catalog",
        plan: await sdk.plugins.catalog.installPlan({ entryId: input }),
      };
    }
  }

  const onDisk = await access(resolve(input))
    .then(() => true)
    .catch(() => false);
  if (!onDisk) {
    throw new Error(
      `Could not resolve "${input}" as either a catalog plugin or a path on disk. Use a Git repository URL, path:<path>, npm:<package>, git:<url>[@<ref>], or git:<url>@<semver-range> to choose an interpretation explicitly.`,
    );
  }
  const abs = resolve(input);
  return { kind: "source", source: `path:${abs}`, summary: `Installing ${abs}` };
}

function formatCatalogSource(src: PluginCatalogResolvedSource): string[] {
  if (src.kind === "npm") {
    return [
      `  npm package: ${src.package}@${src.range ?? src.tag ?? "latest"}`,
      ...(src.registry !== undefined ? [`  registry: ${src.registry}`] : []),
      ...(src.resolvedVersion !== undefined
        ? [`  resolves to version: ${src.resolvedVersion}`]
        : []),
      ...(src.unresolvedReason !== undefined
        ? [`  not resolved right now: ${src.unresolvedReason}`]
        : []),
    ];
  }
  const lines = [`  git repository: ${src.url}`];
  if (src.subdir !== undefined) lines.push(`  subdirectory: ${src.subdir}`);
  if (src.ref !== undefined) lines.push(`  ref: ${src.ref}`);
  if (src.range !== undefined) {
    const tagNote =
      src.tagPrefix !== undefined ? ` (tags ${src.tagPrefix}vX.Y.Z)` : "";
    lines.push(`  semver range: ${src.range}${tagNote}`);
  }
  if (src.resolvedTag !== undefined) {
    lines.push(`  resolves to tag: ${src.resolvedTag}`);
  }
  if (src.resolvedCommit !== undefined) {
    lines.push(`  resolves to commit: ${src.resolvedCommit}`);
  }
  if (src.unresolvedReason !== undefined) {
    lines.push(`  not resolved right now: ${src.unresolvedReason}`);
  }
  return lines;
}

// Only bundled plugins are reviewed by Cloudroom; no marketplace listing is, its own catalog included.
function describeInstallPlan(plan: PluginCatalogInstallPlan): string {
  if (plan.kind === "bundled") {
    return `Installing ${plan.displayName}, bundled with Cloudroom (${plan.source})`;
  }
  const author =
    plan.author.url !== null
      ? `${plan.author.name} (${plan.author.url})`
      : plan.author.name;
  const listing =
    plan.marketplace === CURATED_PLUGIN_MARKETPLACE_NAME
      ? "anyone can list a plugin there"
      : "a third-party marketplace";
  return [
    `Installing ${plan.displayName} (${plan.entryId}@${plan.marketplace})`,
    `  marketplace: ${plan.marketplaceDisplayName} — ${listing}, not reviewed by Cloudroom`,
    `  author: ${author}`,
    ...formatCatalogSource(plan.resolvedSource),
  ].join("\n");
}

function renderMigrationSteps(plan: PluginPackageLayoutMigration): void {
  if (plan.pin) {
    console.log(
      `  package.json   ${plan.sdkField} "${PLUGIN_SDK_PACKAGE_NAME}": ${plan.pin.from ?? "(none)"} → ${plan.pin.to}`,
    );
  }
  if (plan.movedFromDependencies) {
    console.log(
      `  package.json   move "${PLUGIN_SDK_PACKAGE_NAME}" from dependencies to devDependencies`,
    );
  }
  for (const name of plan.removedFromDevDependencies) {
    console.log(
      `  package.json   remove "${name}" from devDependencies (it stays in dependencies)`,
    );
  }
  if (plan.enginesFloor) {
    console.log(
      `  package.json   engines.roomPluginSdk: ${plan.enginesFloor.from ?? "(none)"} → ${plan.enginesFloor.to}`,
    );
  }
  for (const k of plan.removedPathMaps) {
    console.log(`  tsconfig.json  remove compilerOptions.paths "${k}"`);
  }
  for (const inc of plan.removedIncludes) {
    console.log(`  tsconfig.json  remove include entry "${inc}"`);
  }
  for (const f of plan.deletedFiles) console.log(`  delete         ${f}`);
  if (plan.removedTypesDir) {
    console.log("  delete         types/ (empty after the deletions above)");
  }
  for (const f of plan.rewrittenImports) {
    console.log(
      `  rewrite        ${f.path} (${f.imports} legacy SDK import${f.imports === 1 ? "" : "s"} → "${PLUGIN_SDK_PACKAGE_NAME}")`,
    );
  }
}

function stripHttpPrefix(err: unknown): string {
  if (err instanceof RoomHttpError) return err.message.replace(/^HTTP \d+: /u, "");
  return getErrorMessage(err);
}

export function registerPluginCommands(
  program: Command,
  getUrl: () => string,
): void {
  const plugin = program
    .command("plugin")
    .description("Manage Cloudroom plugins")
    .enablePositionalOptions();

  registerPluginRpcSubcommands(plugin, getUrl);
  registerPluginCatalogSubcommands(plugin, getUrl);
  registerPluginAuthoringSubcommands(plugin, getUrl);
  registerPluginRuntimeSubcommands(plugin, program, getUrl);
}

function registerPluginRpcSubcommands(
  plugin: Command,
  getUrl: () => string,
): void {
  const rpc = plugin
    .command("rpc")
    .description("Inspect discoverable plugin RPC methods");

  rpc
    .command("list [plugin-id]")
    .option("--method <name>", "Filter by exact method name")
    .option("--json", "Output JSON")
    .action(
      action(
        async (
          pluginId: string | undefined,
          opts: JsonOutputOptions & { method?: string },
        ) => {
          const methods = await createCliRoomSdk(
            getUrl(),
          ).plugins.experimental_discoverRpc({ pluginId, method: opts.method });
          if (outputJson(opts, methods)) return;
          if (methods.length === 0) console.log("No discoverable RPC methods.");
          for (const m of methods) {
            console.log(
              `${m.pluginId}  ${m.method}  ${m.methodDescription ?? m.registrationDescription ?? ""}`,
            );
          }
        },
      ),
    );

  rpc
    .command("call <plugin-id> <method>")
    .description("Call a plugin RPC method with server-side schema validation")
    .option(
      "--input-file <path>",
      "Read JSON input from a file; defaults to null",
    )
    .option("--json", "Output JSON")
    .action(
      action(
        async (
          pluginId: string,
          method: string,
          opts: JsonOutputOptions & { inputFile?: string },
        ) => {
          const input =
            opts.inputFile !== undefined
              ? jsonValueSchema.parse(
                  JSON.parse(await readFile(opts.inputFile, "utf8")),
                )
              : null;
          const res = await createCliRoomSdk(getUrl()).plugins.callRpc({
            pluginId,
            method,
            input,
            outputSchema: jsonValueSchema,
          });
          if (outputJson(opts, res)) return;
          console.log(JSON.stringify(res, null, 2));
        },
      ),
    );

  rpc
    .command("inspect <plugin-id> [method]")
    .option("--json", "Output JSON")
    .action(
      action(
        async (
          pluginId: string,
          method: string | undefined,
          opts: JsonOutputOptions,
        ) => {
          const methods = await createCliRoomSdk(
            getUrl(),
          ).plugins.experimental_discoverRpc({ pluginId, method });
          if (outputJson(opts, methods)) return;
          if (methods.length === 0) console.log("No discoverable RPC methods.");
          for (const m of methods) {
            console.log(`${m.pluginId} · ${m.method}`);
            if (m.registrationDescription !== null) {
              console.log(m.registrationDescription);
            }
            if (m.methodDescription !== null) console.log(m.methodDescription);
            console.log("Input schema:", JSON.stringify(m.inputSchema, null, 2));
            console.log(
              "Output schema:",
              JSON.stringify(m.outputSchema, null, 2),
            );
          }
        },
      ),
    );
}

function registerPluginCatalogSubcommands(
  plugin: Command,
  getUrl: () => string,
): void {
  plugin
    .command("search <query>")
    .description(
      "Search every plugin the store lists: the plugins bundled with the app, the bb-community catalog (plugins published with room-cli plugin publish, plus compatible BB plugins), and any third-party marketplace added on this host. The Marketplace column names the source; only the bundled plugins are reviewed by Cloudroom",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (query: string, opts: JsonOutputOptions) => {
        const { results } = await createCliRoomSdk(
          getUrl(),
        ).plugins.catalog.search({ query });
        if (outputJson(opts, results)) return;
        const showMp = results.some((r) => !r.official);
        const showInstalls = results.some((r) => r.installs !== null);
        const rows = results.map((r) => [
          r.displayName,
          r.description,
          r.category ?? "Uncategorized",
          ...(showMp ? [r.marketplaceDisplayName] : []),
          ...(showInstalls
            ? [r.installs === null ? "" : r.installs.toLocaleString("en-US")]
            : []),
          r.installed
            ? "✓ installed"
            : r.compatible
              ? "compatible"
              : `requires newer Cloudroom${r.incompatibleReason ? `: ${r.incompatibleReason}` : ""}`,
        ]);
        console.log(
          renderBorderlessTable(
            {
              head: [
                "Name",
                "Description",
                "Category",
                ...(showMp ? ["Marketplace"] : []),
                ...(showInstalls ? ["Installs"] : []),
                "Status",
              ],
              colWidths: [
                showMp ? 22 : 24,
                showMp ? 30 : 38,
                24,
                ...(showMp ? [22] : []),
                ...(showInstalls ? [10] : []),
                showMp ? 34 : 40,
              ],
              trimTrailingWhitespace: true,
            },
            rows,
          ),
        );
      }),
    );

  plugin
    .command("list")
    .description("List installed plugins and their status")
    .option("--json", "Output JSON")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const res = await createCliRoomSdk(getUrl()).plugins.list();
        if (outputJson(opts, res)) return;
        if (res.plugins.length === 0) {
          console.log("No plugins installed.");
          return;
        }
        for (const p of res.plugins) renderPluginSummary(p);
      }),
    );

  plugin
    .command("source <id>")
    .description("Show an installed plugin's resolved source and history")
    .option("--json", "Output JSON")
    .action(
      action(async (id: string, opts: JsonOutputOptions) => {
        const src = await createCliRoomSdk(getUrl()).plugins.getSource({
          pluginId: id,
        });
        if (outputJson(opts, src)) return;
        console.log(id);
        console.log(`  requested: ${src.requested}`);
        console.log(`  resolved: ${src.resolved}`);
        if (src.subdirectory !== undefined) {
          console.log(`  subdirectory: ${src.subdirectory}`);
        }
        if (src.range !== undefined) console.log(`  range: ${src.range}`);
        if (src.tagPrefix !== undefined) {
          console.log(`  tag prefix: ${src.tagPrefix}`);
        }
        if (src.resolvedTag !== undefined) {
          console.log(`  tag: ${src.resolvedTag}`);
        }
        if (src.registry) console.log(`  registry: ${src.registry}`);
        if (src.integrity) console.log(`  integrity: ${src.integrity}`);
        const roomEngine = src.engines.room ?? src.engines.bb;
        const sdkEngine =
          src.engines.roomPluginSdk ?? src.engines.bbPluginSdk;
        if (roomEngine) console.log(`  engines.room: ${roomEngine}`);
        if (sdkEngine) {
          console.log(`  engines.roomPluginSdk: ${sdkEngine}`);
        }
        if (src.installedAt !== undefined) {
          console.log(`  installed: ${fmtIso(src.installedAt)}`);
        }
        if (src.history.length === 0) {
          console.log("  history: none");
          return;
        }
        console.log("  history:");
        for (const h of src.history) {
          console.log(`    ${h.version}  ${fmtIso(h.activatedAt)}`);
        }
      }),
    );

  plugin
    .command("install <source>")
    .description(
      "Install a catalog entry by name or <entry>@<marketplace>, a Git repository URL, a local path, builtin:<name>, git:<url>[@<ref|semver-range>], or npm:<name>@<version>. Only bundled plugins are reviewed by Cloudroom, so any other catalog entry's confirmation names the marketplace, the author, and the exact resolved commit or version, and the install is pinned to it (managed sources validate engines ranges and build artifacts; bundled plugin ids are reserved)",
    )
    .option(
      "--subdirectory <path>",
      "Install one plugin directory of a multi-plugin git:/path: repository",
    )
    .option(
      "--plugin <name>",
      "Install the .cloudroom/plugins.json entry with this name (git:/path: repositories)",
    )
    .option(
      "--tag-prefix <prefix>",
      "Resolve a git: semver range over <prefix>vX.Y.Z tags (monorepo tagging)",
    )
    .option(
      "--yes",
      "Skip this prompt. With the desktop app, a person still approves the install in the app",
    )
    .option("--json", "Output JSON")
    .action(
      action(
        async (
          source: string,
          opts: JsonOutputOptions & {
            plugin?: string;
            subdirectory?: string;
            tagPrefix?: string;
            yes?: boolean;
          },
        ) => {
          if (opts.subdirectory !== undefined && opts.plugin !== undefined) {
            throw new Error(
              "Use --subdirectory or --plugin, not both: --plugin resolves a name from .cloudroom/plugins.json to a subdirectory.",
            );
          }
          const url = getUrl();
          const adjusted =
            opts.tagPrefix !== undefined
              ? applyTagPrefix(source, opts.tagPrefix)
              : source;
          const target = await resolveInstallTarget(url, adjusted);
          if (target.kind === "catalog" && opts.tagPrefix !== undefined) {
            throw new Error(
              `"${source}" is a catalog entry; --tag-prefix applies to git: sources only.`,
            );
          }
          if (
            target.kind === "catalog" &&
            (opts.subdirectory !== undefined || opts.plugin !== undefined)
          ) {
            throw new Error(
              `"${source}" is a catalog entry; --subdirectory and --plugin apply to git: and path: repositories only.`,
            );
          }

          let summary =
            target.kind === "source"
              ? target.summary
              : describeInstallPlan(target.plan);

          if (target.kind === "source" && target.source.startsWith("path:")) {
            const dir = target.source.slice(5);
            try {
              const pkg = pkgMetaSchema.parse(
                JSON.parse(await readFile(join(dir, "package.json"), "utf8")),
              );
              if (pkg.name) {
                summary = `Installing ${pkg.name}@${pkg.version ?? "?"} from ${dir}`;
                const pid = derivePluginId(pkg.name);
                const { plugins } = await createCliRoomSdk(url).plugins.list();
                const existing = plugins.find((p) => p.id === pid);
                if (
                  existing &&
                  existing.source.startsWith("path:") &&
                  existing.rootDir !== dir
                ) {
                  summary += `\nThis moves "${pid}" from ${existing.rootDir}; its settings, secrets, and schedules are kept.`;
                }
              }
            } catch {
              // Keep generic summary if package.json is missing or unreadable.
            }
          }

          if (opts.subdirectory !== undefined) {
            summary = `${summary} (subdirectory ${opts.subdirectory})`;
          }
          if (opts.plugin !== undefined) {
            summary = `${summary} (collection plugin ${opts.plugin})`;
          }
          if (!opts.json) {
            console.log(summary);
            console.log(
              "Plugins are full-trust code running inside the Cloudroom server. They can read all local Cloudroom data, including other plugins' secrets.",
            );
          }
          await requireConfirmation(
            "Install?",
            "Refusing to install without confirmation — re-run with --yes.",
            opts.yes === true,
          );

          const sdk = createCliRoomSdk(url);
          const installed =
            target.kind === "source"
              ? await sdk.plugins.install({
                  source: target.source,
                  ...(opts.subdirectory !== undefined
                    ? { subdirectory: opts.subdirectory }
                    : {}),
                  ...(opts.plugin !== undefined ? { plugin: opts.plugin } : {}),
                })
              : await sdk.plugins.catalog.install(
                  target.plan.kind === "marketplace"
                    ? {
                        entryId: target.plan.entryId,
                        marketplace: target.plan.marketplace,
                        ...(!target.plan.official
                          ? { confirmedSource: target.plan.resolvedSource }
                          : {}),
                      }
                    : { entryId: target.plan.entryId },
                );

          if (outputJson(opts, { ok: true as const, plugin: installed })) return;
          console.log("Installed:");
          renderPluginSummary(installed);
        },
      ),
    );

  plugin
    .command("outdated")
    .description("Check installed plugins for compatible updates")
    .option("--json", "Output the raw update results as JSON")
    .action(
      action(async (opts: JsonOutputOptions) => {
        const rows = await createCliRoomSdk(getUrl()).plugins.checkUpdates();
        if (outputJson(opts, rows)) return;
        console.log(
          renderBorderlessTable(
            {
              head: [
                "Plugin",
                "Installed",
                "Latest compatible",
                "Blocked newer",
                "Status",
              ],
              colWidths: [22, 20, 22, 42, 54],
              trimTrailingWhitespace: true,
            },
            rows.map((r) => [
              r.id,
              r.installed.display,
              r.candidate?.display ?? "—",
              r.blocked
                ? `${r.blocked.version}: ${r.blocked.reasons.join("; ")}`
                : "—",
              `${UPDATE_LABELS[r.outcome]}${r.devMode ? " [dev build]" : ""}`,
            ]),
          ),
        );
      }),
    );

  plugin
    .command("update [id]")
    .description("Update one plugin, or all plugins with --all")
    .option("--all", "Update every plugin with a compatible update")
    .option(
      "--yes",
      "Skip these prompts. With the desktop app, a person still approves each update in the app",
    )
    .action(
      action(
        async (
          id: string | undefined,
          opts: { all?: boolean; yes?: boolean },
        ) => {
          if ((id === undefined) === !opts.all) {
            console.error("Specify exactly one plugin id or --all.");
            process.exit(1);
          }
          const sdk = createCliRoomSdk(getUrl());
          const checks = await sdk.plugins.checkUpdates(
            id !== undefined ? { pluginId: id } : {},
          );
          const sourceByPlugin = new Map<string, string>();
          if (checks.some((c) => c.outcome === "update-available")) {
            const { plugins } = await sdk.plugins.list();
            for (const p of plugins) sourceByPlugin.set(p.id, p.sourceDisplay);
          }

          for (const check of checks) {
            const detail =
              check.detail ?? check.blocked?.reasons.join("; ") ?? "";
            if (check.outcome !== "update-available") {
              if (check.outcome === "pinned") {
                console.log(
                  `${check.id}: skipped — pinned${detail ? ` (${detail})` : ""}; remove and reinstall with a tracking npm range, git branch, or git semver range to receive updates (remove deletes the plugin's settings, secrets, and schedules). A local path plugin updates with \`room-cli plugin reload\`; move it with \`room-cli plugin install path:<new directory>\`.`,
                );
              } else if (check.outcome === "incompatible") {
                console.log(
                  `${check.id}: skipped — incompatible${detail ? `: ${detail}` : "."}`,
                );
              } else if (check.outcome === "unavailable") {
                console.log(
                  `${check.id}: skipped — unavailable${detail ? `: ${detail}` : "."}`,
                );
              } else {
                console.log(
                  `${check.id}: current (${check.installed.display}).`,
                );
              }
              continue;
            }

            const targetVer = check.candidate?.display ?? "latest compatible";
            const srcLabel = sourceByPlugin.get(check.id) ?? "unknown source";
            console.log(
              `${check.id}: ${check.installed.display} → ${targetVer} from ${srcLabel}. Plugins are full-trust code.`,
            );
            await requireConfirmation(
              "Update and activate?",
              "Refusing to update without confirmation — re-run with --yes.",
              opts.yes === true,
            );

            let applied: PluginApplyUpdateResult;
            try {
              applied = await sdk.plugins.applyUpdate({ pluginId: check.id });
            } catch (err) {
              failExit({ error: stripHttpPrefix(err) });
            }
            if (applied.applied) {
              console.log(
                `${check.id}: updated and activated ${applied.from.display} → ${applied.to?.display ?? targetVer}.`,
              );
            } else {
              console.log(
                `${check.id}: ${applied.outcome}${applied.detail ? ` — ${applied.detail}` : ""}`,
              );
            }
          }
        },
      ),
    );
}

function registerPluginAuthoringSubcommands(
  plugin: Command,
  getUrl: () => string,
): void {
  plugin
    .command("new <name>")
    .description(
      "Scaffold a plugin in ./room-plugin-<name>; accepts @scope/room-plugin-<name>",
    )
    .action(
      action(async (name: string) => {
        const target = resolveNewPluginTarget(name);
        if (!target) {
          console.error(
            `Invalid or reserved plugin name "${name}" — use a non-core name, room-plugin-name, or @scope/room-plugin-name.`,
          );
          process.exit(1);
        }
        const targetDir = resolve(process.cwd(), target.directoryName);
        await scaffoldPlugin({
          targetDir,
          packageName: target.packageName,
          roomVersion: resolveRoomCliVersion(),
        });
        console.log(`Created ${target.directoryName}/ (${target.packageName}).`);
        await checkNpmSdkPublished();
        const depsInstalled = await runScaffoldNpmInstall(targetDir);
        console.log("Next steps:");
        console.log(`  cd ${target.directoryName}`);
        if (!depsInstalled) console.log("  npm install --include=dev");
        console.log("  room-cli plugin install .");
      }),
    );

  plugin
    .command("publish [path]")
    .description(
      "Publish a plugin (default: cwd) for every Cloudroom user: cloudroom.dev hosts it and lists it on the Plugins page. The package must be named room-plugin-<name>, and each publish needs a new version in package.json",
    )
    .action(
      action(async (dirArg: string | undefined) => {
        const rootDir = resolve(process.cwd(), dirArg ?? ".");
        await buildPluginDist(rootDir);
        const reply = await requestPublishedPlugin(getUrl(), {
          action: "publish",
          path: rootDir,
        });
        console.log(
          `Published ${reply.id} ${reply.version}. It shows on the Plugins page within a few minutes.`,
        );
      }),
    );

  plugin
    .command("unpublish <id>")
    .description(
      "Take a plugin you published off the Plugins page and stop new installs. Publishing a new version brings it back",
    )
    .action(
      action(async (id: string) => {
        await requestPublishedPlugin(getUrl(), { action: "hide", id });
        console.log(`Unpublished ${id}.`);
      }),
    );

  plugin
    .command("types [path]")
    .description(
      `Sync a plugin's ${PLUGIN_SDK_PACKAGE_NAME} surface to the running Cloudroom (default: cwd): repin the npm devDependency and the type-only devDependencies of the packages cloudroom shims at runtime (sonner, vaul, the portal radix families, ...) for plugins that depend on the package, or rewrite the vendored types/ declarations for plugins that still carry them`,
    )
    .option(
      "--check",
      "Report whether the SDK surface is current; write nothing",
    )
    .action(
      action(async (dirArg: string | undefined, opts: { check?: boolean }) => {
        const rootDir = resolve(process.cwd(), dirArg ?? ".");
        const manifest = await assertValidPluginDir(rootDir);
        const hasApp = typeof manifestSection(manifest)?.app === "string";
        const layout = await resolvePluginSdkLayout(rootDir);

        if (layout.kind === "package") {
          const target = sdkTargetFor(layout.packageName);
          if (opts.check) {
            console.log(
              `This plugin uses the npm package ${target.packageName}; pin is ${layout.pin ?? "not declared"}, host is ${PLUGIN_SDK_VERSION}.`,
            );
            const diff = await setPluginSdkPin({
              rootDir,
              sdkVersion: PLUGIN_SDK_NPM_VERSION,
              legacySdkVersion: LEGACY_BB_PLUGIN_SDK_NPM_VERSION,
              app: hasApp,
              dryRun: true,
            });
            if (!diff) {
              console.log(
                `The declarations are in node_modules/${target.packageName}/bundled-types/ — read them for exact signatures.`,
              );
              return;
            }
            if (diff.pin !== null || diff.movedFromDependencies) {
              console.error(
                diff.pin === null
                  ? `Move "${target.packageName}" from dependencies to devDependencies — cloudroom provides its runtime (\`room-cli plugin types\` does it for you).`
                  : `Set "${target.packageName}" to ${target.npmVersion} in ${diff.sdkField} and re-run npm install (\`room-cli plugin types\` does it for you).`,
              );
            }
            for (const name of diff.removedFromDevDependencies) {
              console.error(
                `Remove "${name}" from devDependencies — this plugin bundles SDK subpaths, so the SDK must be only in dependencies: npm lets the devDependencies entry win and managed installs skip it (\`room-cli plugin types\` does it for you).`,
              );
            }
            for (const shim of diff.shimmedTypePins) {
              console.error(
                shim.movedFromDependencies
                  ? `Move "${shim.name}" from dependencies to devDependencies at ${shim.to} — cloudroom shims it at runtime and never bundles it (\`room-cli plugin types\` does it for you).`
                  : `Set "${shim.name}" to ${shim.to} in devDependencies — the version this cloudroom shims at runtime (\`room-cli plugin types\` does it for you).`,
              );
            }
            process.exit(1);
          }

          const updated = await setPluginSdkPin({
            rootDir,
            sdkVersion: PLUGIN_SDK_NPM_VERSION,
            legacySdkVersion: LEGACY_BB_PLUGIN_SDK_NPM_VERSION,
            app: hasApp,
          });
          if (!updated) {
            console.log(
              `${target.packageName} is already pinned to ${target.npmVersion} — the version this Cloudroom pins${hasApp ? ", and the runtime-shimmed packages are at this Cloudroom's versions" : ""}.`,
            );
            console.log(
              `The declarations are in node_modules/${target.packageName}/bundled-types/ — read them for exact signatures.`,
            );
            return;
          }
          if (updated.pin) {
            console.log(
              `${target.packageName}: ${updated.pin.from ?? "(not declared)"} → ${updated.pin.to} in ${updated.sdkField}.`,
            );
          }
          if (updated.movedFromDependencies) {
            console.log(
              `Moved ${target.packageName} from dependencies to devDependencies.`,
            );
          }
          for (const name of updated.removedFromDevDependencies) {
            console.log(
              `Removed ${name} from devDependencies; the SDK stays in dependencies.`,
            );
          }
          for (const shim of updated.shimmedTypePins) {
            console.log(
              `${shim.name}: ${shim.from ?? "(not declared)"} → ${shim.to} in devDependencies${shim.movedFromDependencies ? " (moved from dependencies)" : ""}.`,
            );
          }
          if (target.packageName === PLUGIN_SDK_PACKAGE_NAME) {
            await checkNpmSdkPublished();
          }
          console.log(
            "Run `npm install` in the plugin directory to install the pinned declarations.",
          );
          return;
        }

        const files = await syncPluginTypes({
          rootDir,
          app: hasApp,
          check: opts.check === true,
        });
        for (const f of files) console.log(`${f.path} ${f.outcome}`);
        if (opts.check) {
          if (files.some((f) => f.outcome === "stale")) {
            console.error(
              "Declarations are out of date — run `room-cli plugin types` to refresh them.",
            );
            process.exit(1);
          }
          return;
        }
        console.log(
          "These declarations are the full plugin API — read them for exact signatures.",
        );
      }),
    );

  plugin
    .command("migrate [path]")
    .description(
      "Switch a plugin that vendors types/ to the ${PLUGIN_SDK_PACKAGE_NAME} npm package (default: cwd): pin the devDependency, drop the tsconfig path map, delete the vendored declarations, and rewrite legacy SDK imports in the plugin's sources; prints the plan and asks first",
    )
    .option("--yes", "Skip the confirmation prompt")
    .action(
      action(async (dirArg: string | undefined, opts: { yes?: boolean }) => {
        const rootDir = resolve(process.cwd(), dirArg ?? ".");
        await assertValidPluginDir(rootDir);
        const layout = await resolvePluginSdkLayout(rootDir);
        const common = {
          rootDir,
          sdkVersion: PLUGIN_SDK_VERSION,
          npmVersion: PLUGIN_SDK_NPM_VERSION,
          legacyNpmVersion: LEGACY_BB_PLUGIN_SDK_NPM_VERSION,
        };
        const preview = await migratePluginToPackageLayout({
          ...common,
          dryRun: true,
        });
        if (!preview.changed) {
          console.log(
            `Already migrated: this plugin uses the ${PLUGIN_SDK_PACKAGE_NAME} npm package (pin ${layout.pin ?? "not declared"}).`,
          );
          return;
        }
        console.log(
          layout.kind === "vendored"
            ? `${rootDir} vendors its SDK declarations. Migrating to the ${PLUGIN_SDK_PACKAGE_NAME} npm package will:`
            : `${rootDir} is missing part of the ${PLUGIN_SDK_PACKAGE_NAME} npm package layout. Completing the migration will:`,
        );
        renderMigrationSteps(preview);
        await requireConfirmation(
          "Apply these changes?",
          "Refusing to migrate without confirmation — re-run with --yes to apply the plan above.",
          opts.yes === true,
        );
        const recheck = await migratePluginToPackageLayout({
          ...common,
          dryRun: true,
        });
        if (JSON.stringify(preview) !== JSON.stringify(recheck)) {
          console.error(
            "The plugin changed while awaiting confirmation — nothing was written. Re-run `room-cli plugin migrate` to see the current plan.",
          );
          process.exit(1);
        }
        const applied = await migratePluginToPackageLayout(common);
        console.log(`Migrated to the ${PLUGIN_SDK_PACKAGE_NAME} npm package.`);
        if (preview.removedTypesDir && !applied.removedTypesDir) {
          console.warn(
            `Warning: ${join(rootDir, "types")} still exists — a file appeared in it during the migration, so it was left in place along with the tsconfig "types" include.`,
          );
        }
        await checkNpmSdkPublished();
        console.log(
          "Run `npm install` in the plugin directory to install the pinned declarations.",
        );
      }),
    );

  plugin
    .command("build [path]")
    .description(
      "Compile the plugin into dist/: the room.server backend bundle (server.js, server.meta.json), plus, when declared, the room.app frontend bundle (app.js, app.css, app.meta.json) and the self-contained room.host daemon bundle (host.js, host.js.map, host.meta.json) — which carries the plugin's host RPC entry, its provider bridge, or both; each *.meta.json stamps SDK/identity metadata; no server required",
    )
    .action(
      action(async (dirArg: string | undefined) => {
        await buildPluginDist(resolve(process.cwd(), dirArg ?? "."));
      }),
    );

  plugin
    .command("dev [path]")
    .description(
      "Watch a plugin's sources: rebuild its frontend (unminified, for readable stack traces), host, and provider-bridge bundles when declared, then reload it on every change (Ctrl+C to stop)",
    )
    .action(
      action(async (dirArg: string | undefined) => {
        const rootDir = resolve(process.cwd(), dirArg ?? ".");
        const manifest = await assertValidPluginDir(rootDir);
        const section = manifestSection(manifest);
        const hasApp = typeof section?.app === "string";
        const hasHost = typeof section?.host === "string";
        await syncTypesIfVendored(rootDir, hasApp);

        const realDir = await realpath(rootDir).catch(() => rootDir);
        const { plugins } = await createCliRoomSdk(getUrl()).plugins.list();
        const installed = plugins.find(
          (p) => p.rootDir === rootDir || p.rootDir === realDir,
        );
        if (!installed) {
          console.error(
            `This directory is not installed as a plugin — run \`room-cli plugin install ${dirArg ?? "."}\` first, then re-run \`room-cli plugin dev\`.`,
          );
          process.exit(1);
        }

        const devLoop = createPluginDevLoop({
          pluginId: installed.id,
          targets: async () => {
            const latest = manifestSection(await assertValidPluginDir(rootDir));
            return {
              hasApp: typeof latest?.app === "string",
              hasHost: typeof latest?.host === "string",
            };
          },
          buildApp: async () => {
            await buildPluginApp(
              rootDir,
              resolveRoomCliVersion(),
              await loadBuildToolchain(),
              { minify: false },
            );
          },
          buildHost: async () => {
            await buildPluginHost(
              rootDir,
              resolveRoomCliVersion(),
              await loadBuildToolchain(),
            );
          },
          reloadPlugin: async () => {
            const reply = pluginMutationResponseSchema.parse(
              await requestPluginsApi(
                getUrl(),
                `/reload?id=${encodeURIComponent(installed.id)}`,
                "POST",
              ),
            );
            if (!reply.ok) throw new Error(reply.error ?? "reload failed");
          },
          log: (line) => console.log(line),
        });

        const watcher = watch(rootDir, { recursive: true }, (_evt, file) => {
          if (typeof file === "string" && file.length > 0) {
            devLoop.handleChange(file);
          }
        });

        const rebuildTargets = [
          hasApp ? "frontend" : null,
          hasHost ? "host" : null,
        ].filter(Boolean);
        const modeNote =
          rebuildTargets.length > 0
            ? ` (${rebuildTargets.join(" + ")} rebuild + reload on change)`
            : " (reload on change)";
        console.log(
          `Watching ${rootDir} for plugin "${installed.id}"${modeNote} — Ctrl+C to stop.`,
        );

        await new Promise<void>((done) => {
          const shutdown = () => {
            watcher.close();
            devLoop.dispose();
            done();
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        });
      }),
    );
}

function registerPluginRuntimeSubcommands(
  plugin: Command,
  program: Command,
  getUrl: () => string,
): void {
  plugin
    .command("reload [id]")
    .description("Reload one plugin, or all plugins")
    .option("--json", "Output JSON")
    .action(
      action(async (id: string | undefined, opts: JsonOutputOptions) => {
        const qs = id ? `?id=${encodeURIComponent(id)}` : "";
        const reply = pluginMutationResponseSchema.parse(
          await requestPluginsApi(getUrl(), `/reload${qs}`, "POST"),
        );
        const finalRes =
          id !== undefined &&
          reply.ok &&
          !reply.plugins?.some((p) => p.id === id)
            ? { ok: false as const, error: `unknown plugin "${id}"` }
            : reply;
        if (emitMutationJson(opts, finalRes)) return;
        const shown =
          id === undefined
            ? (finalRes.plugins ?? [])
            : (finalRes.plugins ?? []).filter((p) => p.id === id);
        for (const p of shown) renderPluginSummary(p);
        if (!finalRes.ok) failExit(finalRes);
      }),
    );

  for (const [verb, desc] of [
    ["enable", "Enable an installed plugin"],
    ["disable", "Disable an installed plugin (its code is unloaded)"],
  ] as const) {
    plugin
      .command(`${verb} <id>`)
      .description(desc)
      .option("--json", "Output JSON")
      .action(
        action(async (id: string, opts: JsonOutputOptions) => {
          const reply = pluginMutationResponseSchema.parse(
            await requestPluginsApi(
              getUrl(),
              `/${encodeURIComponent(id)}/${verb}`,
              "POST",
            ),
          );
          if (emitMutationJson(opts, reply)) return;
          if (!reply.ok || !reply.plugin) failExit(reply);
          renderPluginSummary(reply.plugin);
        }),
      );
  }

  plugin
    .command("safe-mode [state]")
    .description(
      "Show plugin safe mode, or turn it on or off. `on` stops every plugin that doesn't ship with Cloudroom (official catalog plugins included); `off` restarts the ones that were enabled and exits 1 if any fail to start",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (state: string | undefined, opts: JsonOutputOptions) => {
        if (state !== undefined && state !== "on" && state !== "off") {
          failExit({ error: `expected "on" or "off", got "${state}"` });
        }
        const api = createCliRoomSdk(getUrl()).plugins;
        const toggled =
          state !== undefined
            ? await api.experimental_setSafeMode({ enabled: state === "on" })
            : null;
        const current = toggled ?? (await api.experimental_getSafeMode());
        const issues = toggled?.problems ?? [];
        if (opts.json) {
          outputJson(opts, current);
        } else {
          console.log(
            `Plugin safe mode is ${current.enabled ? "on" : "off"}.`,
          );
          for (const p of issues) console.error(p);
        }
        if (issues.length > 0) process.exitCode = 1;
      }),
    );

  plugin
    .command("config <id> [action] [key] [value]")
    .description(
      "Show a plugin's settings, or change them: config <id> set <key> <value> | config <id> unset <key>",
    )
    .option("--json", "Output JSON")
    .allowUnknownOption()
    .allowExcessArguments()
    .action(
      action(
        async (
          id: string,
          op: string | undefined,
          key: string | undefined,
          value: string | undefined,
          opts: JsonOutputOptions,
          cmd: Command,
        ) => {
          const rawArgs = (program as Command & { rawArgs: string[] }).rawArgs;
          const dashDash = rawArgs.indexOf("--");
          const valueLooksLikeFlag =
            value?.startsWith("-") === true &&
            (dashDash < 0 || dashDash > rawArgs.lastIndexOf(value));
          const badValueFlag =
            valueLooksLikeFlag &&
            (op !== "set" || !NEGATIVE_NUM_RE.test(value));
          const strayFlag =
            [id, op, key, ...cmd.args.slice(4)].find((a) =>
              a?.startsWith("-"),
            ) ?? (badValueFlag ? value : undefined);
          if (strayFlag !== undefined) {
            cmd.error(`error: unknown option '${strayFlag}'`);
          }
          const maxArgs = op === "unset" ? 3 : 4;
          if (cmd.args.length > maxArgs) {
            cmd.error(
              `error: too many arguments for 'config'. Expected ${maxArgs} arguments but got ${cmd.args.length}.`,
            );
          }

          const path = `/${encodeURIComponent(id)}/settings`;
          if (op === undefined) {
            const reply = settingsReplySchema.parse(
              await requestPluginsApi(getUrl(), path, "GET"),
            );
            if (emitMutationJson(opts, reply)) return;
            if (!reply.ok) failExit(reply);
            renderSettings(reply);
            return;
          }
          if (op !== "set" && op !== "unset") {
            console.error(`Unknown action "${op}" — use "set" or "unset".`);
            process.exit(1);
          }
          if (!key || (op === "set" && value === undefined)) {
            console.error(
              op === "set"
                ? "Usage: room-cli plugin config <id> set <key> <value>"
                : "Usage: room-cli plugin config <id> unset <key>",
            );
            process.exit(1);
          }

          let nextValue: string | number | boolean | null = null;
          if (op === "set") {
            const current = settingsReplySchema.parse(
              await requestPluginsApi(getUrl(), path, "GET"),
            );
            if (!current.ok || !current.schema) failExit(current);
            const desc = current.schema[key];
            if (!desc) {
              const known = Object.keys(current.schema).join(", ");
              console.error(
                `Unknown setting "${key}"${known ? ` — known settings: ${known}` : ""}`,
              );
              process.exit(1);
            }
            if (valueLooksLikeFlag && desc.type !== "number") {
              cmd.error(`error: unknown option '${value}'`);
            }
            nextValue = coerceSettingValue(desc, key, value!);
          }

          const saved = settingsReplySchema.parse(
            await requestPluginsApi(getUrl(), path, "PUT", {
              values: { [key]: nextValue },
            }),
          );
          if (emitMutationJson(opts, saved)) return;
          if (!saved.ok) failExit(saved);
          renderSettings(saved);
        },
      ),
    );

  plugin
    .command("token <id>")
    .description(
      'Print the plugin\'s HTTP token (for routes registered with auth: "token")',
    )
    .option("--rotate", "Generate a new token, invalidating the old one")
    .option("--json", "Output JSON")
    .action(
      action(
        async (id: string, opts: JsonOutputOptions & { rotate?: boolean }) => {
          const reply = tokenReplySchema.parse(
            await requestPluginsApi(
              getUrl(),
              `/${encodeURIComponent(id)}/token`,
              "POST",
              opts.rotate ? { rotate: true } : {},
            ),
          );
          if (emitMutationJson(opts, reply)) return;
          if (!reply.ok || !reply.token) failExit(reply);
          console.log(reply.token);
        },
      ),
    );

  plugin
    .command("run <id> [args...]")
    .description(
      "Run a plugin's CLI command (explicit form of `room-cli <command> ...`)",
    )
    .passThroughOptions()
    .allowUnknownOption()
    .helpOption(false)
    .action(
      action(async (id: string, args: string[]) => {
        await exitWhenIdle(await runPluginCliCommand(getUrl(), id, args ?? []));
      }),
    );

  plugin
    .command("logs <id>")
    .description("Print a plugin's log (room.log output)")
    .option("-n, --lines <count>", "Number of lines to show", "100")
    .option("-f, --follow", "Poll for new lines every second (Ctrl+C to stop)")
    .action(
      action(
        async (id: string, opts: { follow?: boolean; lines: string }) => {
          const n = Number.parseInt(opts.lines, 10);
          const initial = Number.isFinite(n) && n > 0 ? n : 100;
          const readTail = async (count: number): Promise<string[]> => {
            const reply = logsReplySchema.parse(
              await requestPluginsApi(
                getUrl(),
                `/${encodeURIComponent(id)}/logs?tail=${count}`,
                "GET",
              ),
            );
            if (!reply.ok || !reply.lines) failExit(reply);
            return reply.lines;
          };
          let shown = await readTail(initial);
          for (const line of shown) console.log(line);
          if (!opts.follow) return;
          while (true) {
            await delay(1000);
            const latest = await readTail(1000);
            const anchor = shown.at(-1);
            const offset =
              anchor === undefined ? -1 : latest.lastIndexOf(anchor);
            for (const line of latest.slice(offset + 1)) console.log(line);
            shown = latest;
          }
        },
      ),
    );

  plugin
    .command("remove <id>")
    .description(
      "Remove an installed plugin and delete its settings, secrets, and schedules (git:/npm: managed files are deleted; local path sources stay on disk). To move a local plugin to another directory, install the new path instead",
    )
    .option("--json", "Output JSON")
    .action(
      action(async (id: string, opts: JsonOutputOptions) => {
        const reply = pluginMutationResponseSchema.parse(
          await requestPluginsApi(
            getUrl(),
            `/${encodeURIComponent(id)}`,
            "DELETE",
          ),
        );
        if (emitMutationJson(opts, reply)) return;
        if (!reply.ok) failExit(reply);
        console.log(`Removed ${id}.`);
      }),
    );
}
