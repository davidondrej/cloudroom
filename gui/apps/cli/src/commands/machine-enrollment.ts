import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
  access,
} from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createServer } from "node:net";
import { isSecureOrLoopbackUrl } from "@cloudroom/config/loopback";
import { mutateManagedJsonFile } from "@cloudroom/config/managed-json-file";
import { z } from "zod";

const serverUrlSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  });
const bootstrapSchema = z.strictObject({
  hostId: z.string().min(1),
  serverUrl: serverUrlSchema,
  headers: z.record(z.string(), z.string()).optional(),
  credential: z.string().min(1),
  expiresAt: z.number().finite().positive(),
});
const configSchema = z.looseObject({
  serverUrl: serverUrlSchema.optional(),
  serverHeaders: z.record(z.string(), z.string()).optional(),
});
const authSchema = z.object({
  hostId: z.string().min(1),
  hostKey: z.string().trim().min(1),
});

function normalizeUrl(value: string): string {
  const url = new URL(value);
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url.href.replace(/\/+$/u, "");
}

// Same server, other host with valid saved auth: usually an earlier manual
// install (#1027). Name it and a copyable uninstall in the manual command's
// shape; never reuse or delete its keys here.
function differentIdentity(
  existingHostId: string | undefined,
  savedServerUrl: string | undefined,
  bootstrap: { hostId: string; serverUrl: string },
): Error {
  const serverUrl = normalizeUrl(bootstrap.serverUrl);
  if (
    !existingHostId ||
    existingHostId === bootstrap.hostId ||
    !savedServerUrl ||
    normalizeUrl(savedServerUrl) !== serverUrl
  )
    return new Error("Refusing to overwrite a different machine identity");
  const quote = (value: string) =>
    "'" + value.replaceAll("'", "'\"'\"'") + "'";
  const installerUrl = new URL("/install.sh", bootstrap.serverUrl).href;
  return new Error(
    `Refusing to overwrite a different machine identity: this computer is already machine ${existingHostId} on ${serverUrl}. Remove ${existingHostId} in Settings → Machines, then run this here and try again: curl -q -fsSg ${quote(installerUrl)} | sh -s -- --uninstall --host-id ${quote(existingHostId)}`,
  );
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return null;
    throw new Error("Could not read machine identity state");
  }
}

