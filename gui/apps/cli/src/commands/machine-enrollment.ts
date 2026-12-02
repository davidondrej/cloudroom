import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { mutateManagedJsonFile } from "@cloudroom/config/managed-json-file";
import { z } from "zod";

/** Folders under the home directory that hold one data folder per enrollment; `.bb-machines` is the legacy name. */
export const MACHINE_DATA_ROOTS = [".cloudroom-machines", ".bb-machines"] as const;

export interface MachineEnrollmentOptions {
  bootstrapFile?: string;
}

const HTTP_ENROLL_CODES = [
  "unauthorized",
  "connect_machine_id_mismatch",
  "caller_proof_required",
  "invalid_request",
] as const;

const NETWORK_ERROR_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "ECONNABORTED",
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
] as const;

const cleanServerUrl = z
  .string()
  .url()
  .refine((raw) => {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    );
  });

const bootstrapPayloadSchema = z.strictObject({
  hostId: z.string().min(1),
  serverUrl: cleanServerUrl,
  headers: z.record(z.string(), z.string()).optional(),
  credential: z.string().min(1),
  expiresAt: z.number().finite().positive(),
});

const hostConfigSchema = z.looseObject({
  serverUrl: cleanServerUrl.optional(),
  serverHeaders: z.record(z.string(), z.string()).optional(),
});

const hostAuthSchema = z.object({
  hostId: z.string().min(1),
  hostKey: z.string().trim().min(1),
});

function canonicalizeUrl(raw: string): string {
  const url = new URL(raw);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.href.replace(/\/+$/u, "");
}

// Same server, other host with valid saved auth: name it and a copyable uninstall command instead of overwriting (#1027).
function differentIdentityError(
  existingHostId: string | undefined,
  savedServerUrl: string | undefined,
  bootstrap: { hostId: string; serverUrl: string },
): Error {
  const serverUrl = canonicalizeUrl(bootstrap.serverUrl);
  if (
    !existingHostId ||
    existingHostId === bootstrap.hostId ||
    !savedServerUrl ||
    canonicalizeUrl(savedServerUrl) !== serverUrl
  ) {
    return new Error("Refusing to overwrite a different machine identity");
  }
  const quote = (val: string) => "'" + val.replaceAll("'", "'\"'\"'") + "'";
  const installerUrl = new URL("/install.sh", bootstrap.serverUrl).href;
  return new Error(
    `Refusing to overwrite a different machine identity: this computer is already machine ${existingHostId} on ${serverUrl}. Remove ${existingHostId} in Settings → Machines, then run this here and try again: curl -q -fsSg ${quote(installerUrl)} | sh -s -- --uninstall --host-id ${quote(existingHostId)}`,
  );
}

async function readFileIfPresent(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw new Error("Could not read machine identity state");
  }
}

async function writeAtomicPrivate(
  filePath: string,
  contents: string,
): Promise<void> {
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, contents, { mode: 0o600, flag: "wx" });
    await rename(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true });
  }
}

async function allocateDaemonPort(dataDir: string): Promise<void> {
  const portFile = join(dataDir, "host-daemon-port");
  if ((await readFileIfPresent(portFile)) !== null) return;

  const probe = createServer();
  try {
    await new Promise<void>((res, rej) => {
      probe.once("error", rej);
      probe.listen(0, "127.0.0.1", res);
    });
    const addr = probe.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Could not choose a machine daemon port");
    }
    await writeAtomicPrivate(portFile, `${addr.port}\n`);
  } finally {
    if (probe.listening) {
      await new Promise<void>((res) => probe.close(() => res()));
    }
  }
}

async function ensureHostRuntimeReady(dataDir: string): Promise<void> {
  const binary = join(dataDir, "npm", "bin", "room-runtime");
  const legacyBinary = join(dataDir, "npm", "bin", "bb-app");
  await access(binary).catch(() =>
    access(legacyBinary).catch(() => {
      throw new Error(
        `Cloudroom's host package is missing at ${binary}. Rerun the machine installer.`,
      );
    }),
  );
  await allocateDaemonPort(dataDir);
}

