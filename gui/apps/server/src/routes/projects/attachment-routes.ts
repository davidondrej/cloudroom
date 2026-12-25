import { toRecord } from "@cloudroom/core-ui";
import { PROMPT_FILE_ATTACHMENT_LIMIT_BYTES } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import {
  requestMatchesEntityTag,
  setUntrustedFileHeaders,
} from "../../services/hosts/daemon-file-response.js";
import { requirePublicProject } from "../../services/lib/entity-lookup.js";
import {
  copyProjectAttachments,
  readAttachment,
  storeAttachment,
} from "../../services/projects/attachments.js";
import type { AppDeps } from "../../types.js";

const IMMUTABLE_PRIVATE_CACHE = "private, immutable, max-age=31536000";
const MULTIPART_ENVELOPE_HEADROOM_BYTES = 64 * 1024;
const MAX_UPLOAD_REQUEST_BYTES =
  PROMPT_FILE_ATTACHMENT_LIMIT_BYTES + MULTIPART_ENVELOPE_HEADROOM_BYTES;

function extractSingleUploadedFile(form: FormData): File {
  const keys = [...form.keys()];
  if (keys.length === 0) {
    throw new ApiError(400, "invalid_request", "Attachment file is required");
  }
  if (keys.length !== 1 || keys[0] !== "file") {
    throw new ApiError(
      400,
      "invalid_request",
      'Attachment upload accepts exactly one multipart field named "file"',
    );
  }
  const value = form.get("file");
  if (!(value instanceof File)) {
    throw new ApiError(400, "invalid_request", "Attachment file is required");
  }
  if (value.name.trim().length === 0) {
    throw new ApiError(
      400,
      "invalid_request",
      "Attachment filename is required",
    );
  }
  return value;
}

export function registerProjectAttachmentRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  const endpoints = publicApiRoutes.projects;

  router.post(endpoints.uploadAttachment, async (context) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    // Reject oversized uploads via Content-Length before buffering the body (#4015).
    const declaredBytes = Number(context.req.header("content-length") ?? 0);
    if (declaredBytes > MAX_UPLOAD_REQUEST_BYTES) {
      throw new ApiError(
        413,
        "invalid_request",
        `Attachment exceeds ${PROMPT_FILE_ATTACHMENT_LIMIT_BYTES / (1024 * 1024)}MB limit`,
      );
    }

    const form = await context.req.formData().catch((error: unknown) => {
      if (toRecord(error)?.code === "ECONNRESET") {
        throw new ApiError(
          400,
          "invalid_request",
          "Attachment upload was interrupted",
        );
      }
      throw error;
    });

    const uploadedFile = extractSingleUploadedFile(form);
    const stored = await storeAttachment(
      deps.config.dataDir,
      projectId,
      uploadedFile,
    );
    return context.json(stored, 201);
  });

  router.post(endpoints.copyAttachments, async (context, payload) => {
    const destinationProjectId = context.req.param("id");
    requirePublicProject(deps.db, destinationProjectId);
    requirePublicProject(deps.db, payload.sourceProjectId);

    await copyProjectAttachments(
      deps.config.dataDir,
      payload.sourceProjectId,
      destinationProjectId,
      payload.paths,
    );
    return context.json({ ok: true as const });
  });

  router.get(endpoints.attachmentContent, async (context, query) => {
    const projectId = context.req.param("id");
    requirePublicProject(deps.db, projectId);

    const attachment = await readAttachment(
      deps.config.dataDir,
      projectId,
      query.path,
    );
    const headers = setUntrustedFileHeaders(
      new Headers({
        "cache-control": IMMUTABLE_PRIVATE_CACHE,
        "content-type": attachment.mimeType ?? "application/octet-stream",
        etag: attachment.etag,
      }),
    );
    if (
      requestMatchesEntityTag(
        context.req.header("if-none-match"),
        attachment.etag,
      )
    ) {
      return new Response(null, { headers, status: 304 });
    }

    headers.set("content-length", String(attachment.content.byteLength));
    return new Response(new Uint8Array(attachment.content), {
      headers,
      status: 200,
    });
  });
}
