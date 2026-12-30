import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import {
  CALLER_PROOF_REQUIRED_MESSAGE,
  CALLER_PROOF_STATUS_HEADER,
  CALLER_TOKEN_HEADER,
  createCallerProofIssuer,
  DAEMON_CALLER_PROOF_PATH,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
  type CallerPeer,
} from "@cloudroom/config/caller-proof";
import { serve } from "@hono/node-server";
import {
  buildLocalAppOrigins,
  type BuildLocalAppOriginsArgs,
} from "@cloudroom/config/local-app-origins";
import { isLoopbackHostname } from "@cloudroom/config/loopback";
import {
  formatClientConfigPath,
  normalizeClientServerOrigin,
  parseClientConfig,
  resolveClientSshAuthority,
  type ClientConfig,
} from "@cloudroom/config/client-config";
import { assignIfDefined } from "@cloudroom/config/objects";
import {
  healthResponseSchema,
  HOST_DAEMON_PROTOCOL_VERSION,
  openInTargetRequestSchema,
  typedRoutes,
  workspaceOpenTargetsQuerySchema,
  type HostDaemonLocalSchema,
  type OpenInTargetRequest,
  type WorkspaceOpenTarget,
  type WorkspaceOpenTargetsQuery,
} from "@cloudroom/host-daemon-contract";
import {
  createWorkspaceOpenTargetRuntime,
  listWorkspaceOpenTargetsWithRuntime,
  openPathInTargetWithRuntime,
  type OpenPathInTargetArgs,
  WorkspaceOpenTargetError,
} from "@cloudroom/local-open-targets";
import { resolvePortableCommand } from "@cloudroom/process-utils";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { BROWSER_HARNESS_DAEMON_ENV } from "./browser-harness-windows.js";
import { isFsErrorWithCode } from "./fs-errors.js";
import type { HostDaemonLocalApiConfig } from "./local-api-config.js";
import { resolveHostPlatform } from "./host-platform.js";
import { userExecutableProcessOptions } from "./user-executable-env.js";

type WorkspaceOpenTargetListHandler = (
  query: WorkspaceOpenTargetsQuery,
) => Promise<WorkspaceOpenTarget[]>;
type OpenInTargetHandler = (request: OpenPathInTargetArgs) => Promise<void>;

interface StartLocalApiServerOptions {
  dataDir: string;
  hostId: string;
  localApiConfig: HostDaemonLocalApiConfig;
  serverUrl: string;
  serverPort: number;
  devAppPort?: number;
  appUrl?: string;
  getConnected: () => boolean;
  listWorkspaceOpenTargets?: WorkspaceOpenTargetListHandler;
  openInTarget?: OpenInTargetHandler;
  shellEnv?: () => NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface LocalApiServer {
  bindHost: string;
  port: number;
  close(): Promise<void>;
}

interface ClientConfigLoader {
  load(): Promise<ClientConfig>;
}

interface ResolveOpenPathInTargetArgs {
  configLoader: ClientConfigLoader;
  request: OpenInTargetRequest;
}

const browserHarnessDaemonRequestSchema = z.object({
  python: z.string().refine((value) => path.isAbsolute(value)),
  env: z.record(z.string(), z.string()),
});

const CLIENT_CONFIG_CACHE_TTL_MS = 1_000;
const EMPTY_CLIENT_CONFIG: ClientConfig = { servers: {} };

function isSelfEvidentLocalHostname(hostname: string): boolean {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    return true;
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return true;
  }
  return /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname);
}

function createClientConfigLoader(
  dataDir: string | undefined,
  nowMs: () => number = Date.now,
): ClientConfigLoader {
  let cache: {
    expiresAtMs: number;
    promise: Promise<ClientConfig>;
  } | null = null;

  return {
    async load(): Promise<ClientConfig> {
      if (dataDir === undefined) {
        return EMPTY_CLIENT_CONFIG;
      }
      const now = nowMs();
      if (cache !== null && cache.expiresAtMs > now) {
        return cache.promise;
      }
      cache = {
        expiresAtMs: now + CLIENT_CONFIG_CACHE_TTL_MS,
        promise: readClientConfig(dataDir),
      };
      return cache.promise;
    },
  };
}