async function atomicWrite(path: string, value: string): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function reservePort(dataDir: string): Promise<void> {
  const path = join(dataDir, "host-daemon-port");
  if ((await readOptional(path)) !== null) return;
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("Could not choose a machine daemon port");
    await atomicWrite(path, `${address.port}\n`);
  } finally {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export interface MachineEnrollmentOptions {
  bootstrapFile?: string;
}

export async function enrollMachine(
  options: MachineEnrollmentOptions,
  runtime: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    fetchFn?: typeof fetch;
    platform?: NodeJS.Platform;
  } = {},
): Promise<{ hostId: string }> {
  const env = runtime.env ?? process.env;
  if (!options.bootstrapFile)
    throw new Error(
      "Specify --bootstrap-file (a private file, or /dev/stdin with the bundle piped in)",
    );
  const input = await readOptional(options.bootstrapFile);
  if (input === null) throw new Error("Bootstrap file was not found");
  let bootstrap: z.infer<typeof bootstrapSchema>;
  try {
    bootstrap = bootstrapSchema.parse(JSON.parse(input));
  } catch {
    throw new Error("Invalid machine enrollment bootstrap");
  }
  const home = runtime.homeDir ?? homedir();
  const serverUrl = normalizeUrl(bootstrap.serverUrl);
  const dataDir = resolve(
    env.ROOM_DATA_DIR ??
      join(
        home,
        ".bb-machines",
        new URL(bootstrap.serverUrl).host.replace(/[^a-zA-Z0-9.-]/gu, "-"),
      ),
  );
  if (dataDir === resolve(home, ".bb"))
    throw new Error(
      "Machine enrollment cannot use the default BB data directory",
    );
  if (
    (runtime.platform ?? process.platform) === "darwin" &&
    dirname(dataDir) !== resolve(home, ".bb-machines")
  )
    throw new Error(
      "On macOS, machine enrollment needs a data directory inside ~/.bb-machines, where Read-only Mac access hides its keys",
    );
  const existingAuth = await readOptional(join(dataDir, "auth.json"));
  if (existingAuth !== null) {
    let auth: z.infer<typeof authSchema>;
    let config: z.infer<typeof configSchema>;
    try {
      auth = authSchema.parse(JSON.parse(existingAuth));
      config = configSchema.parse(
        JSON.parse((await readOptional(join(dataDir, "config.json"))) ?? "{}"),
      );
    } catch {
      throw new Error("Invalid persisted machine identity");
    }
    const persistedId = (await readOptional(join(dataDir, "host-id")))?.trim();
    if (
      auth.hostId !== bootstrap.hostId ||
      (persistedId && persistedId !== bootstrap.hostId) ||
      (config.serverUrl && normalizeUrl(config.serverUrl) !== serverUrl)
    )
      throw differentIdentity(auth.hostId, config.serverUrl, bootstrap);
    if (!config.serverUrl)
      throw new Error("Persisted machine server identity is missing");
    return { hostId: auth.hostId };
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  let config: z.infer<typeof configSchema>;
  let auth: z.infer<typeof authSchema> | null;
  try {
    config = configSchema.parse(
      JSON.parse((await readOptional(join(dataDir, "config.json"))) ?? "{}"),
    );
    const rawAuth = await readOptional(join(dataDir, "auth.json"));
    auth = rawAuth === null ? null : authSchema.parse(JSON.parse(rawAuth));
  } catch {
    throw new Error("Invalid persisted machine identity");
  }
  const persistedId = (await readOptional(join(dataDir, "host-id")))?.trim();
  if (
    (auth && auth.hostId !== bootstrap.hostId) ||
    (persistedId && persistedId !== bootstrap.hostId) ||
    (config.serverUrl && normalizeUrl(config.serverUrl) !== serverUrl)
  )
    throw differentIdentity(auth?.hostId, config.serverUrl, bootstrap);
  async function prepareRuntime(): Promise<void> {
    const launcher = join(dataDir, "npm", "bin", "bb-app");
    await access(launcher).catch(() => {
      throw new Error(
        `Cloudroom's host package is missing at ${launcher}. Rerun the machine installer.`,
      );
    });
    await reservePort(dataDir);
  }
  if (auth) {
    if (!config.serverUrl)
      throw new Error("Persisted machine server identity is missing");
    await prepareRuntime();
    return { hostId: auth.hostId };
  }
  const insecure = !isSecureOrLoopbackUrl(serverUrl);
  if (insecure && env.BB_ALLOW_INSECURE_SERVER_URL !== "1")
    throw new Error(
      `Refusing to send this machine's enrollment credential to ${serverUrl} over plain HTTP. Use an https:// server address, or, on a network you trust, set BB_ALLOW_INSECURE_SERVER_URL=1.`,
    );
  if (bootstrap.expiresAt <= Date.now())
    throw new Error("Machine enrollment bootstrap has expired");
  const fetchFn = runtime.fetchFn ?? fetch;
  const signal = AbortSignal.timeout(60_000);
  const configPath = join(dataDir, "config.json");
  config = await mutateManagedJsonFile({
    path: configPath,
    read: async () =>
      configSchema.parse(JSON.parse((await readOptional(configPath)) ?? "{}")),
    mutate: (current) => {
      if (current.serverUrl && normalizeUrl(current.serverUrl) !== serverUrl) {
        throw new Error("Refusing to overwrite a different machine identity");
      }
      return { ...current, serverUrl, serverHeaders: bootstrap.headers };
    },
  });
  if (insecure) {
    // The installed service reads env.json, so its daemon keeps the opt-in.
    const envPath = join(dataDir, "env.json");
    await mutateManagedJsonFile<{ env?: Record<string, string> }>({
      path: envPath,
      read: async () => JSON.parse((await readOptional(envPath)) ?? "{}"),
      mutate: (current) => ({
        ...current,
        env: { ...current.env, BB_ALLOW_INSECURE_SERVER_URL: "1" },
      }),
    });
  }
  await atomicWrite(join(dataDir, "host-id"), `${bootstrap.hostId}\n`);
  await prepareRuntime();
  // Name only safe facts: status, a code our enroll route returns, or a system
  // error code. Never bodies, headers, credentials, or error messages.
  const knownCodes = [
    "unauthorized",
    "connect_machine_id_mismatch",
    "caller_proof_required",
    "invalid_request",
  ];
  const failed = (reason: string) =>
    new Error(`Could not exchange machine enrollment credential: ${reason}`);
  let response: Response;
  try {
    response = await fetchFn(
      new URL("/internal/hosts/enroll", serverUrl),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bootstrap.credential}`,
          ...config.serverHeaders,
        },
        body: JSON.stringify({
          hostId: bootstrap.hostId,
          hostName: hostname(),
        }),
        redirect: "error",
        signal,
      },
    );
  } catch (error) {
    // Common OS, TLS and Undici failures; print our own constant, never theirs.
    const code = [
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
    ].find(
      (known) =>
        known === (error as { cause?: { code?: unknown } })?.cause?.code,
    );
    throw failed(
      signal.aborted
        ? "timed out after 60s"
        : `network error${code ? ` (${code})` : ""}`,
    );
  }
  if (response.status !== 201) {
    const body: unknown = await response.json().catch(() => null);
    // Print our own constant, never the server's string.
    const code = knownCodes.find(
      (known) => known === (body as { code?: unknown } | null)?.code,
    );
    throw failed(`HTTP ${response.status}${code ? ` (${code})` : ""}`);
  }
  let enrolled: z.infer<typeof authSchema>;
  try {
    enrolled = authSchema.parse(await response.json());
  } catch {
    throw failed(
      signal.aborted ? "timed out after 60s" : "unexpected server response",
    );
  }
  if (enrolled.hostId !== bootstrap.hostId)
    throw new Error("Enrollment returned a different machine identity");
  await atomicWrite(
    join(dataDir, "auth.json"),
    `${JSON.stringify(enrolled)}\n`,
  );
  return { hostId: enrolled.hostId };
}
