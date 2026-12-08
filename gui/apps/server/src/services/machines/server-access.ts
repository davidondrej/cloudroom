import { getAppSettings, getHost, hosts } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { z } from "zod";
import type { ServerAccessGrant } from "@cloudroom/plugin-sdk";
import type { ServerAccessStatus } from "@cloudroom/server-contract";
import { decideWithinBox } from "../threads/dispatch-hooks.js";
import type { WorkSessionDeps } from "../../types.js";
import {
  invokeServerAccessProvider,
  listServerAccessProviders,
} from "../plugins/plugin-server-access-registry.js";
import { getMachineProvider } from "../plugins/plugin-machine-provider-registry.js";
import { errorMessage } from "../lib/error-log-fields.js";

type Dependencies = Pick<WorkSessionDeps, "db" | "hub" | "logger">;

const reachableUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password
    );
  });
const grantSchema: z.ZodType<ServerAccessGrant> = z
  .object({
    id: z.string().min(1),
    serverUrl: reachableUrlSchema,
    headers: z.record(z.string(), z.string()).optional(),
  })
  .strict();
const acquireResultSchema = z.union([
  grantSchema,
  z
    .object({ status: z.literal("failed"), message: z.string().min(1) })
    .strict(),
]);
const availabilitySchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("available"),
    serverUrl: reachableUrlSchema.optional(),
  }),
  z.object({ status: z.literal("setup-required"), message: z.string() }),
  z.object({ status: z.literal("unavailable"), message: z.string() }),
]);

/** A remote plain-HTTP URL this server opted in to; install commands pass the opt-in on (#2194). */
export function insecureMachineUrlAllowed(url: string): boolean {
  return (
    !isSecureOrLoopbackUrl(url) &&
    process.env.ROOM_ALLOW_INSECURE_SERVER_URL === "1" ||
    process.env.BB_ALLOW_INSECURE_SERVER_URL === "1"
  );
}

function assertMachineUrl(url: string): void {
  if (
    !isSecureOrLoopbackUrl(url) &&
    process.env.ROOM_ALLOW_INSECURE_SERVER_URL !== "1"
  )
    throw new Error(
      "Use an https:// server URL. Plain HTTP would send machine keys unencrypted; on a network you trust, set ROOM_ALLOW_INSECURE_SERVER_URL=1 on this server.",
    );
}

export function machineServerUrl(deps: Dependencies) {
  const configured = getAppSettings(deps.db).machineServerUrl;
  const raw = configured ?? process.env.ROOM_EXTERNAL_URL ?? null;
  const parsed = reachableUrlSchema.safeParse(raw);
  return {
    url: parsed.success ? parsed.data.replace(/\/$/u, "") : null,
    source:
      configured !== null
        ? ("setting" as const)
        : raw !== null
          ? ("ROOM_EXTERNAL_URL" as const)
          : null,
  };
}

function serverAccessConfiguration(deps: Dependencies) {
  const direct = machineServerUrl(deps);
  const records = listServerAccessProviders();
  const providers: Array<{
    id: string;
    displayName: string;
    description: string;
    pluginId: string | null;
  }> = records.map((record) => ({
    id: record.provider.id,
    displayName: record.provider.displayName,
    description: record.provider.description,
    pluginId: record.pluginId,
  }));
  providers.push({
    id: "direct",
    displayName: "Manual",
    description: "Use your own domain or network address.",
    pluginId: null,
  });
  const configured = getAppSettings(deps.db).defaultMachineAccess;
  const defaultProviderId = configured ?? records[0]?.provider.id ?? "direct";
  return {
    providers,
    defaultProviderId,
    effectiveUrl: direct.url,
    urlSource: direct.source,
  };
}

export async function serverAccessStatus(
  deps: Dependencies,
): Promise<ServerAccessStatus> {
  const configuration = serverAccessConfiguration(deps);
  const records = listServerAccessProviders();
  const providers = await Promise.all(
    configuration.providers.map(async (provider) => {
      if (provider.id === "direct") return { ...provider, availability: null };
      const record = records.find((entry) => entry.provider.id === provider.id);
      const result =
        record === undefined
          ? null
          : await decideWithinBox(
              () =>
                invokeServerAccessProvider(record, async () =>
                  record.provider.availability(),
                ),
              5_000,
            );
      const parsed = result?.ok
        ? availabilitySchema.safeParse(result.value)
        : null;
      const availability: z.infer<typeof availabilitySchema> = parsed?.success
        ? parsed.data
        : {
            status: "unavailable",
            message:
              "Could not check machine access. Try again or check the provider's configuration.",
          };
      return { ...provider, availability };
    }),
  );
  return { ...configuration, providers };
}

