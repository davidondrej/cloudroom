import { count, nonEmpty, positive, text } from "@cloudroom/domain/shapes";
import { z } from "zod";

const id = nonEmpty.max(256);
const label = nonEmpty.max(256);
const ok = z.object({ ok: z.literal(true) });
const presentation = z.enum(["hidden", "reveal"]);

export const desktopBrowserProfileSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("automation"), id }),
  z.object({ kind: z.literal("personal") }),
]);

/** An automation profile whose ID starts with this is a project's: the desktop keeps its logins. */
export const SAVED_BROWSER_PROFILE_PREFIX = "project:";

export const desktopBrowserLeaseSchema = z.object({
  leaseId: id,
  controllerLabel: label,
  expiresAt: positive,
});
export type DesktopBrowserLease = z.infer<typeof desktopBrowserLeaseSchema>;

/** The app's own browser is reached on this computer only. */
function isLocalSocket(value: string, path?: string): boolean {
  const { protocol, hostname, pathname, username, password } = new URL(value);
  return (
    protocol === "ws:" &&
    hostname === "127.0.0.1" &&
    !username &&
    !password &&
    (!path || pathname === path)
  );
}
const localSocket = (path?: string) =>
  z.url({ abort: true }).refine((value) => isLocalSocket(value, path));

function isPageUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  const isWeb = protocol === "http:" || protocol === "https:";
  return value === "about:blank" || (isWeb && !username && !password);
}
export const desktopBrowserNavigationUrlSchema = text
  .max(32_768)
  .refine(isPageUrl, "Expected an HTTP(S) URL or about:blank");

const instanceSchema = z.object({
  instanceId: id,
  generation: id,
  label,
  /** Honors release_control's closeOpenedPages; older daemons strip it (#1383). */
  closesOpenedPages: z.literal(true).optional(),
});
export type DesktopBrowserInstance = z.infer<typeof instanceSchema>;

const tabSchema = z.object({
  tabId: id,
  threadId: id,
  url: text.max(32_768),
  title: text.max(8192),
  control: desktopBrowserLeaseSchema.nullable(),
  profile: desktopBrowserProfileSchema,
  presentation,
});
export type DesktopBrowserTab = z.infer<typeof tabSchema>;

const UNAVAILABLE_COPY = {
  notInstalled: "Not installed on this machine.",
  needsKeychainApproval:
    "Needs Keychain access to read its cookie encryption key. Approve the prompt and try again.",
  keychainItemMissing:
    "No encryption key found in your Keychain. Sign in to that browser once, then try again.",
  needsFullDiskAccess:
    "Give Cloudroom Full Disk Access in System Settings → Privacy & Security, quit and reopen Cloudroom, then try again.",
  browserRunning: "Quit the browser first so its cookie database can be read.",
  unsupportedPlatform:
    "Importing from this browser isn't possible on this platform.",
};
export const DESKTOP_BROWSER_IMPORT_FAILURE_COPY = {
  ...UNAVAILABLE_COPY,
  keychainUnavailable:
    "The system keyring could not be reached. Make sure it is running and unlocked, then try again.",
  unknownSource: "That browser is no longer available to import from.",
  unknownSourceProfile: "That browser profile no longer exists.",
  readFailed: "The browser's cookie database could not be read.",
};
export type DesktopBrowserImportUnavailableReason =
  keyof typeof UNAVAILABLE_COPY;
export type DesktopBrowserImportFailureReason =
  keyof typeof DESKTOP_BROWSER_IMPORT_FAILURE_COPY;

const keysOf = <T extends object>(table: T) =>
  z.enum(Object.keys(table) as (keyof T & string)[]);

const RETRYABLE_REASONS = new Set<DesktopBrowserImportFailureReason>([
  "needsKeychainApproval",
  "keychainItemMissing",
  "keychainUnavailable",
  "readFailed",
  "browserRunning",
  "needsFullDiskAccess",
]);
export function isRetryableDesktopBrowserImportReason(
  reason: DesktopBrowserImportFailureReason,
): boolean {
  return RETRYABLE_REASONS.has(reason);
}

export const desktopBrowserImportSourceIdSchema = z.enum([
  "chrome",
  "chromium",
  "edge",
  "brave",
  "vivaldi",
  "opera",
  "arc",
  "aside",
  "comet",
  "firefox",
  "safari",
]);
export type DesktopBrowserImportSourceId = z.infer<
  typeof desktopBrowserImportSourceIdSchema
>;

export const desktopBrowserImportSourceSchema = z.strictObject({
  id: desktopBrowserImportSourceIdSchema,
  name: nonEmpty.max(64),
  profiles: z
    .array(
      z.strictObject({
        directory: nonEmpty.max(4096),
        name: label,
        cookieCount: count.optional(),
      }),
    )
    .max(100),
  unavailable: keysOf(UNAVAILABLE_COPY).optional(),
  icon: text
    .max(262_144)
    .regex(/^data:image\/[a-z+]+;base64,/u)
    .optional(),
});
export type DesktopBrowserImportSource = z.infer<
  typeof desktopBrowserImportSourceSchema
>;
export type DesktopBrowserImportSourceProfile =
  DesktopBrowserImportSource["profiles"][number];

