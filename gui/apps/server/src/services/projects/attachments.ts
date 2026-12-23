// oxlint-disable-next-line no-restricted-imports
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, win32 } from "node:path";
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
import {
  THREAD_HARNESS_SWITCH_OPERATION,
  type PromptInput,
} from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import {
  copyProjectAttachments,
  resolveAttachmentPath,
} from "./attachment-storage.js";

export {
  copyProjectAttachments,
  deleteProjectAttachments,
  projectAttachmentDir,
  readAttachment,
  resolveAttachmentPath,
  storeAttachment,
  uploadedAttachmentName,
} from "./attachment-storage.js";

const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

type LocalAttachmentPart = Extract<
  PromptInput,
  { type: "localFile" | "localImage" }
>;

function isRuntimeReadablePath(candidate: string): boolean {
  return (
    isAbsolute(candidate) ||
    win32.isAbsolute(candidate) ||
    URI_SCHEME_PATTERN.test(candidate)
  );
}

function isProjectScopedAttachment(
  part: PromptInput,
): part is LocalAttachmentPart {
  return (
    (part.type === "localFile" || part.type === "localImage") &&
    !isRuntimeReadablePath(part.path)
  );
}

async function isExistingFile(filePath: string): Promise<boolean> {
  const info = await stat(filePath).catch(() => null);
  return Boolean(info?.isFile());
}

export async function validatePromptAttachmentReferences(args: {
  dataDir: string;
  input: PromptInput[];
  projectId: string;
}): Promise<void> {
  for (const part of args.input) {
    if (!isProjectScopedAttachment(part)) {
      continue;
    }
    const resolved = await resolveAttachmentPath(
      args.dataDir,
      args.projectId,
      part.path,
    );
    if (!(await isExistingFile(resolved))) {
      throw new ApiError(
        400,
        "invalid_request",
        `Attachment ${part.path} was not uploaded for this project. Upload files with POST /api/v1/projects/:id/attachments and use the returned path in localFile/localImage prompt input; relative workspace file paths are not valid attachment references.`,
      );
    }
  }
}

function queryEarlierProjectsForMovedThread(
  db: DbQueryConnection,
  threadId: string,
  currentProjectId: string,
): Array<{ id: string }> {
  // Old Local moves need both environment assignments. A thread created in Cloud loses its first
  // command on transfer to Local. Transferred histories can contain earlier daemon events.
  return db.all<{ id: string }>(sql`
    WITH moves AS (
      SELECT id, environment_id, sequence, created_at, CASE WHEN json_valid(data) THEN data END AS data
      FROM ${events} WHERE thread_id = ${threadId} AND type = 'system/operation'
    ), cloud_start AS (
      SELECT first.created_at FROM ${cloudroomCommands} AS first
      JOIN ${threads} AS thread ON thread.id = first.thread_id
      WHERE thread.id = ${threadId} AND thread.execution_target = 'cloud' AND thread.environment_id IS NULL
        AND first.id = ${`first_${threadId}`} AND first.command IN ('prompt', 'side_chat')
        AND NOT EXISTS (SELECT 1 FROM ${cloudroomCommands} WHERE thread_id = thread.id AND command = 'teleport')
        AND NOT EXISTS (SELECT 1 FROM ${threadPluginMetadata} WHERE thread_id = thread.id AND plugin_id = 'cloudroom.teleport')
    )
    SELECT source.id FROM moves
    JOIN ${projects} AS source ON source.id = json_extract(moves.data, '$.metadata.fromProject')
    LEFT JOIN ${environments} AS destination ON destination.id = moves.environment_id
    WHERE source.id <> ${currentProjectId}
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
            WHERE earlier.thread_id = ${threadId} AND earlier.sequence < moves.sequence
            ORDER BY earlier.sequence DESC LIMIT 1
          )
        )
      )
    GROUP BY source.id ORDER BY max(moves.sequence) DESC
  `);
}

/**
 * A draft kept through a project move still names files uploaded to an earlier project (#3547).
 * Copies each missing one from the newest project this thread moved out of that has it.
 */