async function resolve(
  deps: Dependencies,
  args: {
    key: string;
    hostId: string;
    signal: AbortSignal;
  },
): Promise<ServerAccessGrant> {
  args.signal.throwIfAborted();
  const host = getHost(deps.db, args.hostId);
  if (!host || host.destroyedAt !== null)
    throw new Error("Machine identity is unavailable");
  const status = serverAccessConfiguration(deps);
  const providerId = host.serverAccessProviderId ?? status.defaultProviderId;
  let grant: ServerAccessGrant;
  if (providerId === "direct") {
    const serverUrl = status.effectiveUrl;
    if (serverUrl === null)
      throw new Error("Set a server URL reachable by machines");
    assertMachineUrl(serverUrl);
    grant = { id: args.hostId, serverUrl };
  } else {
    const record = listServerAccessProviders().find(
      (entry) => entry.provider.id === providerId,
    );
    if (!record) throw new Error("Server access provider is unavailable");
    let availability: z.infer<typeof availabilitySchema>;
    let onAbort: (() => void) | undefined;
    try {
      args.signal.throwIfAborted();
      availability = availabilitySchema.parse(
        await Promise.race([
          invokeServerAccessProvider(record, async () =>
            record.provider.availability(),
          ),
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(args.signal.reason);
            args.signal.addEventListener("abort", onAbort, { once: true });
            if (args.signal.aborted) onAbort();
          }),
        ]),
      );
    } catch (error) {
      args.signal.throwIfAborted();
      // Keep the plugin boundary's scrubbed reason, but never echo invalid output (#3828).
      throw error instanceof z.ZodError
        ? new Error("Server access provider returned an invalid availability")
        : error;
    } finally {
      if (onAbort) args.signal.removeEventListener("abort", onAbort);
    }
    args.signal.throwIfAborted();
    if (availability.status !== "available") {
      throw new Error(availability.message);
    }
    deps.db
      .update(hosts)
      .set({ serverAccessProviderId: providerId })
      .where(eq(hosts.id, args.hostId))
      .run();
    let result: unknown;
    try {
      result = await invokeServerAccessProvider(record, () =>
        record.provider.acquire(args),
      );
      const parsed = acquireResultSchema.safeParse(result);
      if (!parsed.success)
        throw new Error("Server access provider returned an invalid grant");
      if ("status" in parsed.data) throw new Error(parsed.data.message);
      assertMachineUrl(parsed.data.serverUrl);
      grant = parsed.data;
    } catch (error) {
      deps.db
        .update(hosts)
        .set({
          statusMessage: error instanceof Error ? error.message : String(error),
        })
        .where(eq(hosts.id, args.hostId))
        .run();
      deps.hub.notifyHost(args.hostId, ["host-connected"]);
      throw error;
    }
  }
  if (
    host.serverAccessGrantId !== null &&
    host.serverAccessGrantId !== grant.id
  ) {
    throw new Error("Server access provider changed its grant identity");
  }
  deps.db
    .update(hosts)
    .set({
      serverAccessProviderId: providerId,
      serverAccessGrantId: grant.id,
      statusMessage: null,
    })
    .where(eq(hosts.id, args.hostId))
    .run();
  args.signal.throwIfAborted();
  return grant;
}

// Removal passes the machine plugin it started with as `owner`, so the key
// still matches acquisition if that plugin is disabled mid-way (#2930).
async function release(
  deps: Dependencies,
  args: { key: string; hostId: string; owner?: string },
) {
  const host = getHost(deps.db, args.hostId);
  if (!host) return;
  const owner =
    args.owner ??
    (host.machineProviderId === null
      ? null
      : (getMachineProvider(host.machineProviderId)?.pluginId ?? null));
  const acquisitionKey =
    owner !== null && host.launchKey !== null
      ? JSON.stringify([owner, host.launchKey])
      : args.key;
  const providerId = host.serverAccessProviderId;
  const grantId = host.serverAccessGrantId;
  if (providerId === null) return;
  if (providerId !== "direct") {
    const record = listServerAccessProviders().find(
      (entry) => entry.provider.id === providerId,
    );
    if (!record) {
      deps.logger.warn(
        { hostId: args.hostId, providerId },
        "Server access provider is not installed; skipping release during machine removal",
      );
    } else {
      try {
        await invokeServerAccessProvider(record, () =>
          record.provider.release({
            key: acquisitionKey,
            grantId,
            hostId: args.hostId,
          }),
        );
      } catch (error) {
        // The plugin boundary already redacts the cause; name the stage and
        // provider so the user knows which plugin to fix (#2930).
        throw new Error(
          `Couldn't release machine access through "${record.provider.displayName}" (plugin "${record.pluginId}"): ${errorMessage(error)}`,
        );
      }
    }
  }
  deps.db
    .update(hosts)
    .set({ serverAccessProviderId: null, serverAccessGrantId: null })
    .where(eq(hosts.id, args.hostId))
    .run();
}

export const serverAccess = { resolve, release };
