import path from "node:path";
import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;

const HTML_EXTS = new Set([".html", ".htm"]);
const MARKDOWN_EXTS = new Set([".md", ".markdown"]);

const sourceSchema = z.enum(["workspace", "thread-storage"]);

const documentTargetSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("workspace"),
    environmentId: z.string(),
    path: z.string(),
  }),
  z.strictObject({
    kind: z.literal("thread-storage"),
    threadId: z.string(),
    path: z.string(),
  }),
]);

const previewBaseFields = {
  file: z.string(),
  source: sourceSchema,
  content: z.string(),
};

function previewKindFor(file: string): "html" | "markdown" {
  const ext = file.endsWith("/") ? "" : path.posix.extname(file).toLowerCase();
  if (HTML_EXTS.has(ext)) return "html";
  if (MARKDOWN_EXTS.has(ext)) return "markdown";
  throw new Error(
    `"file" must end with .html, .htm, .md, or .markdown, got ${JSON.stringify(file)}`,
  );
}

export function requireRelativePreviewFile(value: unknown): string {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) throw new Error(`"file" must be a non-empty string`);
  if (raw.includes("\0")) {
    throw new Error(`"file" must not contain null bytes: ${raw}`);
  }
  if (raw.startsWith("/") || raw.startsWith("\\") || /^[a-zA-Z]:/.test(raw)) {
    throw new Error(`"file" must be source-relative, not absolute: ${raw}`);
  }

  const posixInput = raw.replaceAll("\\", "/");
  if (posixInput.split("/").includes("..")) {
    throw new Error(`"file" must not contain traversal segments: ${raw}`);
  }

  const normalized = path.posix.normalize(posixInput);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    throw new Error(`"file" must not escape its source: ${raw}`);
  }

  previewKindFor(normalized);
  return normalized;
}

export function resolveContainedPreviewPath(
  rootPath: string,
  relativeFile: string,
): string {
  const pathApi =
    path.win32.isAbsolute(rootPath) && !path.posix.isAbsolute(rootPath)
      ? path.win32
      : path.posix;
  const root = pathApi.resolve(rootPath);
  const resolved = pathApi.resolve(root, relativeFile);
  const rel = pathApi.relative(root, resolved);
  if (
    rel.length === 0 ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${pathApi.sep}`) ||
    pathApi.isAbsolute(rel)
  ) {
    throw new Error(`"file" must not escape its source: ${relativeFile}`);
  }
  return resolved;
}

export const inlineVisRpcContract = defineRpcContract({
  preparePreview: {
    input: z.strictObject({
      threadId: z.string().trim().min(1),
      file: z.string().transform(requireRelativePreviewFile),
      source: z.string().trim().pipe(sourceSchema).default("workspace"),
    }),
    output: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("html"), ...previewBaseFields }),
      z.strictObject({
        kind: z.literal("markdown"),
        ...previewBaseFields,
        document: z.strictObject({
          rootPath: z.string(),
          threadId: z.string(),
          target: documentTargetSchema,
        }),
      }),
    ]),
  },
});

async function resolveSourceLocation(
  room: RoomPluginApi,
  threadId: string,
  source: "workspace" | "thread-storage",
  file: string,
) {
  if (source === "thread-storage") {
    const { storageRootPath, hostId } = await room.sdk.threads.storageLocation({
      threadId,
    });
    return {
      rootPath: storageRootPath,
      hostId,
      target: { kind: "thread-storage" as const, threadId, path: file },
    };
  }

  const thread = await room.sdk.threads.get({
    threadId,
    include: "environment",
  });
  if (!("environment" in thread)) {
    throw new Error(
      "Thread environment was not returned — inline-vis needs a live environment.",
    );
  }
  const env = thread.environment;
  if (!env || typeof env.path !== "string" || !env.path) {
    throw new Error(
      "This thread has no workspace path — inline-vis needs a live environment.",
    );
  }
  if (typeof env.hostId !== "string" || !env.hostId) {
    throw new Error(
      "This thread's environment has no hostId — cannot read workspace files.",
    );
  }
  return {
    rootPath: env.path,
    hostId: env.hostId,
    target: { kind: "workspace" as const, environmentId: env.id, path: file },
  };
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    error.status === 404
  );
}

export default async function plugin(room: RoomPluginApi) {
  room.rpc.register(inlineVisRpcContract, {
    async preparePreview({ threadId, file, source }) {
      const { rootPath, hostId, target } = await resolveSourceLocation(
        room,
        threadId,
        source,
        file,
      );
      const absolutePath = resolveContainedPreviewPath(rootPath, file);

      let result;
      try {
        result = await room.sdk.files.read({
          path: absolutePath,
          rootPath,
          hostId,
        });
      } catch (error) {
        if (isNotFoundError(error)) {
          throw new Error(`Preview file not found: ${file}`);
        }
        throw error;
      }

      if (result.contentEncoding !== "utf8") {
        throw new Error(
          `Preview file is not valid UTF-8 text (encoding=${result.contentEncoding}).`,
        );
      }
      if (result.sizeBytes > MAX_PREVIEW_BYTES) {
        throw new Error(
          `Preview file is too large (${result.sizeBytes} bytes; max ${MAX_PREVIEW_BYTES}).`,
        );
      }

      const kind = previewKindFor(file);
      return kind === "markdown"
        ? {
            kind,
            file,
            source,
            content: result.content,
            document: { rootPath, threadId, target },
          }
        : { kind, file, source, content: result.content };
    },
  });
}
