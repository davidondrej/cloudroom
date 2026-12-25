import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import {
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES,
  PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES,
  type ClientTurnRequestId,
  type PromptInput,
} from "@cloudroom/domain";
import { resolveContainedPath } from "@cloudroom/process-utils";
import {
  CommandDispatchError,
  type CommandDispatchOptions,
} from "../command-dispatch-support.js";
import { isFsErrorWithCode } from "../fs-errors.js";

type RemoteAttachment = Extract<
  PromptInput,
  { type: "localFile" | "localImage" }
>;

const STAGED_FILE_MODE = 0o600;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const ESCAPE_ERROR_TEXT =
  "Attachment staging path escapes the thread storage root";

export interface StagePromptAttachmentsArgs {
  readonly fetchProjectAttachment: CommandDispatchOptions["fetchProjectAttachment"];
  readonly input: PromptInput[];
  readonly projectId: string;
  readonly requestId: ClientTurnRequestId;
  readonly threadStorageRootPath: string;
  readonly threadId: string;
}

export interface StagePromptAttachmentGroupsArgs extends Omit<
  StagePromptAttachmentsArgs,
  "input"
> {
  readonly inputGroups: PromptInput[][];
}

export function requireContainedPath(
  rootPath: string,
  candidatePath: string,
  message: string,
): string {
  const safe = resolveContainedPath({ candidatePath, rootPath });
  if (!safe) throw new CommandDispatchError("invalid_path", message);
  return safe;
}

/**
 * Creates (if missing) and checks each folder from `canonicalRoot` down, never
 * following a link. Returns the expected path itself, never where a link swapped
 * in later points, so a swap can't move staging into a sibling thread's folder.
 */
async function walkRealDirectories(
  canonicalRoot: string,
  relativeSegments: readonly string[],
  message: string,
): Promise<string> {
  let current = canonicalRoot;
  for (const segment of relativeSegments) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      await mkdir(current);
    } catch (error) {
      if (!isFsErrorWithCode(error, "EEXIST")) {
        throw error;
      }
    }
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if (
        isFsErrorWithCode(error, "ENOENT") ||
        isFsErrorWithCode(error, "ENOTDIR")
      ) {
        throw new CommandDispatchError("invalid_path", message);
      }
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new CommandDispatchError("invalid_path", message);
    }
  }
  return requireContainedPath(canonicalRoot, current, message);
}

/**
 * Creates (if missing) and verifies every directory component below `rootPath`
 * without following symlinks. Ancestors above `rootPath` (such as `/var` ->
 * `/private/var` on macOS or a relocated data directory) may still be symlinks.
 */
export async function ensureContainedRealDirectory(
  rootPath: string,
  candidatePath: string,
  message: string,
): Promise<{ canonicalRoot: string; canonicalDir: string }> {
  const confined = requireContainedPath(rootPath, candidatePath, message);
  const resolvedRoot = path.resolve(rootPath);
  const relativeSegments = path
    .relative(resolvedRoot, confined)
    .split(path.sep);
  await mkdir(resolvedRoot, { recursive: true });
  const canonicalRoot = await realpath(resolvedRoot);
  const canonicalDir = await walkRealDirectories(
    canonicalRoot,
    relativeSegments,
    message,
  );
  return { canonicalRoot, canonicalDir };
}

// A sandboxed agent can write its own thread folder, so it can swap `Attachments`
// for a link at any moment (docs/scopes/security.md). Each staged file is opened
// where no link can lead (on Linux through the kernel's path for an open handle
// of the checked folder, on macOS with O_NOFOLLOW_ANY, which Node has no name
// for), and written only through that handle.
// macOS rejects O_NOFOLLOW together with O_NOFOLLOW_ANY (EINVAL), and
// O_NOFOLLOW_ANY already covers the last part.
const NO_FOLLOW =
  process.platform === "darwin" ? 0x20000000 : (constants.O_NOFOLLOW ?? 0);
const NEW_FILE_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW;
const EXISTING_FILE_FLAGS =
  constants.O_WRONLY | (constants.O_NONBLOCK ?? 0) | NO_FOLLOW;
const MAX_NAME_ATTEMPTS = 10_000;

function isLinkOrGoneError(error: unknown): boolean {
  return ["ELOOP", "ENOENT", "ENOTDIR"].some((code) =>
    isFsErrorWithCode(error, code),
  );
}

/**
 * Opens `target` for writing: a new file, or an earlier staged copy (a regular
 * file with one name, so never a hard link to a file elsewhere). Returns null
 * when the name holds anything else, so the caller tries the next name.
 */
