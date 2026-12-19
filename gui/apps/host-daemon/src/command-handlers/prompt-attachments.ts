import { mkdir, rm, rmdir, writeFile } from "node:fs/promises";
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
  private readonly writtenFiles: string[] = [];
  private readonly allocatedPaths = new Set<string>();
  private readonly stagingDir: string;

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
    await mkdir(this.stagingDir, { recursive: true });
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

    const destination = this.reserveUniqueFilename(attachment);
    const bytes = await this.fetchValidatedBytes(
      attachment,
      maxBytes,
      declaredSize,
    );
    await writeFile(destination, bytes, { mode: STAGED_FILE_MODE });
    this.allocatedPaths.add(destination);
    this.writtenFiles.push(destination);
    return destination;
  }

  private reserveUniqueFilename(attachment: RemoteAttachment): string {
    const rawName =
      attachment.type === "localFile" && attachment.name
        ? attachment.name
        : attachment.path;
    const leaf = path.posix
      .basename(rawName.replaceAll("\\", "/"))
      .replace(/[^a-zA-Z0-9._-]+/gu, "-");
    const safeName = leaf || "attachment";

    const direct = path.join(this.stagingDir, safeName);
    if (!this.allocatedPaths.has(direct)) return direct;

    const ext = path.extname(safeName);
    const base = ext ? safeName.slice(0, -ext.length) : safeName;
    for (let suffix = 2; ; suffix += 1) {
      const candidate = path.join(this.stagingDir, `${base}-${suffix}${ext}`);
      if (!this.allocatedPaths.has(candidate)) return candidate;
    }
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
    await Promise.all(
      this.writtenFiles.map((file) =>
        rm(file, { force: true, recursive: false }),
      ),
    );
    await rmdir(this.stagingDir).catch(() => undefined);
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
