// oxlint-disable-next-line no-restricted-imports
import { constants, copyFile, lstat, mkdir, open, rm, stat, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
  win32,
} from "node:path";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  cloudroomCommands,
  environments,
  events,
  projects,
  queuedThreadMessages,
  threadPluginMetadata,
  threads,
  type DbQueryConnection,
} from "@cloudroom/db";
import { resolveContainedPath } from "@cloudroom/process-utils";
import {
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
  PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES,
  THREAD_HARNESS_SWITCH_OPERATION,
  type PromptInput,
} from "@cloudroom/domain";
import type { UploadedPromptAttachment } from "@cloudroom/server-contract";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import { ApiError } from "../../errors.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";
import { heicToJpeg } from "./heic-to-jpeg.js";

type PromptAttachmentInput = Extract<
  PromptInput,
  { type: "localFile" | "localImage" }
>;

interface ValidatePromptAttachmentReferencesArgs {
  dataDir: string;
  input: PromptInput[];
  projectId: string;
}

function sanitizeFilename(name: string): string {
  const base = basename(name).replace(/[^a-zA-Z0-9._-]+/gu, "-");
  return base.length > 0 ? base : "attachment";
}

function buildStoredFilename(originalName: string): string {
  const sanitized = sanitizeFilename(originalName);
  const extension = extname(sanitized);
  const stem =
    extension.length > 0 ? sanitized.slice(0, -extension.length) : sanitized;
  return `${stem}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${extension}`;
}

/** The same file uploaded again gets the same name: a stored name minus its upload suffix. */
export function uploadedAttachmentName(path: string): string {
  return path.replace(/-\d{13}-[0-9a-z]{1,6}(?=(\.[^./\\]*)?$)/u, "");
}

export function projectAttachmentDir(dataDir: string, projectId: string): string {
  if (typeof projectId !== "string" || !/^[\w-]+$/u.test(projectId)) {
    throw new ApiError(400, "invalid_request", "Invalid attachment project ID");
  }
  return join(dataDir, "attachments", projectId);
}

// The owner can relocate attachment storage. Reject links below its root, including the project directory.
async function checkAttachmentPath(dataDir: string, path: string): Promise<string> {
  const root = join(dataDir, "attachments");
  let current = root;
  for (const component of relative(root, path).split(sep)) {
    current = join(current, component);
    try {
      if ((await lstat(current)).isSymbolicLink()) {
        throw new ApiError(404, "invalid_request", "Attachment not found");
      }
    } catch (error) {
      if (error instanceof Error && isFsErrorWithCode(error, "ENOENT")) break;
      if (error instanceof Error && isFsErrorWithCode(error, "ENOTDIR")) {
        throw new ApiError(404, "invalid_request", "Attachment not found");
      }
      throw error;
    }
  }
  return path;
}

export async function resolveAttachmentPath(
  dataDir: string,
  projectId: string,
  relativePath: string,
): Promise<string> {
  const normalizedRelativePath = normalize(relativePath.replaceAll("\\", "/"));
  const resolvedAttachmentDir = resolve(projectAttachmentDir(dataDir, projectId));
  const resolvedCandidatePath = resolve(
    resolvedAttachmentDir,
    normalizedRelativePath,
  );

  if (resolvedCandidatePath === resolvedAttachmentDir) {
    throw new ApiError(
      400,
      "invalid_request",
      "Attachment path must refer to a file inside the project directory",
    );
  }

  const resolvedPath = resolveContainedPath({
    rootPath: resolvedAttachmentDir,
    candidatePath: resolvedCandidatePath,
  });

  if (resolvedPath) {
    return checkAttachmentPath(dataDir, resolvedPath);
  }

  throw new ApiError(
    400,
    "invalid_request",
    "Attachment path escapes project directory",
  );
}

function pathLooksRuntimeReadable(rawPath: string): boolean {
  return (
    isAbsolute(rawPath) ||
    win32.isAbsolute(rawPath) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(rawPath)
  );
}

function shouldValidateProjectAttachmentReference(
  input: PromptInput,
): input is PromptAttachmentInput {
  if (input.type !== "localFile" && input.type !== "localImage") {
    return false;
  }
  return !pathLooksRuntimeReadable(input.path);
}

