import { storedFileNote } from "@cloudroom/domain";
import { registerLocalAttachmentPreview } from "@/lib/attachment-local-previews";
import { cloudApi, CloudError, type CloudAttachmentRef } from "./cloud-api";

type Json = Record<string, unknown>;

const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_STAGED = 50;
const STAGED_TTL_MS = 60 * 60_000;
const CHUNK_RETRIES = 2;

export interface StagedAttachment {
  path: string;
  name: string;
  kind: "image" | "file";
  mimeType: string;
  sizeBytes: number;
  blob: Blob;
  stagedAt: number;
  uploads: Map<string, { requestId: string; receipt?: CloudAttachmentRef }>;
}

export interface ParsedPromptInput {
  text: string;
  staged: StagedAttachment[];
}

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });

function safeName(raw: string): string {
  const base = raw.split(/[\\/]/).pop()?.trim() || "attachment";
  return base.replace(/[^\w.-]+/g, "_").slice(0, 120) || "attachment";
}

function isImage(mimeType: string, name: string): boolean {
  if (mimeType.startsWith("image/")) return true;
  return /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif)$/i.test(name);
}

/** Stages uploaded photos and files in memory and streams them to Core in 2 MiB chunks when sending a prompt. */
export class CloudAttachments {
  private readonly staged = new Map<string, StagedAttachment>();

  private prune(): void {
    const cutoff = Date.now() - STAGED_TTL_MS;
    for (const [path, item] of this.staged) {
      if (item.stagedAt < cutoff) this.staged.delete(path);
    }
    while (this.staged.size >= MAX_STAGED) {
      const oldest = this.staged.keys().next().value;
      if (!oldest) break;
      this.staged.delete(oldest);
    }
  }

  async stage(request: Request): Promise<Response> {
    const form = await request.formData().catch(() => null);
    const entry = form?.get("file");
    if (!(entry instanceof Blob)) {
      return json({ message: "No file uploaded." }, 400);
    }
    const rawName = entry instanceof File && entry.name ? entry.name : "attachment";
    const name = rawName.split(/[\\/]/).pop()?.trim().slice(0, 200) || "attachment";
    const mimeType = entry.type || "application/octet-stream";
    const kind: "image" | "file" = isImage(mimeType, name) ? "image" : "file";
    const maxBytes = kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES;
    if (entry.size <= 0) {
      return json({ message: "Attachment file is empty." }, 400);
    }
    if (entry.size > maxBytes) {
      return json(
        {
          message:
            kind === "image"
              ? "Images must be 10 MB or smaller."
              : "Files must be 100 MB or smaller.",
        },
        413,
      );
    }
    this.prune();
    const path = `cloud-att-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}-${safeName(name)}`;
    const record: StagedAttachment = {
      path,
      name,
      kind,
      mimeType,
      sizeBytes: entry.size,
      blob: entry,
      stagedAt: Date.now(),
      uploads: new Map(),
    };
    this.staged.set(path, record);
    return json(
      {
        type: kind === "image" ? "localImage" : "localFile",
        path,
        name,
        mimeType,
        sizeBytes: entry.size,
      },
      201,
    );
  }

  content(path: string | null): Response {
    const item = path ? this.staged.get(path) : undefined;
    if (!item) return json({ message: "Attachment not found." }, 404);
    return new Response(item.blob, {
      status: 200,
      headers: {
        "content-type": item.mimeType || "application/octet-stream",
        "cache-control": "private, max-age=300",
      },
    });
  }

