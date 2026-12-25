import { defineRpcContract } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const APPROVAL_RENDERER_ID = "computer-use-approval";
export const BROWSER_SETUP_RENDERER_ID = "computer-use-browser-setup";
export const ACTIVE_CHANGED_CHANNEL = "active-changed";

// macOS renamed this page twice and 27.3 made adding an app manual, so these steps fit every version. From 27.3 a
// removed app must pass Apple's new warnings again, so nobody there may be told to remove it.
export const APP_CONTROL_STEPS = `1. In System Settings → Privacy & Security, open System & App Protection Override. Older macOS calls it Device Control and Data Access, or Accessibility.
2. Turn on Cloudroom, or click + to add it.
3. If macOS asks, choose Override System Protections and click OK on each box. Already picked apps? Click ⓘ next to Cloudroom and turn on Control Your Entire Mac and All Apps.
4. Recheck.

Still off with Cloudroom turned on? On macOS 27.3 or later, don't remove it: quit and reopen Cloudroom. On older macOS, remove it with −, then add it again with +.`;

export const permissionsSchema = z
  .object({
    accessibility: z.boolean().nullable(),
    screenRecording: z.boolean().nullable(),
  })
  .strict();
export const browserControlStatusSchema = z
  .object({
    supported: z.boolean(),
    browserName: z.string(),
    shortName: z.string(),
    bundleId: z.string().nullable(),
    isDefault: z.boolean(),
    inspectUrl: z.string(),
    fullDiskAccess: z.boolean().nullable(),
    remoteDebugging: z.boolean().nullable(),
    // Set when only 9222/9223 answers, not the default profile's DevToolsActivePort. Older hosts omit it.
    fallbackPort: z.number().int().nullish(),
    ready: z.boolean(),
    reason: z.string().nullable(),
  })
  .strict();
export type BrowserControlStatus = z.infer<typeof browserControlStatusSchema>;
export const hostStatusSchema = z
  .object({
    platform: z.string(),
    supported: z.boolean(),
    reason: z.string().nullable(),
    version: z.string(),
    installed: z.boolean(),
    running: z.boolean(),
    permissions: permissionsSchema,
    browserControl: browserControlStatusSchema.optional(),
    hint: z.string().nullish(),
    selfBundleId: z.string().nullish(),
    macosVersion: z.string().nullish(),
  })
  .strict();
export type HostStatus = z.infer<typeof hostStatusSchema>;
export const appSchema = z
  .object({ key: z.string().min(1), name: z.string().min(1) })
  .strict();
export type AppIdentity = z.infer<typeof appSchema>;
export const permissionKindSchema = z.enum([
  "accessibility",
  "screenRecording",
  "fullDiskAccess",
]);

export const driverDiagSchema = z
  .object({
    startMs: z.number().int().nonnegative().optional(),
    crashExitCode: z.number().int().nullable().optional(),
    crashWhen: z.enum(["startup", "running"]).optional(),
    crashUptimeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type DriverDiag = z.infer<typeof driverDiagSchema>;

export const hostContract = defineRpcContract({
  status: {
    // `targetApp`: also check macOS's per-app permission (27.3+).
    input: z.object({ includeBrowser: z.boolean().optional(), targetApp: z.string().optional() }).strict(),
    output: hostStatusSchema,
  },
  prepare: {
    input: z.object({}).strict(),
    output: hostStatusSchema.extend({
      installMs: z.number().nullable(),
      downloadVia: z.enum(["fetch", "curl"]).optional(),
    }),
  },
  call: {
    input: z
      .object({
        tool: z.string().min(1).max(80),
        args: z.record(z.string(), z.unknown()),
        session: z.string().min(1).max(64),
        // Folder name only: each host saves screenshots under its own temp dir (#1411).
        shotsKey: z.string().regex(/^[A-Za-z0-9_-]+$/),
        // Cloud threads can't read this computer's files: their screenshots stay inline (`*_b64`), and Core saves
        // them in the sandbox. Sent only when true, so older hosts never see it.
        inline: z.literal(true).optional(),
      })
      .strict(),
    output: z
      .object({
        exitCode: z.number().int(),
        stdout: z.string(),
        stderr: z.string(),
        driverExits: z.number().int(),
        diag: driverDiagSchema.optional(),
      })
      .strict(),
  },
  release: {
    input: z.object({ session: z.string().min(1).max(64) }).strict(),
    output: z.null(),
  },
  describe: {
    input: z.object({ tool: z.string().max(80).nullable() }).strict(),
    output: z.string(),
  },
  appForPid: {
    input: z.object({ pid: z.number().int().positive() }).strict(),
    output: appSchema.nullable(),
  },
  appForName: {
    input: z.object({ name: z.string().min(1).max(200) }).strict(),
    output: appSchema.nullable(),
  },
  appIcon: {
    input: z.object({ key: z.string().min(1).max(200) }).strict(),
    output: z.string().nullable(),
  },
  requestPermission: {
    input: z.object({ kind: permissionKindSchema }).strict(),
    output: hostStatusSchema,
  },
  openBrowserInspect: {
    input: z.object({}).strict(),
    output: hostStatusSchema,
  },
  restart: { input: z.object({}).strict(), output: hostStatusSchema },
});

// The app's own icon as a small PNG, shown on the approval card. A bad or oversized icon is dropped, never
// the card: 40,000 characters keeps the request well under its 64 KiB limit.
export const appIconSchema = z
  .string()
  .max(40_000)
  .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/)
  .optional()
  .catch(undefined);
export const approvalPayloadSchema = z
  .object({
    app: appSchema,
    icon: appIconSchema,
    tool: z.string(),
    purpose: z.string().nullable(),
    platform: z.string(),
    permissions: permissionsSchema,
  })
  .strict();
export type ApprovalPayload = z.infer<typeof approvalPayloadSchema>;
export const approvalResponseSchema = z
  .object({ decision: z.enum(["thread", "always", "deny"]) })
  .strict();

export const browserSetupPayloadSchema = z
  .object({
    platform: z.string(),
    browserControl: browserControlStatusSchema,
  })
  .strict();
export type BrowserSetupPayload = z.infer<typeof browserSetupPayloadSchema>;
export const browserSetupResponseSchema = z
  .object({ action: z.enum(["retry", "dismiss"]) })
  .strict();

export const grantedThreadSchema = z
  .object({ threadId: z.string().min(1), title: z.string().min(1) })
  .strict();
export type GrantedThread = z.infer<typeof grantedThreadSchema>;

export const settingsSchema = z
  .object({
    hostId: z.string().nullable(),
    status: hostStatusSchema.nullable(),
    error: z.string().nullable(),
    grantedThreads: z.array(grantedThreadSchema),
  })
  .strict();
export const activeThreadSchema = z
  .object({
    threadId: z.string().min(1),
    appName: z.string().min(1).nullable(),
  })
  .strict();
export const activeStateSchema = z
  .object({
    active: z.array(activeThreadSchema),
  })
  .strict();

export const rpcContract = defineRpcContract({
  getActive: { input: z.null(), output: activeStateSchema },
  getSettings: { input: z.null(), output: settingsSchema },
  revokeThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: settingsSchema,
  },
  requestPermission: {
    input: z.object({ kind: permissionKindSchema }).strict(),
    output: settingsSchema,
  },
  openBrowserInspect: { input: z.null(), output: settingsSchema },
  restart: { input: z.null(), output: settingsSchema },
});