async function openStagedFile(target: string): Promise<FileHandle | null> {
  try {
    return await open(target, NEW_FILE_FLAGS, STAGED_FILE_MODE);
  } catch (error) {
    if (!isFsErrorWithCode(error, "EEXIST")) {
      if (isLinkOrGoneError(error)) {
        throw new CommandDispatchError("invalid_path", ESCAPE_ERROR_TEXT);
      }
      throw error;
    }
  }
  let handle: FileHandle;
  try {
    handle = await open(target, EXISTING_FILE_FLAGS);
  } catch {
    return null;
  }
  const info = await handle.stat().catch(() => null);
  if (info?.isFile() && info.nlink === 1) return handle;
  await handle.close();
  return null;
}

/** Runs `run` with a path for `dir` that a link swapped in later can't redirect. */
async function inPinnedDirectory<T>(
  dir: string,
  run: (base: string) => Promise<T>,
): Promise<T> {
  if (process.platform !== "linux") return run(dir);
  let handle;
  try {
    handle = await open(
      dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (isLinkOrGoneError(error)) {
      throw new CommandDispatchError("invalid_path", ESCAPE_ERROR_TEXT);
    }
    throw error;
  }
  try {
    const handlePath = `/proc/self/fd/${handle.fd}`;
    if (
      !(await handle.stat()).isDirectory() ||
      (await readlink(handlePath)) !== dir
    ) {
      throw new CommandDispatchError("invalid_path", ESCAPE_ERROR_TEXT);
    }
    return await run(handlePath);
  } finally {
    await handle.close();
  }
}

function isRemoteAttachment(entry: PromptInput): entry is RemoteAttachment {
  if (entry.type !== "localFile" && entry.type !== "localImage") return false;
  const target = entry.path;
  return !(
    path.isAbsolute(target) ||
    path.win32.isAbsolute(target) ||
    SCHEME_PREFIX_RE.test(target)
  );
}

class PromptAttachmentStager {
  private readonly writtenFiles: { dev: number; ino: number; name: string }[] =
    [];
  private readonly allocatedNames = new Set<string>();
  private readonly stagingDir: string;
  private canonicalStagingDir: string | null = null;

  constructor(private readonly args: StagePromptAttachmentGroupsArgs) {
    const threadDir = requireContainedPath(
      args.threadStorageRootPath,
      path.join(args.threadStorageRootPath, args.threadId),
      ESCAPE_ERROR_TEXT,
    );
    this.stagingDir = requireContainedPath(
      args.threadStorageRootPath,
      path.join(threadDir, "Attachments"),
      ESCAPE_ERROR_TEXT,
    );
  }

  async stageAll(): Promise<{
    cleanup: () => Promise<void>;
    inputGroups: PromptInput[][];
  }> {
    const verified = await ensureContainedRealDirectory(
      this.args.threadStorageRootPath,
      this.stagingDir,
      ESCAPE_ERROR_TEXT,
    );
    this.canonicalStagingDir = verified.canonicalDir;
    try {
      const stagedGroups: PromptInput[][] = [];
      for (const group of this.args.inputGroups) {
        stagedGroups.push(await this.stageGroup(group));
      }
      return {
        cleanup: () => this.cleanup(),
        inputGroups: stagedGroups,
      };
    } catch (caught) {
      await this.cleanup();
      throw caught;
    }
  }

  private async stageGroup(
    group: readonly PromptInput[],
  ): Promise<PromptInput[]> {
    const result: PromptInput[] = [];
    for (const item of group) {
      if (!isRemoteAttachment(item)) {
        result.push(item);
        continue;
      }
      const stagedPath = await this.stageOne(item);
      result.push({ ...item, path: stagedPath });
    }
    return result;
  }

  private async stageOne(attachment: RemoteAttachment): Promise<string> {
    const maxBytes =
      attachment.type === "localImage"
        ? PROMPT_IMAGE_ATTACHMENT_LIMIT_BYTES
        : PROMPT_FILE_ATTACHMENT_LIMIT_BYTES;
    const declaredSize =
      attachment.type === "localFile" ? attachment.sizeBytes : undefined;

    if (declaredSize !== undefined && declaredSize > maxBytes) {
      throw new CommandDispatchError(
        "attachment_unavailable",
        `Attachment ${attachment.path} exceeds ${maxBytes} byte limit`,
      );
    }

    const bytes = await this.fetchValidatedBytes(
      attachment,
      maxBytes,
      declaredSize,
    );
    return this.writeNewFile(attachment, bytes);
  }

  private async writeNewFile(
    attachment: RemoteAttachment,
    bytes: Uint8Array,
  ): Promise<string> {
    const dir = this.canonicalStagingDir;
    if (dir === null) {
      throw new CommandDispatchError("invalid_path", ESCAPE_ERROR_TEXT);
    }
    return inPinnedDirectory(dir, async (base) => {
      for (let attempt = 0; attempt < MAX_NAME_ATTEMPTS; attempt += 1) {
        const name = this.reserveUniqueFilename(attachment);
        const handle = await openStagedFile(path.join(base, name));
        if (!handle) continue;
        try {
          const info = await handle.stat();
          this.writtenFiles.push({ dev: info.dev, ino: info.ino, name });
          await handle.truncate(0);
          await handle.chmod(STAGED_FILE_MODE);
          await handle.writeFile(bytes);
        } finally {
          await handle.close();
        }
        return path.join(this.stagingDir, name);
      }
      throw new CommandDispatchError(
        "invalid_path",
        "Too many attachments with this name in the thread's Attachments folder",
      );
    });
  }

  private reserveUniqueFilename(attachment: RemoteAttachment): string {
    const rawName =
      attachment.type === "localFile" && attachment.name
        ? attachment.name
        : attachment.path;
    const leaf = path.posix
      .basename(rawName.replaceAll("\\", "/"))
      .replace(/[^a-zA-Z0-9._-]+/gu, "-");
    const safeName =
      !leaf || leaf === "." || leaf === ".." ? "attachment" : leaf;

    const ext = path.extname(safeName);
    const base = ext ? safeName.slice(0, -ext.length) : safeName;
    let name = safeName;
    for (let suffix = 2; this.allocatedNames.has(name); suffix += 1) {
      name = `${base}-${suffix}${ext}`;
    }
    this.allocatedNames.add(name);
    return name;
  }

  private async fetchValidatedBytes(
    attachment: RemoteAttachment,
    maxBytes: number,
    expectedSizeBytes: number | undefined,
  ): Promise<Uint8Array> {
    let bytes: Uint8Array;
    try {
      const fetched = await this.args.fetchProjectAttachment({
        expectedSizeBytes,
        maxBytes,
        path: attachment.path,
        projectId: this.args.projectId,
        threadId: this.args.threadId,
      });
      bytes = fetched.bytes;
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught);
      throw new CommandDispatchError(
        "attachment_unavailable",
        `Failed to fetch attachment ${attachment.path}: ${reason}`,
      );
    }

    if (
      expectedSizeBytes !== undefined &&
      bytes.byteLength !== expectedSizeBytes
    ) {
      throw new CommandDispatchError(
        "attachment_unavailable",
        `Attachment ${attachment.path} size mismatch: expected ${expectedSizeBytes} bytes, received ${bytes.byteLength}`,
      );
    }
    if (bytes.byteLength > maxBytes) {
      throw new CommandDispatchError(
        "attachment_unavailable",
        `Attachment ${attachment.path} exceeds ${maxBytes} byte limit`,
      );
    }
    return bytes;
  }

  private async cleanup(): Promise<void> {
    const dir = this.canonicalStagingDir;
    if (dir === null) return;
    // Removes only the files this call made, matched by inode. Not on macOS:
    // Node has no unlinkat there, so a swapped link could redirect the unlink.
    // The files stay in the thread's own Attachments folder.
    if (process.platform !== "darwin") {
      await inPinnedDirectory(dir, async (base) => {
        for (const file of this.writtenFiles) {
          const target = path.join(base, file.name);
          const info = await lstat(target).catch(() => null);
          if (
            info?.isFile() &&
            info.dev === file.dev &&
            info.ino === file.ino
          ) {
            await unlink(target).catch(() => undefined);
          }
        }
      }).catch(() => undefined);
    }
    // rmdir never follows a link at its last part, and the thread folder above it is not the agent's to swap.
    await rmdir(dir).catch(() => undefined);
  }
}

export async function stagePromptAttachmentGroups(
  args: StagePromptAttachmentGroupsArgs,
): Promise<{
  cleanup: () => Promise<void>;
  inputGroups: PromptInput[][];
}> {
  if (!args.inputGroups.some((group) => group.some(isRemoteAttachment))) {
    return {
      cleanup: async () => undefined,
      inputGroups: args.inputGroups,
    };
  }
  return new PromptAttachmentStager(args).stageAll();
}

export async function stagePromptAttachments(
  args: StagePromptAttachmentsArgs,
): Promise<{
  cleanup: () => Promise<void>;
  input: PromptInput[];
}> {
  const result = await stagePromptAttachmentGroups({
    fetchProjectAttachment: args.fetchProjectAttachment,
    inputGroups: [args.input],
    projectId: args.projectId,
    requestId: args.requestId,
    threadId: args.threadId,
    threadStorageRootPath: args.threadStorageRootPath,
  });
  return {
    cleanup: result.cleanup,
    input: result.inputGroups[0] ?? args.input,
  };
}
