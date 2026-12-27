import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

const MAX_FILE_SIZE = 8 * 1024 * 1024;
const MAX_TREE_ITEMS = 10_000;
const LEASE_MS = 60 * 60 * 1000;
const LEASE_RENEW_WINDOW_MS = 5 * 60 * 1000;

const fileSourceSchema = z
  .object({
    kind: z.enum(["workspace", "host", "thread-storage"]),
    threadId: z.string().nullable(),
    environmentId: z.string().nullable(),
    projectId: z.string().nullable(),
    experimental_hostId: z.string().optional(),
  })
  .strict();

const fileRefSchema = z.object({ path: z.string().min(1), source: fileSourceSchema }).strict();

export type EditorFileSource = z.infer<typeof fileSourceSchema>;

export const rpcContract = defineRpcContract({
  assets: {
    input: z.null(),
    output: z.object({ baseUrl: z.string(), expiresAtMs: z.number() }),
  },
  read: {
    input: fileRefSchema,
    output: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("text"),
        content: z.string(),
        sha256: z.string(),
        hostId: z.string().optional(),
        absolutePath: z.string(),
        relativePath: z.string(),
      }),
      z.object({ kind: z.literal("unsupported"), reason: z.string() }),
    ]),
  },
  tree: {
    input: z.object({ source: fileSourceSchema }).strict(),
    output: z.object({
      root: z.string(),
      entries: z.array(z.object({ path: z.string(), kind: z.enum(["file", "directory"]) })),
      truncated: z.boolean(),
    }),
  },
  write: {
    input: fileRefSchema.extend({
      content: z.string(),
      expectedSha256: z.string().nullable(),
    }),
    output: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("written"), sha256: z.string() }),
      z.object({ outcome: z.literal("conflict"), currentSha256: z.string().nullable() }),
    ]),
  },
});

const pathLibFor = (p: string): path.PlatformPath =>
  /^(?:[A-Za-z]:[\\/]|\\\\)/.test(p) ? path.win32 : path.posix;

function needsRebuild(pluginDir: string, bundleDir: string): boolean {
  const entryDir = path.join(pluginDir, "monaco-bundle");
  if (!existsSync(entryDir)) return false;
  const builtTime = statSync(path.join(bundleDir, "editor.js")).mtimeMs;
  const tracked = [
    path.join(pluginDir, "package.json"),
    path.join(pluginDir, "scripts", "stage-assets.mjs"),
    ...readdirSync(entryDir).map((f) => path.join(entryDir, f)),
  ];
  return tracked.some((file) => existsSync(file) && statSync(file).mtimeMs > builtTime);
}

async function locateMonacoAssets(logInfo: (msg: string) => void): Promise<string> {
  const baseDir = path.dirname(fileURLToPath(import.meta.url));
  const dirs = [path.join(baseDir, "monaco"), path.join(baseDir, "dist", "monaco")];
  const findBuilt = () => dirs.find((dir) => existsSync(path.join(dir, "editor.js")));

  const existing = findBuilt();
  if (existing && !needsRebuild(baseDir, existing)) return existing;

  logInfo(existing ? "Rebuilding stale Monaco bundle" : "Building Monaco bundle for dev checkout");
  await import(new URL("./scripts/stage-assets.mjs", import.meta.url).href);

  const built = findBuilt();
  if (!built) {
    throw new Error("Monaco assets missing after build; run `pnpm --filter room-plugin-monaco-editor build:monaco`");
  }
  return built;
}

