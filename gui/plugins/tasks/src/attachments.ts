import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { attachmentUrl, errText, MAX_ATTACHMENT_BYTES } from "./contract.js";
import type { StoredAttachment, TasksDb } from "./store.js";

const RASTER_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);
const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
};
const MIME_RE = /^(application|audio|font|image|message|model|multipart|text|video)\/[!#$&^_.+\-A-Za-z0-9]+$/;
const BIDI_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

export type AttachmentOwner = { taskId: string; commentId?: never } | { taskId?: never; commentId: string };

class HttpBadRequest extends Error {
  constructor(
    readonly status: 400 | 413,
    message: string,
  ) {
    super(message);
  }
}

export class AttachmentInUseError extends Error {
  constructor(readonly attachment: StoredAttachment) {
    super(`Attachment "${attachment.fileName}" is referenced in the task description. Remove it from the description first.`);
  }
}

function dbRootDir(api: RoomPluginApi): string {
  const rows = api.storage.database().prepare<[], { name: string; file: string }>("PRAGMA database_list").all();
  const main = rows.find((r) => r.name === "main");
  if (!main?.file) throw new Error("Tasks attachment storage requires a file-backed database");
  return dirname(main.file);
}

function insideRoot(root: string, rel: string): string {
  const absRoot = resolve(root);
  const absPath = resolve(absRoot, rel);
  if (absPath !== absRoot && !absPath.startsWith(`${absRoot}${sep}`)) {
    throw new Error("Attachment path escapes plugin data directory");
  }
  return absPath;
}

function cleanFileName(raw: string): string {
  const leaf = raw.normalize("NFC").replaceAll("\\", "/").split("/").at(-1)?.trim() ?? "";
  let safe = leaf
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, "_")
    .replace(BIDI_RE, "_")
    .replace(/^\.+/, "")
    .trim();
  while (Buffer.byteLength(safe, "utf8") > 180) safe = safe.slice(0, -1);
  return !safe || safe === "." || safe === ".." ? "attachment" : safe;
}

function cleanMime(raw: string): string {
  const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (!MIME_RE.test(base)) throw new HttpBadRequest(400, "Invalid MIME type");
  return base;
}

