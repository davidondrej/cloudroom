import { readFile } from "node:fs/promises";
import { basename, isAbsolute, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBuiltinPlanCommandTextInput,
  permissionModeInputSchema,
  serviceTierSchema,
  type PermissionMode,
  type PromptInput,
  type ServiceTier,
} from "@cloudroom/domain";
import {
  DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS,
  DEFAULT_THREAD_WAIT_TIMEOUT_MS,
} from "@cloudroom/sdk";
import type { RoomSdk } from "@cloudroom/sdk/node";
import { joinValues } from "../helpers.js";

export const THREAD_WAIT_EXIT_CODE_TIMEOUT = 2;
export const THREAD_WAIT_EXIT_CODE_INVALID_REQUEST = 3;
export const THREAD_WAIT_EXIT_CODE_UNREACHABLE = 4;
export const DEFAULT_THREAD_WAIT_TIMEOUT_SECONDS =
  DEFAULT_THREAD_WAIT_TIMEOUT_MS / 1000;

export const PERMISSION_MODE_HELP =
  "Permission mode: accept-edits, auto, or full";
export const PLAN_HELP =
  "Send the message as the provider's /plan action so the agent proposes a plan for approval before executing";

const ALLOWED_SERVICE_TIERS: ServiceTier[] = ["fast", "ultrafast", "default"];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export function requirePromptContent(args: {
  files?: readonly string[];
  images?: readonly string[];
  message: string;
}): void {
  const hasText = args.message.trim().length > 0;
  const hasAttachments =
    (args.files?.length ?? 0) > 0 || (args.images?.length ?? 0) > 0;
  if (!hasText && !hasAttachments) {
    throw new Error("The prompt is empty; check the command that builds it.");
  }
}

export function buildPromptInputs(args: {
  files?: readonly string[];
  images?: readonly string[];
  message: string;
  plan?: boolean;
}): PromptInput[] {
  const head: PromptInput = args.plan
    ? createBuiltinPlanCommandTextInput(args.message)
    : { type: "text", text: args.message, mentions: [] };
  const fileParts: PromptInput[] = (args.files ?? []).map((path) => ({
    type: "localFile",
    path,
  }));
  const imageParts: PromptInput[] = (args.images ?? []).map((path) => ({
    type: "localImage",
    path,
  }));
  return [head, ...fileParts, ...imageParts];
}

function toLocalFilePath(raw: string): string | null {
  if (isAbsolute(raw) || win32.isAbsolute(raw)) return raw;
  if (!raw.toLowerCase().startsWith("file:")) return null;
  try {
    return fileURLToPath(raw);
  } catch {
    throw new Error(`Invalid client attachment URL '${raw}'.`);
  }
}

function extractFilename(filePath: string): string {
  const name = win32.isAbsolute(filePath)
    ? win32.basename(filePath)
    : basename(filePath);
  if (!name) {
    throw new Error(`Attachment path '${filePath}' has no filename.`);
  }
  return name;
}

function looksLikePng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.length) return false;
  return PNG_MAGIC.every((byte, idx) => bytes[idx] === byte);
}

async function detectMimeType(
  filePath: string,
  bytes: Uint8Array,
): Promise<string> {
  const { lookupMimeType } = await import("@cloudroom/config/mime-types");
  const byExt = lookupMimeType(filePath);
  if (typeof byExt === "string") return byExt;
  return looksLikePng(bytes) ? "image/png" : "application/octet-stream";
}

export async function uploadClientAttachmentInputs(args: {
  input: PromptInput[];
  resolveProjectId: () => Promise<string>;
  sdk: RoomSdk;
}): Promise<PromptInput[]> {
  const localPaths = args.input.map((item) =>
    item.type === "localImage" || item.type === "localFile"
      ? toLocalFilePath(item.path)
      : null,
  );
  if (!localPaths.some((p) => p !== null)) {
    return args.input;
  }

  const projectId = await args.resolveProjectId();
  const uploads = new Map<string, Promise<string>>();

  const uploadOnce = (filePath: string): Promise<string> => {
    let task = uploads.get(filePath);
    if (!task) {
      task = (async () => {
        const bytes = await readFile(filePath);
        const filename = extractFilename(filePath);
        const mimeType = await detectMimeType(filePath, bytes);
        const res = await args.sdk.projects.attachments.upload({
          clientFile: bytes,
          filename,
          mimeType,
          projectId,
        });
        return res.path;
      })();
      uploads.set(filePath, task);
    }
    return task;
  };

  return Promise.all(
    args.input.map(async (item, idx) => {
      const localPath = localPaths[idx];
      if (
        localPath &&
        (item.type === "localImage" || item.type === "localFile")
      ) {
        return { ...item, path: await uploadOnce(localPath) };
      }
      return item;
    }),
  );
}