export const desktopBrowserImportSelectionSchema = z.object({
  sourceId: desktopBrowserImportSourceIdSchema,
  sourceProfileDirectory: nonEmpty.max(4096),
});
export type DesktopBrowserImportSelection = z.infer<
  typeof desktopBrowserImportSelectionSchema
>;

export const desktopBrowserImportOutcomeSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    imported: count,
    skipped: count,
    skippedDomains: z.array(text.max(1024)).max(20),
    ok: z.literal(true),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: keysOf(DESKTOP_BROWSER_IMPORT_FAILURE_COPY),
  }),
]);
export type DesktopBrowserImportOutcome = z.infer<
  typeof desktopBrowserImportOutcomeSchema
>;

const command = <
  T extends string,
  F extends z.ZodRawShape,
  R extends z.ZodType,
>(
  type: T,
  fields: F,
  result: R,
) => ({
  type,
  command: z.strictObject({ type: z.literal(type), ...fields }),
  result,
});

const instance = { instanceId: id, generation: id };
const thread = { ...instance, threadId: id };
const tab = { ...thread, tabId: id };
const lease = { ...thread, leaseId: id };
/** Tab IDs without repeats. */
export const desktopTabIds = (max: number) =>
  z
    .array(id)
    .min(1)
    .max(max)
    .refine((ids) => new Set(ids).size === ids.length);
const tabIds = desktopTabIds(100);

const commands = [
  command(
    "desktop.browser.list_instances",
    {},
    z.object({ instances: z.array(instanceSchema).max(100) }),
  ),
  command(
    "desktop.browser.list_tabs",
    thread,
    z.object({ tabs: z.array(tabSchema).max(1000) }),
  ),
  command(
    "desktop.browser.create_tab",
    {
      ...tab,
      url: desktopBrowserNavigationUrlSchema,
      profile: desktopBrowserProfileSchema,
      presentation,
    },
    z.object({ tab: tabSchema }),
  ),
  command("desktop.browser.reveal_tab", tab, ok),
  command("desktop.browser.close_tab", tab, ok),
  command(
    "desktop.browser.capture_tab",
    tab,
    z.object({
      mimeType: z.literal("image/jpeg"),
      width: positive,
      height: positive,
      base64: text.max(16 * 1024 * 1024),
    }),
  ),
  command(
    "desktop.browser.acquire_control",
    { ...lease, tabIds, controllerLabel: label, expiresAt: positive },
    z.object({ lease: desktopBrowserLeaseSchema }),
  ),
  command(
    "desktop.browser.open_connection",
    { ...lease, tabIds },
    z.object({ expiresAt: positive, wsEndpoint: localSocket() }),
  ),
  command(
    "desktop.browser.release_control",
    {
      ...lease,
      /** Also close pages the lease opened over CDP; Stop omits it (#1383). */
      closeOpenedPages: z.literal(true).optional(),
    },
    ok,
  ),
  command(
    "desktop.browser.list_import_sources",
    instance,
    z.object({ sources: z.array(desktopBrowserImportSourceSchema).max(20) }),
  ),
  command(
    "desktop.browser.import_cookies",
    {
      ...instance,
      ...desktopBrowserImportSelectionSchema.shape,
      profile: desktopBrowserProfileSchema,
    },
    desktopBrowserImportOutcomeSchema,
  ),
] as const;
type Command = (typeof commands)[number];

export const desktopBrowserResultSchemas = Object.fromEntries(
  commands.map(({ type, result }) => [type, result]),
) as { [C in Command as C["type"]]: C["result"] };

export const desktopBrowserCommandSchema = z.discriminatedUnion(
  "type",
  commands.map((row) => row.command) as [
    Command["command"],
    ...Command["command"][],
  ],
);
export type DesktopBrowserCommand = z.infer<typeof desktopBrowserCommandSchema>;
export type DesktopBrowserResult<
  T extends DesktopBrowserCommand["type"] = DesktopBrowserCommand["type"],
> = z.infer<(typeof desktopBrowserResultSchemas)[T]>;

export const DESKTOP_BROWSER_BROKER_DESCRIPTOR_FILE =
  "desktop-browser-broker.json";
export const desktopBrowserBrokerDescriptorSchema = z.strictObject({
  version: z.literal(1),
  hostId: id,
  serverUrl: z.url(),
  url: localSocket("/desktop-browser"),
  token: text.regex(/^[a-f0-9]{64}$/u),
});
export type DesktopBrowserBrokerDescriptor = z.infer<
  typeof desktopBrowserBrokerDescriptorSchema
>;

export const desktopBrowserRegistrationSchema = z.strictObject({
  type: z.literal("register"),
  hostId: id,
  serverUrl: z.url(),
  instances: z.array(instanceSchema).max(100),
});

export const desktopBrowserBrokerRequestSchema = z.strictObject({
  type: z.literal("request"),
  requestId: id,
  command: desktopBrowserCommandSchema,
});

export const desktopBrowserBrokerResponseSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("result"),
    requestId: id,
    result: z.unknown(),
  }),
  z.strictObject({
    type: z.literal("error"),
    requestId: id,
    message: text.max(8192),
  }),
]);

export const desktopBrowserChangedSchema = z.strictObject({
  type: z.literal("desktop-browser.changed"),
  ...thread,
  tabs: z.array(tabSchema).max(1000),
});
export type DesktopBrowserChanged = z.infer<typeof desktopBrowserChangedSchema>;