function sniffImage(bytes: Uint8Array): string | null {
  const eq = (off: number, sig: number[]) => sig.every((b, i) => bytes[off + i] === b);
  if (eq(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (eq(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (eq(0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || eq(0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (eq(0, [0x52, 0x49, 0x46, 0x46]) && eq(8, [0x57, 0x45, 0x42, 0x50])) return "image/webp";
  if (eq(4, [0x66, 0x74, 0x79, 0x70]) && (eq(8, [0x61, 0x76, 0x69, 0x66]) || eq(8, [0x61, 0x76, 0x69, 0x73]))) return "image/avif";
  return null;
}

function guessMime(bytes: Uint8Array, fileName: string): string {
  const magic = sniffImage(bytes.subarray(0, 12));
  if (magic) return magic;
  const ext = fileName.toLowerCase().match(/\.[^.]+$/)?.[0];
  return (ext && EXT_TO_MIME[ext]) || "application/octet-stream";
}

function contentDisposition(inline: boolean, fileName: string): string {
  const visible = fileName.replace(BIDI_RE, "_");
  const ascii = visible.replace(/[^\x20-\x7e]/g, "-").replace(/["\\]/g, "_");
  let ext = "";
  for (const b of Buffer.from(visible, "utf8")) {
    const ch = String.fromCharCode(b);
    ext += /[A-Za-z0-9!#$&+\-.^_`|~]/.test(ch) ? ch : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${ext}`;
}

async function readLimitedBody(req: Request): Promise<Uint8Array> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_BYTES) {
    throw new HttpBadRequest(413, "Attachment exceeds the 25 MB limit");
  }
  if (!req.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = req.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ATTACHMENT_BYTES) {
        await reader.cancel();
        throw new HttpBadRequest(413, "Attachment exceeds the 25 MB limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

export class AttachmentService {
  readonly #api: RoomPluginApi;
  readonly #store: TasksDb;
  readonly #root: string;

  constructor(api: RoomPluginApi, store: TasksDb) {
    this.#api = api;
    this.#store = store;
    this.#root = dbRootDir(api);
  }

  #publishOwner(att: StoredAttachment): void {
    const taskId = att.taskId ?? (att.commentId ? this.#store.getComment(att.commentId)?.taskId : null);
    const task = taskId ? this.#store.getTask(taskId) : null;
    if (task) {
      this.#api.realtime.publish("tasks:changed", { taskId: task.id, projectId: task.projectId });
    }
  }

  async saveBytes(
    bytes: Uint8Array,
    opts: AttachmentOwner & { fileName: string; mime?: string },
  ): Promise<StoredAttachment> {
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new HttpBadRequest(413, "Attachment exceeds the 25 MB limit");
    }
    const safeName = cleanFileName(opts.fileName);
    const mime = cleanMime(opts.mime ?? guessMime(bytes, safeName));
    const created = this.#store.createAttachment({
      taskId: opts.taskId ?? null,
      commentId: opts.commentId ?? null,
      fileName: safeName,
      mime,
      sizeBytes: bytes.byteLength,
      blobPath: join("blobs", "pending", safeName),
      isImage: RASTER_MIMES.has(mime),
    });
    const rel = join("blobs", created.id, safeName);
    const dest = insideRoot(this.#root, rel);
    try {
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes);
      const updated = this.#store.updateAttachmentBlobPath(created.id, rel);
      this.#publishOwner(updated);
      return updated;
    } catch (err) {
      this.#store.deleteAttachment(created.id);
      await rm(dirname(dest), { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async readBytes(attachmentId: string): Promise<{ attachment: StoredAttachment; content: Buffer }> {
    const att = this.#store.getAttachment(attachmentId);
    if (!att) throw new Error(`Attachment not found: ${attachmentId}`);
    const abs = insideRoot(this.#root, att.blobPath);
    return { attachment: att, content: await readFile(abs) };
  }

  async removeBlobs(attachments: readonly Pick<StoredAttachment, "id" | "blobPath">[]): Promise<void> {
    for (const att of attachments) {
      try {
        const abs = insideRoot(this.#root, att.blobPath);
        await rm(dirname(abs), { recursive: true, force: true });
      } catch (err) {
        this.#api.log.warn(`Failed removing attachment blob ${att.id}: ${errText(err)}`);
      }
    }
  }

  async deleteById(attachmentId: string, removeDescriptionReferences = false): Promise<StoredAttachment | null> {
    const att = this.#store.getAttachment(attachmentId);
    if (!att) return null;

    const ownerTaskId = att.taskId ?? (att.commentId ? this.#store.getComment(att.commentId)?.taskId : null);
    const ownerTask = ownerTaskId ? this.#store.getTask(ownerTaskId) : null;
    const url = attachmentUrl(att.id);
    let strippedDesc: string | null = null;

    if (ownerTask?.description.includes(url)) {
      if (!removeDescriptionReferences) throw new AttachmentInUseError(att);
      const escaped = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      strippedDesc = ownerTask.description.replace(new RegExp(`!\\[[^\\]]*\\]\\(${escaped}\\)`, "g"), "");
      if (strippedDesc === ownerTask.description) throw new AttachmentInUseError(att);
    }

    await this.removeBlobs([att]);
    if (ownerTask && strippedDesc !== null) {
      this.#store.updateTask(ownerTask.id, { description: strippedDesc });
    }
    if (!this.#store.deleteAttachment(att.id)) return null;
    this.#publishOwner(att);
    return att;
  }

  registerRoutes(): void {
    this.#api.http.route(
      "POST",
      "/attachments/upload",
      async (ctx) => {
        try {
          const q = ctx.req.query();
          const taskId = (q.taskId ?? ctx.req.header("x-task-id"))?.trim() || undefined;
          const commentId = (q.commentId ?? ctx.req.header("x-comment-id"))?.trim() || undefined;
          if (Boolean(taskId) === Boolean(commentId)) {
            throw new HttpBadRequest(400, "Provide exactly one of taskId or commentId");
          }
          const fileName = (q.fileName ?? ctx.req.header("x-file-name") ?? "").trim();
          if (!fileName) throw new HttpBadRequest(400, "fileName is required");
          const rawMime = q.mime ?? ctx.req.header("x-mime-type") ?? ctx.req.header("content-type") ?? "";
          const bytes = await readLimitedBody(ctx.req.raw);
          const owner: AttachmentOwner = taskId ? { taskId } : { commentId: commentId! };
          const saved = await this.saveBytes(bytes, { ...owner, fileName, mime: rawMime });
          return ctx.json({ attachmentId: saved.id, url: attachmentUrl(saved.id) }, 201);
        } catch (err) {
          if (err instanceof HttpBadRequest) return ctx.json({ error: err.message }, err.status);
          throw err;
        }
      },
      { auth: "token" },
    );

    this.#api.http.route("GET", "/attachments/download", async (ctx) => {
      const id = ctx.req.query("attachmentId")?.trim();
      const att = id ? this.#store.getAttachment(id) : null;
      if (!att) return ctx.json({ error: "Attachment not found" }, 404);
      const abs = insideRoot(this.#root, att.blobPath);
      try {
        await stat(abs);
      } catch {
        return ctx.json({ error: "Attachment not found" }, 404);
      }
      const data = await readFile(abs);
      return new Response(new Uint8Array(data), {
        headers: {
          "Content-Type": att.mime,
          "Content-Length": String(att.sizeBytes),
          "Content-Disposition": contentDisposition(RASTER_MIMES.has(att.mime), att.fileName),
          "X-Content-Type-Options": "nosniff",
        },
      });
    });

    this.#api.http.route("DELETE", "/attachments/delete", async (ctx) => {
      const id = ctx.req.query("attachmentId")?.trim();
      const stripRefs = ctx.req.query("removeDescriptionReferences") === "true";
      try {
        const removed = id ? await this.deleteById(id, stripRefs) : null;
        if (!removed) return ctx.json({ error: "Attachment not found" }, 404);
        return ctx.json({ deleted: true });
      } catch (err) {
        if (err instanceof AttachmentInUseError) return ctx.json({ error: err.message }, 409);
        throw err;
      }
    });
  }
}