  parseInput(body: Json): ParsedPromptInput | Response {
    const rawParts = Array.isArray(body.input) ? body.input : [];
    const texts: string[] = [];
    const staged: StagedAttachment[] = [];
    for (const raw of rawParts) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const part = raw as Json;
      if (part.type === "text") {
        if (typeof part.text === "string") texts.push(part.text);
        continue;
      }
      if (part.type === "localImage" || part.type === "localFile") {
        const path = typeof part.path === "string" ? part.path : "";
        // It is in cloud storage: the agent only needs to know how to get it.
        const stored = storedFileNote({ type: "localFile", path, ...(typeof part.name === "string" ? { name: part.name } : {}) });
        if (stored !== null) {
          texts.push(stored);
          continue;
        }
        const item = this.staged.get(path);
        if (!item) {
          return json(
            {
              message:
                "An attached file expired from this session. Please attach it again.",
            },
            400,
          );
        }
        staged.push(item);
        continue;
      }
      return json(
        { message: "This attachment type is not supported while your computer is off." },
        422,
      );
    }
    const text = texts.join("\n").trim();
    if (!text && staged.length === 0) {
      return json({ message: "Enter a message or attach a file." }, 400);
    }
    return { text, staged };
  }

  private async sendChunkWithRetry(
    threadId: string,
    params: Parameters<typeof cloudApi.attachChunk>[1],
    bytes: Uint8Array,
  ): Promise<Record<string, unknown>> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= CHUNK_RETRIES; attempt++) {
      try {
        return await cloudApi.attachChunk(threadId, params, bytes);
      } catch (error) {
        lastError = error;
        const retryable =
          !(error instanceof CloudError) ||
          error.status === 429 ||
          error.status >= 500;
        if (!retryable || attempt === CHUNK_RETRIES) throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, 400 * (attempt + 1)),
        );
      }
    }
    throw lastError;
  }

  async uploadToThread(
    threadId: string,
    staged: readonly StagedAttachment[],
  ): Promise<CloudAttachmentRef[]> {
    const refs: CloudAttachmentRef[] = [];
    for (const item of staged) {
      let state = item.uploads.get(threadId);
      if (state?.receipt) {
        refs.push(state.receipt);
        continue;
      }
      if (!state) {
        state = {
          requestId: `att_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
        };
        item.uploads.set(threadId, state);
      }
      const { requestId } = state;
      const bytes = new Uint8Array(await item.blob.arrayBuffer());
      let finalReply: Record<string, unknown> | null = null;
      if (bytes.byteLength <= CHUNK_BYTES) {
        finalReply = await this.sendChunkWithRetry(
          threadId,
          { requestId, name: item.name, kind: item.kind },
          bytes,
        );
      } else {
        for (let offset = 0; offset < bytes.byteLength; offset += CHUNK_BYTES) {
          const part = bytes.subarray(
            offset,
            Math.min(offset + CHUNK_BYTES, bytes.byteLength),
          );
          const reply = await this.sendChunkWithRetry(
            threadId,
            {
              requestId,
              name: item.name,
              kind: item.kind,
              offset,
              total: bytes.byteLength,
            },
            part,
          );
          if (reply.receipt !== undefined) finalReply = reply;
        }
      }
      const receipt =
        finalReply?.receipt && typeof finalReply.receipt === "object"
          ? (finalReply.receipt as Record<string, unknown>)
          : null;
      const input =
        receipt?.input && typeof receipt.input === "object"
          ? (receipt.input as Record<string, unknown>)
          : null;
      const id =
        typeof input?.id === "string" && input.id
          ? input.id
          : typeof receipt?.request_id === "string" && receipt.request_id
            ? receipt.request_id
            : requestId;
      const path = typeof input?.path === "string" ? input.path : "";
      if (!path) {
        throw new Error(`Cloudroom did not return a saved path for ${item.name}.`);
      }
      const ref: CloudAttachmentRef = { id, name: item.name, kind: item.kind, path };
      state.receipt = ref;
      // Alias the sandbox path to the staged blob so chat previews render immediately after send.
      this.staged.set(path, { ...item, path, stagedAt: Date.now() });
      registerLocalAttachmentPreview(path, item.blob);
      refs.push(ref);
    }
    return refs;
  }
}