export function parseThreadWaitTimeoutSeconds(raw?: string): number {
  if (raw === undefined) return DEFAULT_THREAD_WAIT_TIMEOUT_SECONDS;
  const num = Number(raw);
  if (!raw.trim() || !Number.isFinite(num) || num < 0) {
    throw new Error("Timeout must be a non-negative number of seconds.");
  }
  return num;
}

export function parseThreadWaitPollIntervalMs(raw?: string): number {
  if (raw === undefined) return DEFAULT_THREAD_WAIT_POLL_INTERVAL_MS;
  const num = Number(raw);
  if (!raw.trim() || !Number.isInteger(num) || num < 1) {
    throw new Error(
      "Poll interval must be a positive integer number of milliseconds.",
    );
  }
  return num;
}

export function parseServiceTier(raw?: string): ServiceTier | undefined {
  if (raw === undefined) return undefined;
  const res = serviceTierSchema.safeParse(raw);
  if (res.success) return res.data;
  throw new Error(
    `Invalid service tier '${raw}'. Expected ${joinValues(ALLOWED_SERVICE_TIERS)}.`,
  );
}

export function parsePermissionMode(raw?: string): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const res = permissionModeInputSchema.safeParse(raw);
  if (res.success) return res.data;
  throw new Error(
    `Invalid permission mode '${raw}'. Expected accept-edits, auto, or full.`,
  );
}

// Cloud status has no permission mode or service tier, so only Local threads carry them.
export type ExecutionSummary = {
  model: string;
  reasoningLevel: string;
  permissionMode?: PermissionMode;
  serviceTier?: ServiceTier;
} | null;

// What a Local thread's next turn runs with, after parent and machine permission limits (#3764).
export async function fetchLocalExecution(
  sdk: RoomSdk,
  threadId: string,
  signal: AbortSignal,
): Promise<ExecutionSummary> {
  const opts = await sdk.threads.defaultExecutionOptions({ threadId, signal });
  return opts
    ? {
        model: opts.model,
        reasoningLevel: opts.reasoningLevel,
        permissionMode: opts.permissionMode,
        serviceTier: opts.serviceTier,
      }
    : null;
}

export interface CloudIssue {
  error: string | null;
  reconnecting: boolean;
  reconnectReason?: string;
  waiting?: string;
  undelivered?: number;
}

// Normalize Cloud delivery errors, waiting notes, and reconnect state for CLI display (#1273).
export function cloudIssue(
  status: {
    error?: string | null;
    reconnecting?: boolean;
    reconnectReason?: string;
    waiting?: string | null;
    undelivered?: number;
  } | null,
): CloudIssue | null {
  if (!status || (!status.error && !status.reconnecting && !status.waiting && !status.undelivered)) {
    return null;
  }
  return {
    error: status.error ?? null,
    reconnecting: status.reconnecting === true,
    ...(status.waiting ? { waiting: status.waiting } : {}),
    ...(status.reconnecting && status.reconnectReason ? { reconnectReason: status.reconnectReason } : {}),
    ...(status.undelivered ? { undelivered: status.undelivered } : {}),
  };
}

export function cloudIssueText(issue: CloudIssue | null): string | null {
  if (!issue) return null;
  const note =
    issue.error ||
    issue.waiting ||
    issue.reconnectReason ||
    (issue.reconnecting ? "Cloudroom can't reach this thread's cloud right now and retries by itself" : null);
  // The thread shows idle and its queue empty while its sandbox wakes to take these, so say so even mid-restore (#4202).
  const saved = issue.undelivered
    ? `${issue.undelivered === 1 ? "1 message is" : `${issue.undelivered} messages are`} saved and on the way to the agent; don't resend`
    : null;
  return note && saved ? `${note.replace(/[.\s]+$/, "")}. ${saved}` : note || saved;
}