function resolveEnrollmentDir(
  env: NodeJS.ProcessEnv,
  home: string,
  bootstrapUrl: string,
  platform: NodeJS.Platform,
): string {
  const defaultSlug = new URL(bootstrapUrl).host.replace(/[^a-zA-Z0-9.-]/gu, "-");
  const dataDir = resolve(
    env.ROOM_DATA_DIR ?? join(home, ".cloudroom-machines", defaultSlug),
  );
  if (
    dataDir === resolve(home, ".gui-cloudroom") ||
    dataDir === resolve(home, ".bb")
  ) {
    throw new Error(
      "Machine enrollment cannot use the default Cloudroom data directory",
    );
  }
  if (
    platform === "darwin" &&
    !MACHINE_DATA_ROOTS.some((root) => dirname(dataDir) === resolve(home, root))
  ) {
    throw new Error(
      "On macOS, machine enrollment needs a data directory inside ~/.cloudroom-machines, where Read-only Mac access hides its keys",
    );
  }
  return dataDir;
}

function assertConsistentIdentity(
  bootstrap: { hostId: string; serverUrl: string },
  expectedUrl: string,
  persistedHostId: string | undefined,
  existingConfig: z.infer<typeof hostConfigSchema>,
  existingAuth?: z.infer<typeof hostAuthSchema>,
): void {
  const hostMismatch =
    (existingAuth && existingAuth.hostId !== bootstrap.hostId) ||
    (persistedHostId && persistedHostId !== bootstrap.hostId);
  const urlMismatch =
    existingConfig.serverUrl &&
    canonicalizeUrl(existingConfig.serverUrl) !== expectedUrl;
  if (hostMismatch || urlMismatch) {
    throw differentIdentityError(existingAuth?.hostId, existingConfig.serverUrl, bootstrap);
  }
}