function missingAttachmentReferenceError(attachmentPath: string): ApiError {
  return new ApiError(
    400,
    "invalid_request",
    `Attachment ${attachmentPath} was not uploaded for this project. Upload files with POST /api/v1/projects/:id/attachments and use the returned path in localFile/localImage prompt input; relative workspace file paths are not valid attachment references.`,
  );
}

async function ensureAttachmentReferenceExists(
  dataDir: string,
  projectId: string,
  attachmentPath: string,
): Promise<void> {
  const resolved = await resolveAttachmentPath(dataDir, projectId, attachmentPath);
  const fileStat = await stat(resolved).catch(() => null);
  if (!fileStat || !fileStat.isFile()) {
    throw missingAttachmentReferenceError(attachmentPath);
  }
}

export async function validatePromptAttachmentReferences(
  args: ValidatePromptAttachmentReferencesArgs,
): Promise<void> {
  for (const input of args.input) {
    if (!shouldValidateProjectAttachmentReference(input)) {
      continue;
    }
    await ensureAttachmentReferenceExists(
      args.dataDir,
      args.projectId,
      input.path,
    );
  }
}

/**
 * A draft kept through a project move still names files uploaded to an earlier project (#3547).
 * Copies each missing one from the newest project this thread moved out of that has it.
 */
export async function adoptMovedThreadAttachments(
  deps: { config: { dataDir: string }; db: DbQueryConnection },
  args: { threadId: string; projectId: string; input: readonly PromptInput[] },
): Promise<void> {
  const missing: string[] = [];
  for (const input of args.input) {
    if (!shouldValidateProjectAttachmentReference(input)) continue;
    const path = await resolveAttachmentPath(
      deps.config.dataDir, args.projectId, input.path,
    );
    const fileStat = await stat(path).catch(() => null);
    if (!fileStat?.isFile()) missing.push(input.path);
  }
  if (missing.length === 0) return;
  // Old Local moves need both environment assignments. A thread created in Cloud loses its first
  // command on transfer to Local. Transferred histories can contain earlier daemon events.
  const earlierProjects = deps.db.all<{ id: string }>(sql`
    WITH moves AS (
      SELECT id, environment_id, sequence, created_at, CASE WHEN json_valid(data) THEN data END AS data
      FROM ${events} WHERE thread_id = ${args.threadId} AND type = 'system/operation'
    ), cloud_start AS (
      SELECT first.created_at FROM ${cloudroomCommands} AS first
      JOIN ${threads} AS thread ON thread.id = first.thread_id
      WHERE thread.id = ${args.threadId} AND thread.execution_target = 'cloud' AND thread.environment_id IS NULL
        AND first.id = ${`first_${args.threadId}`} AND first.command IN ('prompt', 'side_chat')
        AND NOT EXISTS (SELECT 1 FROM ${cloudroomCommands} WHERE thread_id = thread.id AND command = 'teleport')
        AND NOT EXISTS (SELECT 1 FROM ${threadPluginMetadata} WHERE thread_id = thread.id AND plugin_id = 'cloudroom.teleport')
    )
    SELECT source.id FROM moves
    JOIN ${projects} AS source ON source.id = json_extract(moves.data, '$.metadata.fromProject')
    LEFT JOIN ${environments} AS destination ON destination.id = moves.environment_id
    WHERE source.id <> ${args.projectId}
      AND json_extract(moves.data, '$.operation') = ${THREAD_HARNESS_SWITCH_OPERATION}
      AND json_extract(moves.data, '$.status') = 'completed'
      AND json_type(moves.data, '$.metadata.toProject') = 'text'
      AND (
        json_extract(moves.data, '$.operationId') = moves.id
        OR (moves.environment_id IS NULL AND moves.created_at > (SELECT created_at FROM cloud_start))
        OR (
          destination.project_id = json_extract(moves.data, '$.metadata.toProject')
          AND source.id <> destination.project_id
          AND source.id = (
            SELECT env.project_id FROM ${events} AS earlier
            JOIN ${environments} AS env ON env.id = earlier.environment_id
            WHERE earlier.thread_id = ${args.threadId} AND earlier.sequence < moves.sequence
            ORDER BY earlier.sequence DESC LIMIT 1
          )
        )
      )
    GROUP BY source.id ORDER BY max(moves.sequence) DESC
  `);
  for (const path of new Set(missing)) {
    for (const { id: projectId } of earlierProjects) {
      const copied = await copyProjectAttachments(
        deps.config.dataDir,
        projectId,
        args.projectId,
        [path],
      ).then(
        () => true,
        () => false,
      );
      if (copied) break;
    }
  }
}