export async function adoptMovedThreadAttachments(
  deps: { config: { dataDir: string }; db: DbQueryConnection },
  args: { threadId: string; projectId: string; input: readonly PromptInput[] },
): Promise<void> {
  const missingPaths = new Set<string>();
  for (const part of args.input) {
    if (!isProjectScopedAttachment(part)) {
      continue;
    }
    const targetFile = await resolveAttachmentPath(
      deps.config.dataDir,
      args.projectId,
      part.path,
    );
    if (!(await isExistingFile(targetFile))) {
      missingPaths.add(part.path);
    }
  }
  if (missingPaths.size === 0) {
    return;
  }

  const candidateProjects = queryEarlierProjectsForMovedThread(
    deps.db,
    args.threadId,
    args.projectId,
  );
  for (const relPath of missingPaths) {
    for (const source of candidateProjects) {
      const copied = await copyProjectAttachments(
        deps.config.dataDir,
        source.id,
        args.projectId,
        [relPath],
      ).then(
        () => true,
        () => false,
      );
      if (copied) {
        break;
      }
    }
  }
}

function tryParseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function tryParseJsonArray(raw: string): unknown[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function recordRelativeAttachment(
  candidate: unknown,
  found: Set<string>,
): void {
  if (
    typeof candidate === "string" &&
    candidate.length > 0 &&
    !candidate.startsWith("\\") &&
    !isRuntimeReadablePath(candidate)
  ) {
    found.add(candidate);
  }
}

function scanPromptParts(parts: unknown, found: Set<string>): void {
  if (!Array.isArray(parts)) {
    return;
  }
  for (const entry of parts) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const typed = entry as { type?: unknown; path?: unknown };
    if (typed.type === "localImage" || typed.type === "localFile") {
      recordRelativeAttachment(typed.path, found);
    }
  }
}

function scanCloudAttachments(entries: unknown, found: Set<string>): void {
  if (!Array.isArray(entries)) {
    return;
  }
  for (const entry of entries) {
    if (entry && typeof entry === "object") {
      recordRelativeAttachment(
        (entry as { localPath?: unknown }).localPath,
        found,
      );
    }
  }
}

function gatherThreadAttachmentPaths(
  db: DbQueryConnection,
  threadId: string,
): string[] {
  const found = new Set<string>();

  const matchingEvents = db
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

  for (const row of matchingEvents) {
    const payload = tryParseJsonObject(row.data);
    if (!payload) {
      continue;
    }
    if (row.type === "client/turn/requested") {
      scanPromptParts(payload.input, found);
      if (Array.isArray(payload.inputGroups)) {
        for (const group of payload.inputGroups) {
          scanPromptParts(group, found);
        }
      }
    } else if (row.type === "system/operation") {
      const metadata = payload.metadata as Record<string, unknown> | undefined;
      scanPromptParts(metadata?.seed, found);
    } else {
      const item = payload.item as Record<string, unknown> | undefined;
      scanPromptParts(item?.content, found);
    }
  }

  const queuedRows = db
    .select({ content: queuedThreadMessages.content })
    .from(queuedThreadMessages)
    .where(eq(queuedThreadMessages.threadId, threadId))
    .all();
  for (const row of queuedRows) {
    scanPromptParts(tryParseJsonArray(row.content), found);
  }

  const commandRows = db
    .select({ input: cloudroomCommands.input })
    .from(cloudroomCommands)
    .where(eq(cloudroomCommands.threadId, threadId))
    .all();
  for (const row of commandRows) {
    const payload = tryParseJsonObject(row.input);
    if (!payload) {
      continue;
    }
    scanPromptParts(payload.content, found);
    scanCloudAttachments(payload.attachments, found);
    const replacement = payload.replacement as
      | Record<string, unknown>
      | undefined;
    scanPromptParts(replacement?.content, found);
    scanCloudAttachments(replacement?.attachments, found);
  }

  return [...found];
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

  const relPaths = gatherThreadAttachmentPaths(deps.db, args.threadId);
  if (relPaths.length === 0) {
    return;
  }

  await Promise.all(
    relPaths.map(async (relPath) => {
      let srcFile: string;
      let dstFile: string;
      try {
        [srcFile, dstFile] = await Promise.all([
          resolveAttachmentPath(
            deps.config.dataDir,
            args.sourceProjectId,
            relPath,
          ),
          resolveAttachmentPath(
            deps.config.dataDir,
            args.targetProjectId,
            relPath,
          ),
        ]);
      } catch {
        return;
      }

      try {
        if (
          !(await isExistingFile(srcFile)) ||
          (await isExistingFile(dstFile))
        ) {
          return;
        }
        await mkdir(dirname(dstFile), { recursive: true });
        await copyFile(srcFile, dstFile);
      } catch (error) {
        deps.logger?.warn(
          { error, threadId: args.threadId, attachmentPath: relPath },
          "Could not copy thread attachment to new project",
        );
      }
    }),
  );
}