async function readClientConfig(dataDir: string): Promise<ClientConfig> {
  try {
    return parseClientConfig(
      JSON.parse(await fs.readFile(formatClientConfigPath(dataDir), "utf8")),
    );
  } catch (error) {
    if (!isFsErrorWithCode(error, "ENOENT")) {
      throw error;
    }
    return EMPTY_CLIENT_CONFIG;
  }
}

async function isConfiguredClientOrigin(
  origin: string,
  configLoader: ClientConfigLoader,
): Promise<boolean> {
  try {
    const serverOrigin = normalizeClientServerOrigin(origin);
    const config = await configLoader.load();
    return config.servers[serverOrigin] !== undefined;
  } catch {
    return false;
  }
}

async function resolveOpenPathInTargetArgs({
  configLoader,
  request,
}: ResolveOpenPathInTargetArgs): Promise<OpenPathInTargetArgs> {
  if (request.context.kind === "local") {
    return {
      columnNumber: request.columnNumber,
      context: { kind: "local" },
      lineNumber: request.lineNumber,
      path: request.path,
      targetId: request.targetId,
    };
  }

  const serverOrigin = normalizeClientServerOrigin(
    request.context.serverOrigin,
  );
  const config = await configLoader.load();
  const sshAuthority = resolveClientSshAuthority(config, {
    serverOrigin,
    hostId: request.context.hostId,
  });
  if (sshAuthority === null) {
    throw new WorkspaceOpenTargetError({
      code: "remote_mapping_missing",
      message: `No SSH target configured for host ${request.context.hostId} on ${serverOrigin}. Add it to client.json in the data folder: {"servers": {"${serverOrigin}": {"hosts": {"${request.context.hostId}": {"sshAuthority": "<ssh-target>"}}}}}`,
    });
  }

  return {
    columnNumber: request.columnNumber,
    context: {
      kind: "remote-ssh",
      sshAuthority,
    },
    lineNumber: request.lineNumber,
    path: request.path,
    targetId: request.targetId,
  };
}

function workspaceOpenTargetRuntime(options: StartLocalApiServerOptions) {
  return createWorkspaceOpenTargetRuntime({
    ...userExecutableProcessOptions(options.shellEnv?.() ?? {}),
  });
}

