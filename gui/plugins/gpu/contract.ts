import { z } from "zod";

// The website's answers to `room-cli gpu` and `room-cli macos` (web/lib/gpu.ts) and the approval card's payload. The app's server shows the
// card (apps/server/src/services/cloudroom/gpu.ts) with this plugin's renderer.
export const APPROVAL_RENDERER_ID = "gpu-approval";
export const SANDBOX_RESIZE_RENDERER_ID = "sandbox-resize-approval";

export const sandboxResizeApprovalPayloadSchema = z.object({
  from_vcpus: z.number(),
  from_memory_gb: z.number(),
  target_vcpus: z.number(),
  target_memory_gb: z.number(),
  target_memory_mib: z.number(),
  extra_ram_credits_per_hour: z.number(),
  /** Missing from a website that can't grow disks yet. */
  from_disk_gb: z.number().optional(),
  target_disk_gb: z.number().optional(),
  extra_disk_credits_per_day: z.number().optional(),
  credits_left: z.number().nullable(),
  reason: z.string(),
  error: z.string().max(300).optional(),
});
export type SandboxResizeApprovalPayload = z.infer<typeof sandboxResizeApprovalPayloadSchema>;

export const approvalPayloadSchema = z.object({
  gpu: z.string(),
  name: z.string().optional(),
  count: z.number().optional(),
  cpu: z.number(),
  memory: z.number(),
  disk: z.number(),
  hours: z.number(),
  purpose: z.string(),
  credits_per_hour: z.number(),
  max_credits: z.number(),
  credits_left: z.number().nullable(),
  /** What else approving allows: the thread's GPU budget (ADR 20261113-210000). */
  note: z.string().max(300).optional(),
  volume: z.object({ name: z.string(), credits_per_gb_month: z.number() }).optional(),
  /** Why the last click didn't go through. */
  error: z.string().max(300).optional(),
});
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;
export const decisionSchema = z.object({ approve: z.boolean() });

const link = z.string().url().refine((url) => url.startsWith("https://"));
export const replySchema = z.object({
  output: z.string(),
  exit_code: z.number().int(),
  approval: z.object({ id: z.string().uuid(), title: z.string(), payload: approvalPayloadSchema }).optional(),
  /** `PUT`: a plain upload, for a Mac. Without it, a multipart POST. */
  upload: z.object({ url: link, path: z.string().min(1), method: z.literal("PUT").optional() }).optional(),
  download: z.object({ url: link, dir: z.string().min(1) }).optional(),
  next: z.object({ argv: z.array(z.string()), after_ms: z.number().int().min(0).max(60_000) }).optional(),
});
export type Reply = z.infer<typeof replySchema>;
