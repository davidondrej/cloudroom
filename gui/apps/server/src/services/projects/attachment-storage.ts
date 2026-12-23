// oxlint-disable-next-line no-restricted-imports
import { constants, lstat, mkdir, open, rm, writeFile } from "node:fs/promises";
import {
  basename,
  dirname,
  extname,
  join,
  normalize,
  relative,
  resolve,
  sep,
} from "node:path";
import { lookupMimeType } from "@cloudroom/config/mime-types";
import {
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
  PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES,
} from "@cloudroom/domain";
import { resolveContainedPath } from "@cloudroom/process-utils";
import type { UploadedPromptAttachment } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import { isFsErrorWithCode } from "../lib/fs-errors.js";
import { heicToJpeg } from "./heic-to-jpeg.js";

const PROJECT_ID_RE = /^[\w-]+$/u;
const UPLOAD_SUFFIX_RE = /-\d{13}-[0-9a-z]{1,6}(?=(\.[^./\\]*)?$)/u;
const UNSAFE_FILENAME_RE = /[^a-zA-Z0-9._-]+/gu;
const MIB_BYTES = 1024 * 1024;
const ATTACHMENTS_SUBDIR = "attachments";

export interface StoredAttachmentContent {
  content: Buffer;
  etag: string;
  mimeType?: string;
}

/** The same file uploaded again gets the same name: a stored name minus its upload suffix. */
export function uploadedAttachmentName(storedPath: string): string {
  return storedPath.replace(UPLOAD_SUFFIX_RE, "");
}

export function projectAttachmentDir(rootDir: string, projId: string): string {
  if (!PROJECT_ID_RE.test(projId)) {
    throw new ApiError(400, "invalid_request", "Invalid attachment project ID");
  }
  return join(rootDir, ATTACHMENTS_SUBDIR, projId);
}

class ProjectAttachmentStore {
  constructor(private readonly rootDir: string) {}

  private missing(): ApiError {
    return new ApiError(404, "invalid_request", "Attachment not found");
  }

  // The owner can relocate attachment storage. Reject links below its root, including the project directory.
  private async ensureNoSymlinks(targetPath: string): Promise<string> {
    const attachmentsBase = join(this.rootDir, ATTACHMENTS_SUBDIR);
    let cursor = attachmentsBase;
    for (const seg of relative(attachmentsBase, targetPath).split(sep)) {
      cursor = join(cursor, seg);
      try {
        const info = await lstat(cursor);
        if (info.isSymbolicLink()) {
          throw this.missing();
        }
      } catch (err) {
        if (err instanceof ApiError) {
          throw err;
        }
        if (err instanceof Error && isFsErrorWithCode(err, "ENOENT")) {
          return targetPath;
        }
        if (err instanceof Error && isFsErrorWithCode(err, "ENOTDIR")) {
          throw this.missing();
        }
        throw err;
      }
    }
    return targetPath;
  }

  async resolveInside(projId: string, relPath: string): Promise<string> {
    const base = resolve(projectAttachmentDir(this.rootDir, projId));
    const candidate = resolve(base, normalize(relPath.replaceAll("\\", "/")));
    if (candidate === base) {
      throw new ApiError(
        400,
        "invalid_request",
        "Attachment path must refer to a file inside the project directory",
      );
    }
    const contained = resolveContainedPath({
      candidatePath: candidate,
      rootPath: base,
    });
    if (!contained) {
      throw new ApiError(
        400,
        "invalid_request",
        "Attachment path escapes project directory",
      );
    }
    return this.ensureNoSymlinks(contained);
  }

  private generateSafeFileName(originalName: string): string {
    const cleaned = basename(originalName).replace(UNSAFE_FILENAME_RE, "-");
    const baseName = cleaned || "attachment";
    const ext = extname(baseName);
    const stem = ext ? baseName.slice(0, -ext.length) : baseName;
    const nonce = Math.random().toString(36).slice(2, 8);
    return `${stem}-${Date.now()}-${nonce}${ext}`;
  }

  async writeUpload(
    projId: string,
    rawUpload: File,
  ): Promise<UploadedPromptAttachment> {
    const file = await heicToJpeg(rawUpload);
    const mime = file.type || "";
    const isImage = mime.startsWith("image/");
    const maxBytes = isImage
      ? PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES
      : PROMPT_FILE_ATTACHMENT_LIMIT_BYTES;

    if (file.size > maxBytes) {
      const limitMb = Math.floor(maxBytes / MIB_BYTES);
      throw new ApiError(
        400,
        "invalid_request",
        `Attachment exceeds ${limitMb}MB limit`,
      );
    }

    const storedName = this.generateSafeFileName(file.name);
    const fullPath = await this.resolveInside(projId, storedName);
    await mkdir(dirname(fullPath), { recursive: true });
    await writeFile(fullPath, new Uint8Array(await file.arrayBuffer()));

    return {
      mimeType: mime || undefined,
      name: file.name,
      path: storedName,
      sizeBytes: file.size,
      type: isImage ? "localImage" : "localFile",
    };
  }

  async readFile(
    projId: string,
    relPath: string,
  ): Promise<StoredAttachmentContent> {
    const resolvedPath = await this.resolveInside(projId, relPath);
    const flags =
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
    const handle = await open(resolvedPath, flags).catch(() => null);
    if (!handle) {
      throw this.missing();
    }

    try {
      const stats = await handle.stat();
      if (!stats.isFile()) {
        throw this.missing();
      }
      const content = await handle.readFile();
      const etag = `"${stats.size.toString(16)}-${Math.floor(stats.mtimeMs).toString(16)}"`;
      const mimeType = lookupMimeType(resolvedPath) || undefined;
      return { content, etag, mimeType };
    } finally {
      await handle.close();
    }
  }

  async copyBetweenProjects(
    srcProjId: string,
    dstProjId: string,
    relPaths: readonly string[],
  ): Promise<void> {
    if (srcProjId === dstProjId || relPaths.length === 0) {
      return;
    }
    const items: Array<{ data: Buffer; dest: string }> = [];
    for (const rel of new Set(relPaths)) {
      const [file, dest] = await Promise.all([
        this.readFile(srcProjId, rel),
        this.resolveInside(dstProjId, rel),
      ]);
      items.push({ data: file.content, dest });
    }
    for (const { data, dest } of items) {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, data);
    }
  }
}

export const resolveAttachmentPath = (
  rootDir: string,
  projId: string,
  relPath: string,
): Promise<string> =>
  new ProjectAttachmentStore(rootDir).resolveInside(projId, relPath);

export const storeAttachment = (
  rootDir: string,
  projId: string,
  upload: File,
): Promise<UploadedPromptAttachment> =>
  new ProjectAttachmentStore(rootDir).writeUpload(projId, upload);

export const readAttachment = (
  rootDir: string,
  projId: string,
  relPath: string,
): Promise<StoredAttachmentContent> =>
  new ProjectAttachmentStore(rootDir).readFile(projId, relPath);

export const copyProjectAttachments = (
  rootDir: string,
  srcProjId: string,
  dstProjId: string,
  relPaths: readonly string[],
): Promise<void> =>
  new ProjectAttachmentStore(rootDir).copyBetweenProjects(
    srcProjId,
    dstProjId,
    relPaths,
  );

export async function deleteProjectAttachments(
  rootDir: string,
  projId: string,
): Promise<void> {
  await rm(projectAttachmentDir(rootDir, projId), {
    force: true,
    recursive: true,
  });
}