export async function startLocalApiServer(
  options: StartLocalApiServerOptions,
): Promise<LocalApiServer> {
  const app = new Hono();
  const callerProofs = await createCallerProofIssuer({
    dataDir: options.dataDir,
  });
  // First, so every reply is signed, like the server's (signServerProof): the desktop app trusts a helper port, and
  // writes a caller proof for it, only when it answers for that port with this data folder's key (#4455).
  app.use("*", async (c, next) => {
    await next();
    const env = c.env as { incoming?: { socket?: CallerPeer } } | undefined;
    const proof = callerProofs.serverProof(
      c.req.header(SERVER_CHALLENGE_HEADER),
      env?.incoming?.socket,
    );
    if (proof === null) return;
    try {
      c.header(SERVER_PROOF_HEADER, proof);
    } catch {
      // A reply whose headers can't change goes out unsigned; the app drops it.
    }
  });
  const clientConfigLoader = createClientConfigLoader(options.dataDir);
  const originArgs: BuildLocalAppOriginsArgs = {
    serverPort: options.serverPort,
  };
  assignIfDefined({
    key: "appUrl",
    target: originArgs,
    value: options.appUrl,
  });
  assignIfDefined({
    key: "devAppPort",
    target: originArgs,
    value: options.devAppPort,
  });
  const allowedCorsOrigins = new Set<string>(buildLocalAppOrigins(originArgs));
  try {
    allowedCorsOrigins.add(new URL(options.serverUrl).origin);
  } catch {}
  const isAllowedAppOrigin = async (
    origin: string,
    requestUrl: string,
  ): Promise<boolean> => {
    if (
      allowedCorsOrigins.has(origin) ||
      (await isConfiguredClientOrigin(origin, clientConfigLoader))
    ) {
      return true;
    }
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      return false;
    }
    return (
      isSelfEvidentLocalHostname(originUrl.hostname) &&
      origin === new URL(requestUrl).origin
    );
  };

  app.use("*", async (c, next) => {
    const hostname = c.req.header("host")?.toLowerCase().replace(/:\d+$/u, "");
    if (
      !hostname ||
      (!isLoopbackHostname(hostname) && !hostname.endsWith(".localhost"))
    ) {
      return c.json({ error: "Expected a local Host header" }, 403);
    }
    await next();
  });
  app.use(
    "*",
    cors({
      origin: async (origin, context) =>
        (await isAllowedAppOrigin(origin, context.req.url)) ? origin : null,
    }),
  );

  app.get(options.localApiConfig.healthPath, (c) =>
    c.text(healthResponseSchema.parse(options.localApiConfig.healthValue)),
  );
  app.use("*", async (c, next) => {
    const origin = c.req.header("origin");
    if (
      origin !== undefined &&
      !(await isAllowedAppOrigin(origin, c.req.url))
    ) {
      return c.json(
        { error: `origin "${origin}" is not a local Cloudroom app origin` },
        403,
      );
    }
    await next();
  });

  app.post(DAEMON_CALLER_PROOF_PATH, (c) => c.json(callerProofs.start()));
  app.post(`${DAEMON_CALLER_PROOF_PATH}/:id`, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const claim =
      typeof body === "object" && body !== null
        ? (body as { claim?: unknown }).claim
        : undefined;
    const token =
      typeof claim === "string"
        ? await callerProofs.finish(c.req.param("id"), claim)
        : null;
    return token === null
      ? c.json({ error: "Caller proof failed" }, 403)
      : c.json({ token });
  });
  const requireCallerProof: MiddlewareHandler = async (c, next) => {
    const token = c.req.header(CALLER_TOKEN_HEADER);
    if (!callerProofs.verify(token)) {
      return c.json({ message: CALLER_PROOF_REQUIRED_MESSAGE }, 401, {
        [CALLER_PROOF_STATUS_HEADER]:
          token === undefined ? "required" : "invalid",
      });
    }
    await next();
  };
  app.use("/open-in-target", requireCallerProof);
  const platform = resolveHostPlatform(options.platform);
  // Only Windows needs it, and only browser-harness calls it: urllib sends no Origin, a browser page always does.
  app.use("/browser-harness/daemon", async (c, next) => {
    if (platform !== "win32") return c.notFound();
    if (c.req.header("origin") !== undefined) {
      return c.json({ error: "Not from a browser" }, 403);
    }
    await next();
  });
  app.use("/browser-harness/daemon", requireCallerProof);

  // Windows (#3134): Antigravity runs each command in a Job Object that ends every process the command started, so
  // browser-harness's daemon, and the Chrome connection the user allowed, died after each call. The launcher asks here
  // instead. Only a python.exe inside the data folder's browser-harness install runs. Not detached, so on Windows the
  // daemon ends with this host daemon, or sooner when the launcher stops it after 2 idle hours.
  app.post("/browser-harness/daemon", async (c) => {
    const body = browserHarnessDaemonRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    // The real file, so a link named python.exe in there can't point anywhere else.
    const [home, real] = body.success
      ? await Promise.all(
          [path.join(options.dataDir, "browser-harness"), body.data.python].map(
            (file) => fs.realpath(file).catch(() => null),
          ),
        )
      : [];
    const inside = home && real && path.relative(home, real);
    if (
      !body.success ||
      !inside ||
      ![body.data.python, inside].every(
        (file) => path.basename(file).toLowerCase() === "python.exe",
      ) ||
      inside.split(path.sep)[0] === ".." ||
      path.isAbsolute(inside)
    ) {
      return c.json({ error: "Not browser-harness's own Python" }, 400);
    }
    // This daemon's env, with browser-harness's own keys only from the request: a caller's PYTHONPATH, LD_PRELOAD or
    // PATH never reach the new process, and -I ignores Python's own env vars, the script folder and user site.
    const own = (key: string) =>
      /^(BU|BH)_/i.test(key) ||
      BROWSER_HARNESS_DAEMON_ENV.has(key.toUpperCase());
    const env = Object.fromEntries([
      ...Object.entries(process.env).filter(([key]) => !own(key)),
      ...Object.entries(body.data.env).filter(([key]) =>
        BROWSER_HARNESS_DAEMON_ENV.has(key.toUpperCase()),
      ),
    ]);
    const args = ["-I", "-X", "utf8", "-m", "browser_harness.daemon"];
    const daemon = spawn(body.data.python, args, {
      env,
      // A daemon that dies at startup is retried by the launcher itself, so its stderr reaches the daemon's log.
      stdio: "ignore",
      windowsHide: true,
    });
    daemon.on("error", () => undefined); // A failed start has no pid, answered below.
    daemon.unref();
    return daemon.pid === undefined
      ? c.json({ error: "Could not start browser-harness's daemon" }, 500)
      : c.json({ pid: daemon.pid });
  });

  const { get, post } = typedRoutes<HostDaemonLocalSchema>(app);
  let gitFound = platform !== "win32";
  const gitMissing = () => {
    gitFound ||=
      resolvePortableCommand("git", {
        env: options.shellEnv?.() ?? process.env,
      }) !== undefined;
    return !gitFound;
  };

  get("/status", (c) =>
    c.json({
      hostId: options.hostId,
      connected: options.getConnected(),
      protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
      serverUrl: options.serverUrl,
      supportsNativeFolderPicker: platform === "darwin",
      platform,
      ...(gitMissing() ? { gitMissing: true } : {}),
    }),
  );

  get(
    "/workspace-open-targets",
    workspaceOpenTargetsQuerySchema,
    async (c, query) =>
      c.json({
        targets: await (
          options.listWorkspaceOpenTargets ??
          ((query) =>
            listWorkspaceOpenTargetsWithRuntime(
              workspaceOpenTargetRuntime(options),
              query,
            ))
        )(query),
      }),
  );

  post("/open-in-target", openInTargetRequestSchema, async (c, payload) => {
    try {
      await (
        options.openInTarget ??
        ((args) =>
          openPathInTargetWithRuntime(
            args,
            workspaceOpenTargetRuntime(options),
          ))
      )(
        await resolveOpenPathInTargetArgs({
          configLoader: clientConfigLoader,
          request: payload,
        }),
      );
    } catch (error) {
      if (error instanceof WorkspaceOpenTargetError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }

    return c.json({});
  });

  let boundServer: {
    server: ReturnType<typeof serve>;
    port: number;
  };
  try {
    boundServer = await new Promise<{
      server: ReturnType<typeof serve>;
      port: number;
    }>((resolve, reject) => {
      const s = serve(
        {
          fetch: app.fetch,
          port: options.localApiConfig.port,
          hostname: options.localApiConfig.bindHost,
        },
        (info) => resolve({ server: s, port: info.port }),
      );
      s.on("error", reject);
    });
  } catch (error) {
    if (isFsErrorWithCode(error, "EADDRINUSE")) {
      throw new Error(
        `Host daemon local API port ${options.localApiConfig.port} is already in use on ${options.localApiConfig.bindHost}. Choose another port with --host-daemon-port <port>.`,
        { cause: error },
      );
    }
    throw error;
  }

  const { server, port: boundPort } = boundServer;

  return {
    bindHost: options.localApiConfig.bindHost,
    port: boundPort,
    async close(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
    },
  };
}