async function exchangeCredential(
  fetchFn: typeof fetch,
  serverUrl: string,
  headers: Record<string, string> | undefined,
  bootstrap: z.infer<typeof bootstrapPayloadSchema>,
): Promise<z.infer<typeof hostAuthSchema>> {
  const signal = AbortSignal.timeout(60_000);
  const fail = (detail: string) =>
    new Error(`Could not exchange machine enrollment credential: ${detail}`);

  let res: Response;
  try {
    res = await fetchFn(new URL("/internal/hosts/enroll", serverUrl), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${bootstrap.credential}`,
        ...headers,
      },
      body: JSON.stringify({
        hostId: bootstrap.hostId,
        hostName: hostname(),
      }),
      redirect: "error",
      signal,
    });
  } catch (err) {
    const rawCode = (err as { cause?: { code?: unknown } })?.cause?.code;
    const safeCode = NETWORK_ERROR_CODES.find((c) => c === rawCode);
    throw fail(
      signal.aborted
        ? "timed out after 60s"
        : `network error${safeCode ? ` (${safeCode})` : ""}`,
    );
  }

  if (res.status !== 201) {
    const body: unknown = await res.json().catch(() => null);
    const rawCode = (body as { code?: unknown } | null)?.code;
    const safeCode = HTTP_ENROLL_CODES.find((c) => c === rawCode);
    throw fail(`HTTP ${res.status}${safeCode ? ` (${safeCode})` : ""}`);
  }

  try {
    return hostAuthSchema.parse(await res.json());
  } catch {
    throw fail(
      signal.aborted ? "timed out after 60s" : "unexpected server response",
    );
  }
}

export async function enrollMachine(
  options: MachineEnrollmentOptions,
  runtime: {
    env?: NodeJS.ProcessEnv;
    fetchFn?: typeof fetch;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {},
): Promise<{ hostId: string }> {
  const env = runtime.env ?? process.env;
  if (!options.bootstrapFile) {
    throw new Error(
      "Specify --bootstrap-file (a private file, or /dev/stdin with the bundle piped in)",
    );
  }

  const rawBootstrap = await readFileIfPresent(options.bootstrapFile);
  if (rawBootstrap === null) {
    throw new Error("Bootstrap file was not found");
  }

  let bootstrap: z.infer<typeof bootstrapPayloadSchema>;
  try {
    bootstrap = bootstrapPayloadSchema.parse(JSON.parse(rawBootstrap));
  } catch {
    throw new Error("Invalid machine enrollment bootstrap");
  }

  const serverUrl = canonicalizeUrl(bootstrap.serverUrl);
  const dataDir = resolveEnrollmentDir(
    env,
    runtime.homeDir ?? homedir(),
    bootstrap.serverUrl,
    runtime.platform ?? process.platform,
  );

  const authPath = join(dataDir, "auth.json");
  const configPath = join(dataDir, "config.json");
  const hostIdPath = join(dataDir, "host-id");

  const existingAuthRaw = await readFileIfPresent(authPath);
  if (existingAuthRaw !== null) {
    let parsedAuth: z.infer<typeof hostAuthSchema>;
    let parsedConfig: z.infer<typeof hostConfigSchema>;
    try {
      parsedAuth = hostAuthSchema.parse(JSON.parse(existingAuthRaw));
      parsedConfig = hostConfigSchema.parse(
        JSON.parse((await readFileIfPresent(configPath)) ?? "{}"),
      );
    } catch {
      throw new Error("Invalid persisted machine identity");
    }
    const persistedHostId = (await readFileIfPresent(hostIdPath))?.trim();
    assertConsistentIdentity(
      bootstrap,
      serverUrl,
      persistedHostId,
      parsedConfig,
      parsedAuth,
    );
    if (!parsedConfig.serverUrl) {
      throw new Error("Persisted machine server identity is missing");
    }
    return { hostId: parsedAuth.hostId };
  }

  await mkdir(dataDir, { recursive: true, mode: 0o700 });

  let existingConfig: z.infer<typeof hostConfigSchema>;
  let raceAuth: z.infer<typeof hostAuthSchema> | null;
  try {
    existingConfig = hostConfigSchema.parse(
      JSON.parse((await readFileIfPresent(configPath)) ?? "{}"),
    );
    const raceAuthRaw = await readFileIfPresent(authPath);
    raceAuth =
      raceAuthRaw === null ? null : hostAuthSchema.parse(JSON.parse(raceAuthRaw));
  } catch {
    throw new Error("Invalid persisted machine identity");
  }
  const persistedHostId = (await readFileIfPresent(hostIdPath))?.trim();
  assertConsistentIdentity(
    bootstrap,
    serverUrl,
    persistedHostId,
    existingConfig,
    raceAuth ?? undefined,
  );
  if (raceAuth) {
    if (!existingConfig.serverUrl) {
      throw new Error("Persisted machine server identity is missing");
    }
    await ensureHostRuntimeReady(dataDir);
    return { hostId: raceAuth.hostId };
  }

  const insecure = !isSecureOrLoopbackUrl(serverUrl);
  if (
    insecure &&
    env.ROOM_ALLOW_INSECURE_SERVER_URL !== "1" &&
    env.BB_ALLOW_INSECURE_SERVER_URL !== "1"
  ) {
    throw new Error(
      `Refusing to send this machine's enrollment credential to ${serverUrl} over plain HTTP. Use an https:// server address, or, on a network you trust, set ROOM_ALLOW_INSECURE_SERVER_URL=1.`,
    );
  }
  if (bootstrap.expiresAt <= Date.now()) {
    throw new Error("Machine enrollment bootstrap has expired");
  }

  const savedConfig = await mutateManagedJsonFile({
    path: configPath,
    read: async () =>
      hostConfigSchema.parse(
        JSON.parse((await readFileIfPresent(configPath)) ?? "{}"),
      ),
    mutate: (current) => {
      if (current.serverUrl && canonicalizeUrl(current.serverUrl) !== serverUrl) {
        throw new Error("Refusing to overwrite a different machine identity");
      }
      return { ...current, serverUrl, serverHeaders: bootstrap.headers };
    },
  });

  if (insecure) {
    const envPath = join(dataDir, "env.json");
    await mutateManagedJsonFile<{ env?: Record<string, string> }>({
      path: envPath,
      read: async () => JSON.parse((await readFileIfPresent(envPath)) ?? "{}"),
      mutate: (current) => ({
        ...current,
        env: { ...current.env, ROOM_ALLOW_INSECURE_SERVER_URL: "1" },
      }),
    });
  }

  await writeAtomicPrivate(hostIdPath, `${bootstrap.hostId}\n`);
  await ensureHostRuntimeReady(dataDir);

  const enrolled = await exchangeCredential(
    runtime.fetchFn ?? fetch,
    serverUrl,
    savedConfig.serverHeaders,
    bootstrap,
  );
  if (enrolled.hostId !== bootstrap.hostId) {
    throw new Error("Enrollment returned a different machine identity");
  }

  await writeAtomicPrivate(authPath, `${JSON.stringify(enrolled)}\n`);
  return { hostId: enrolled.hostId };
}