export async function storeAttachment(
  dataDir: string,
  projectId: string,
  upload: File,
): Promise<UploadedPromptAttachment> {
  const file = await heicToJpeg(upload);
  const isImage = (file.type || "").startsWith("image/");
  const sizeLimit = isImage
    ? PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES
    : PROMPT_FILE_ATTACHMENT_LIMIT_BYTES;
  if (file.size > sizeLimit) {
    throw new ApiError(
      400,
      "invalid_request",
      `Attachment exceeds ${Math.floor(sizeLimit / (1024 * 1024))}MB limit`,
    );
  }

  const storedName = buildStoredFilename(file.name);
  const outputPath = await resolveAttachmentPath(dataDir, projectId, storedName);
  await mkdir(dirname(outputPath), { recursive: true });
  const bytes = Buffer.from(await file.arrayBuffer());
  await writeFile(outputPath, bytes);

  return {
    type: isImage ? "localImage" : "localFile",
    path: storedName,
    name: file.name,
    mimeType: file.type || undefined,
    sizeBytes: file.size,
  };
}

interface StoredAttachmentContent {
  content: Buffer;
  etag: string;
  mimeType?: string;
}

export async function readAttachment(
  dataDir: string,
  projectId: string,
  relativePath: string,
): Promise<StoredAttachmentContent> {
  const resolved = await resolveAttachmentPath(dataDir, projectId, relativePath);

  const file = await open(
    resolved,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!file) {
    throw new ApiError(404, "invalid_request", "Attachment not found");
  }
  try {
    const fileStat = await file.stat();
    if (!fileStat.isFile()) {
      throw new ApiError(404, "invalid_request", "Attachment not found");
    }
    return {
      content: await file.readFile(),
      etag: `"${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`,
      mimeType: lookupMimeType(resolved) || undefined,
    };
  } finally {
    await file.close();
  }
}

export async function copyProjectAttachments(
  dataDir: string,
  sourceProjectId: string,
  targetProjectId: string,
  attachmentPaths: readonly string[],
): Promise<void> {
  if (sourceProjectId === targetProjectId || attachmentPaths.length === 0) {
    return;
  }

  const uniquePaths = [...new Set(attachmentPaths)];
  const attachments = await Promise.all(
    uniquePaths.map(async (attachmentPath) => ({
      content: (await readAttachment(dataDir, sourceProjectId, attachmentPath))
        .content,
      targetPath: await resolveAttachmentPath(dataDir, targetProjectId, attachmentPath),
    })),
  );

  await Promise.all(
    attachments.map(async ({ content, targetPath }) => {
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, content);
    }),
  );
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function collectProjectAttachmentPath(
  rawPath: unknown,
  out: Set<string>,
): void {
  if (
    typeof rawPath === "string" &&
    rawPath.length > 0 &&
    !rawPath.startsWith("\\") &&
    !pathLooksRuntimeReadable(rawPath)
  ) {
    out.add(rawPath);
  }
}

function collectPromptInputAttachmentPaths(
  parts: unknown,
  out: Set<string>,
): void {
  if (!Array.isArray(parts)) return;
  for (const part of parts) {
    if (
      part &&
      typeof part === "object" &&
      (part.type === "localImage" || part.type === "localFile")
    ) {
      collectProjectAttachmentPath((part as { path?: unknown }).path, out);
    }
  }
}

function collectCloudCommandAttachmentPaths(
  list: unknown,
  out: Set<string>,
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (item && typeof item === "object") {
      collectProjectAttachmentPath(
        (item as { localPath?: unknown }).localPath,
        out,
      );
    }
  }
}

