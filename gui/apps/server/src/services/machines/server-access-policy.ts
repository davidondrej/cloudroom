import { z } from "zod";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { getAppSettings } from "@cloudroom/db";
import type { ServerAccessGrant } from "@cloudroom/plugin-sdk";
import type { WorkSessionDeps } from "../../types.js";
import { listServerAccessProviders } from "../plugins/plugin-server-access-registry.js";

export type ServerAccessDeps = Pick<WorkSessionDeps, "db" | "hub" | "logger">;
export type AccessProviderRecord = ReturnType<
  typeof listServerAccessProviders
>[number];

export const ACCESS_PROBE_TIMEOUT_MS = 5_000;

function isValidExternalHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      !u.username &&
      !u.password
    );
  } catch {
    return false;
  }
}

export const externalHttpUrlSchema = z.string().refine(isValidExternalHttpUrl);

export const accessGrantSchema: z.ZodType<ServerAccessGrant> = z.strictObject({
  headers: z.record(z.string(), z.string()).optional(),
  id: z.string().min(1),
  serverUrl: externalHttpUrlSchema,
});

export const accessAcquireResultSchema = z.union([
  accessGrantSchema,
  z.strictObject({ message: z.string().min(1), status: z.literal("failed") }),
]);

export const accessAvailabilityResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    serverUrl: externalHttpUrlSchema.optional(),
  }),
  z.object({ status: z.literal("setup-required"), message: z.string() }),
  z.object({ status: z.literal("unavailable"), message: z.string() }),
]);

export type AccessAvailabilityResult = z.infer<
  typeof accessAvailabilityResultSchema
>;

export const DEFAULT_UNAVAILABLE_STATUS: AccessAvailabilityResult = {
  message:
    "Could not check machine access. Try again or check the provider's configuration.",
  status: "unavailable",
};

export function assertSafeMachineServerUrl(targetUrl: string): void {
  if (
    isSecureOrLoopbackUrl(targetUrl) ||
    process.env.ROOM_ALLOW_INSECURE_SERVER_URL === "1"
  ) {
    return;
  }
  throw new Error(
    "Use an https:// server URL. Plain HTTP would send machine keys unencrypted; on a network you trust, set ROOM_ALLOW_INSECURE_SERVER_URL=1 on this server.",
  );
}

export function machineServerUrl(accessDeps: ServerAccessDeps): {
  source: "ROOM_EXTERNAL_URL" | "setting" | null;
  url: string | null;
} {
  const fromSetting = getAppSettings(accessDeps.db).machineServerUrl;
  const candidate = fromSetting ?? process.env.ROOM_EXTERNAL_URL ?? null;
  const source: "ROOM_EXTERNAL_URL" | "setting" | null =
    fromSetting !== null
      ? "setting"
      : candidate !== null
        ? "ROOM_EXTERNAL_URL"
        : null;
  const parsed = externalHttpUrlSchema.safeParse(candidate);
  const url = parsed.success ? parsed.data.replace(/\/$/u, "") : null;
  return { source, url };
}

const DIRECT_CATALOG_ENTRY = {
  description: "Use your own domain or network address.",
  displayName: "Manual",
  id: "direct",
  pluginId: null as string | null,
};

export function loadAccessCatalog(accessDeps: ServerAccessDeps) {
  const endpoint = machineServerUrl(accessDeps);
  const installed = listServerAccessProviders();
  const entries = [
    ...installed.map((rec) => ({
      description: rec.provider.description,
      displayName: rec.provider.displayName,
      id: rec.provider.id,
      pluginId: rec.pluginId as string | null,
    })),
    DIRECT_CATALOG_ENTRY,
  ];
  const preferred =
    getAppSettings(accessDeps.db).defaultMachineAccess ??
    installed[0]?.provider.id ??
    "direct";

  return {
    byId: new Map(installed.map((rec) => [rec.provider.id, rec])),
    defaultProviderId: preferred,
    effectiveUrl: endpoint.url,
    entries,
    urlSource: endpoint.source,
  };
}

export function awaitWithAbortSignal<T>(
  task: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
  return Promise.race([task, aborted]).finally(() => {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}