export default async function registerFileEditor(api: RoomPluginApi) {
  let cachedLease: { baseUrl: string; expiresAtMs: number } | null = null;

  async function resolveFileTarget(
    source: EditorFileSource,
    relOrAbsPath: string,
  ): Promise<{ path: string; rootPath: string; hostId?: string }> {
    if (source.kind === "thread-storage") {
      if (!source.threadId) throw new Error("Missing thread ID for thread-storage file");
      const { hostId, storageRootPath } = await api.sdk.threads.storageLocation({ threadId: source.threadId });
      return {
        path: pathLibFor(storageRootPath).join(storageRootPath, relOrAbsPath),
        rootPath: storageRootPath,
        hostId,
      };
    }

    if (source.environmentId === null) {
      if (source.kind !== "workspace" || !source.projectId) {
        throw new Error("Missing environment or project for file source");
      }
      const proj = await api.sdk.projects.get({ projectId: source.projectId });
      const checkout = source.experimental_hostId
        ? proj.sources.find((s) => s.hostId === source.experimental_hostId)
        : (proj.sources.find((s) => s.isDefault) ?? proj.sources[0]);
      if (!checkout) throw new Error("No matching checkout found for project");
      return {
        path: pathLibFor(checkout.path).join(checkout.path, relOrAbsPath),
        rootPath: checkout.path,
        hostId: checkout.hostId,
      };
    }

    const env = await api.sdk.environments.get({ environmentId: source.environmentId });
    const hostField = env.hostId ? { hostId: env.hostId } : {};
    if (source.kind === "host") {
      const lib = path.win32.isAbsolute(relOrAbsPath) ? path.win32 : path.posix;
      return { path: relOrAbsPath, rootPath: lib.dirname(relOrAbsPath), ...hostField };
    }
    if (!env.path) throw new Error("Environment does not have a workspace directory");
    return {
      path: pathLibFor(env.path).join(env.path, relOrAbsPath),
      rootPath: env.path,
      ...hostField,
    };
  }

  async function isCloud(source: EditorFileSource): Promise<boolean> {
    if (!source.threadId) return false;
    const thread = await api.sdk.threads.get({ threadId: source.threadId });
    return thread.executionTarget === "cloud";
  }

  api.rpc.register(rpcContract, {
    async assets() {
      if (!cachedLease || cachedLease.expiresAtMs - Date.now() < LEASE_RENEW_WINDOW_MS) {
        const rootPath = await locateMonacoAssets((msg) => api.log.info(msg));
        cachedLease = await api.sdk.files.createPreview({ rootPath, ttlMs: LEASE_MS });
      }
      return cachedLease;
    },

    async read({ path: filePath, source }) {
      if (await isCloud(source)) {
        return { kind: "unsupported" as const, reason: "Cloud thread files open in read-only preview" };
      }
      const target = await resolveFileTarget(source, filePath);
      const data = await api.sdk.files.read(target);
      if (data.contentEncoding !== "utf8") {
        return { kind: "unsupported" as const, reason: "Binary files cannot be edited" };
      }
      if (data.sizeBytes > MAX_FILE_SIZE) {
        const mb = Math.round(data.sizeBytes / (1024 * 1024));
        return { kind: "unsupported" as const, reason: `File exceeds the 8 MB edit limit (${mb} MB)` };
      }
      const lib = pathLibFor(target.rootPath);
      return {
        kind: "text" as const,
        content: data.content,
        sha256: data.sha256,
        hostId: target.hostId,
        absolutePath: target.path,
        relativePath: lib.relative(target.rootPath, target.path) || lib.basename(target.path),
      };
    },

    async tree({ source }) {
      const target = await resolveFileTarget(source, ".");
      const listed = await api.sdk.files.listPaths({
        path: target.rootPath,
        includeFiles: true,
        includeDirectories: true,
        includeHidden: true,
        limit: MAX_TREE_ITEMS,
        ...(target.hostId ? { hostId: target.hostId } : {}),
      });
      return {
        root: target.rootPath,
        entries: listed.paths.map(({ path: p, kind }) => ({ path: p, kind })),
        truncated: listed.truncated,
      };
    },

    async write({ path: filePath, source, content, expectedSha256 }) {
      if (await isCloud(source)) {
        throw new Error("Editing Cloud thread files is not supported yet");
      }
      const target = await resolveFileTarget(source, filePath);
      const res = await api.sdk.files.write({
        ...target,
        content,
        contentEncoding: "utf8",
        // Null comes from "Overwrite". Here it means any version, but files.write reads it as "must not exist yet".
        expectedSha256: expectedSha256 ?? undefined,
      });
      return res.outcome === "written"
        ? { outcome: "written" as const, sha256: res.sha256 }
        : { outcome: "conflict" as const, currentSha256: res.currentSha256 };
    },
  });
}