function collectThreadProjectAttachmentPaths(
  db: DbQueryConnection,
  threadId: string,
): string[] {
  const paths = new Set<string>();

  const eventRows = db
    .select({ type: events.type, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        or(
          eq(events.type, "client/turn/requested"),
          eq(events.type, "system/operation"),
          and(
            inArray(events.type, ["item/started", "item/completed"]),
            eq(events.itemKind, "userMessage"),
          ),
        ),
      ),
    )
    .all();

  for (const row of eventRows) {
    const data = safeParseJson(row.data) as Record<string, unknown> | null;
    if (!data || typeof data !== "object") continue;
    if (row.type === "client/turn/requested") {
      collectPromptInputAttachmentPaths(data.input, paths);
      if (Array.isArray(data.inputGroups)) {
        for (const group of data.inputGroups) {
          collectPromptInputAttachmentPaths(group, paths);
        }
      }
    } else if (row.type === "system/operation") {
      const metadata = data.metadata as Record<string, unknown> | undefined;
      collectPromptInputAttachmentPaths(metadata?.seed, paths);
    } else {
      const item = data.item as Record<string, unknown> | undefined;
      collectPromptInputAttachmentPaths(item?.content, paths);
    }
  }

  for (const row of db
    .select({ content: queuedThreadMessages.content })
    .from(queuedThreadMessages)
    .where(eq(queuedThreadMessages.threadId, threadId))
    .all()) {
    collectPromptInputAttachmentPaths(safeParseJson(row.content), paths);
  }

  for (const row of db
    .select({ input: cloudroomCommands.input })
    .from(cloudroomCommands)
    .where(eq(cloudroomCommands.threadId, threadId))
    .all()) {
    const input = safeParseJson(row.input) as Record<string, unknown> | null;
    if (!input || typeof input !== "object") continue;
    collectPromptInputAttachmentPaths(input.content, paths);
    collectCloudCommandAttachmentPaths(input.attachments, paths);
    const replacement = input.replacement as Record<string, unknown> | undefined;
    collectPromptInputAttachmentPaths(replacement?.content, paths);
    collectCloudCommandAttachmentPaths(replacement?.attachments, paths);
  }

  return [...paths];
}

/**
 * Copies every project-scoped attachment referenced by a thread into its new project folder.
 * Missing source files are skipped so a stale attachment never blocks a thread move.
 */
export async function copyThreadAttachmentsToProject(
  deps: {
    config: { dataDir: string };
    db: DbQueryConnection;
    logger?: { warn: (obj: Record<string, unknown>, msg: string) => void };
  },
  args: {
    threadId: string;
    sourceProjectId: string;
    targetProjectId: string;
  },
): Promise<void> {
  if (args.sourceProjectId === args.targetProjectId) {
    return;
  }

  const paths = collectThreadProjectAttachmentPaths(deps.db, args.threadId);
  if (paths.length === 0) {
    return;
  }

  await Promise.all(
    paths.map(async (attachmentPath) => {
      let sourcePath: string;
      let targetPath: string;
      try {
        [sourcePath, targetPath] = await Promise.all([
          resolveAttachmentPath(deps.config.dataDir, args.sourceProjectId, attachmentPath),
          resolveAttachmentPath(deps.config.dataDir, args.targetProjectId, attachmentPath),
        ]);
      } catch {
        return;
      }
      try {
        const sourceStat = await stat(sourcePath).catch(() => null);
        if (!sourceStat?.isFile()) {
          return;
        }
        const targetStat = await stat(targetPath).catch(() => null);
        if (targetStat?.isFile()) {
          return;
        }
        await mkdir(dirname(targetPath), { recursive: true });
        await copyFile(sourcePath, targetPath);
      } catch (error) {
        deps.logger?.warn(
          { error, threadId: args.threadId, attachmentPath },
          "Could not copy thread attachment to new project",
        );
      }
    }),
  );
}

export async function deleteProjectAttachments(
  dataDir: string,
  projectId: string,
): Promise<void> {
  await rm(projectAttachmentDir(dataDir, projectId), {
    force: true,
    recursive: true,
  });
}
