// sandbox-host's HTTP server: the website's /api/desktop/* API for the family's users, plus the sign-in page.
import { existsSync, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { BlockList, isIPv4, type AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { handleAdmin, handleInvite } from "./admin/routes.js";
import { Sessions } from "./admin/session.js";
import { SignInCodes, vmTokenMatches } from "./auth.js";
import { Capacity } from "./capacity.js";
import type { Config } from "./config.js";
import { CONFIG_LIMIT, ConfigStore, Gate } from "./config-sync.js";
import { readConfigTar } from "./config-tar.js";
import type { Host } from "./context.js";
import { DockerDriver } from "./driver/docker.js";
import { BlockLog } from "./egress/blocked.js";
import { Policy } from "./egress/policy.js";
import { EgressProxy } from "./egress/proxy.js";
import type { Driver } from "./driver/index.js";
import { Invites } from "./invites.js";
import { Lifecycle } from "./lifecycle.js";
import { LoginStore } from "./logins.js";
import { Sandboxes } from "./sandboxes.js";
import { Users } from "./users.js";
import { handleConfig } from "./contract/config.js";
import { handleLogins } from "./contract/logins.js";
import { handleSandboxes } from "./contract/sandboxes.js";
import { STUBS, VM_TOKEN_PATHS } from "./contract/stubs.js";
import { desktop, redeem, signOut } from "./desktop.js";
import { HttpError, readBuffer, readJson, sendJson } from "./http.js";
import {
  proxyRequest,
  proxyUpgrade,
  sandboxFor,
  UNKNOWN_SANDBOX,
} from "./proxy.js";

/** Login uploads carry whole auth files; 1 MiB is ample. */
const MAX_BODY = 1024 * 1024;
const PREFIX = "/api/desktop/";
/** Kata starts each sandbox as a VM through KVM. */
export const KVM_DEVICE = "/dev/kvm";

export type RunningServer = {
  host: Host;
  port: number;
  close(): Promise<void>;
};

/** Per-request log fields. Never bodies, headers, or tokens. */
type Log = { path: string; action?: string; thread?: string; user?: string };

/** An invite or upload link carries its token in the path, and logs never hold tokens. */
const redactPath = (path: string) =>
  path.replace(/^(\/(?:invite|upload)\/).*/, "$1<token>");

function health(host: Host): unknown {
  return {
    ok: true,
    mode: host.config.mode,
    driver: host.config.driver,
    runtime: host.config.driver === "kata" ? host.config.kataRuntime : "runc",
    kvm: existsSync(KVM_DEVICE),
  };
}

async function route(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  log: Log,
): Promise<void> {
  const url = new URL(request.url ?? "/", "http://sandbox-host");
  log.path = redactPath(url.pathname);
  if (request.method === "GET" && url.pathname === "/health") {
    return sendJson(response, 200, health(host));
  }
  if (await handleAdmin(host, request, response, url)) return;
  if (url.pathname.startsWith("/invite/")) {
    return handleInvite(host, request, response, url);
  }
  if (url.pathname === "/desktop") {
    return desktop(host, request, response, url);
  }
  const upload = /^\/upload\/([a-f0-9]{64})$/.exec(url.pathname)?.[1];
  if (request.method === "PUT" && upload) {
    return acceptConfig(host, request, response, upload);
  }
  if (request.method !== "POST" || !url.pathname.startsWith(PREFIX)) {
    throw new HttpError(404, "Not found");
  }
  const path = url.pathname.slice(PREFIX.length);
  if (path === "redeem") {
    return sendJson(
      response,
      200,
      redeem(host, await readJson(request, MAX_BODY)),
    );
  }
  const user = host.users.authenticate(request.headers.authorization);
  const vmCaller =
    !user &&
    VM_TOKEN_PATHS.has(path) &&
    host.config.vm &&
    vmTokenMatches(
      request.headers.authorization,
      host.users.owner().id,
      host.config.vm.token,
    );
  if (!user && !vmCaller) {
    throw new HttpError(401, "Signed out", "desktop_signed_out");
  }
  if (user) log.user = user.id;
  const input = await readJson(request, MAX_BODY);
  const action = typeof input.action === "string" ? input.action : undefined;
  if (action) log.action = action;
  // A thread id is not a secret, and it ties a wake, sleep or archive to its sandbox in the log.
  if (
    path === "sandboxes" &&
    typeof input.thread === "string" &&
    /^[A-Za-z0-9_-]{1,100}$/.test(input.thread)
  ) {
    log.thread = input.thread;
  }
  const stub = Object.hasOwn(STUBS, path) ? STUBS[path] : undefined;
  // The VM token opens only the stubs.
  if (!user) {
    if (stub) return sendJson(response, 200, stub(action, input));
    throw new HttpError(401, "Signed out", "desktop_signed_out");
  }
  if (path === "sign-out") {
    return sendJson(response, 200, await signOut(host, user));
  }
  if (path === "sandboxes") {
    return sendJson(
      response,
      200,
      await handleSandboxes(host, user, action ?? "", input),
    );
  }
  if (path === "logins") {
    return sendJson(response, 200, await handleLogins(host, user, input));
  }
  if (path === "config") {
    return sendJson(response, 200, await handleConfig(host, user, input));
  }
  if (stub) return sendJson(response, 200, stub(action, input));
  throw new HttpError(404, "Not supported by sandbox-host", "not_supported");
}

const UPLOAD_DEADLINE_MS = 2 * 60 * 1000;
const uploads = new Gate(2);

/** PUT /upload/<token>: the app's skills tarball. The link is the credential (the app sends no header): single use. */
async function acceptConfig(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
): Promise<void> {
  const userId = host.configs.takeUpload(token);
  if (!userId) throw new HttpError(404, "Not found");
  // A few at a time: each holds up to 45 MiB and unpacks up to 200 MiB. A slow sender loses its turn.
  await uploads.run(async () => {
    const body = await Promise.race([
      readBuffer(request, CONFIG_LIMIT),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new HttpError(408, "The upload took too long.")),
          UPLOAD_DEADLINE_MS,
        ).unref(),
      ),
    ]);
    const entries = readConfigTar(body);
    await host.configs.save(userId, body, entries);
    sendJson(response, 200, {});
  });
}

function parseListen(listen: string): { host: string; port: number } {
  const at = listen.lastIndexOf(":");
  return { host: listen.slice(0, at), port: Number(listen.slice(at + 1)) };
}

/** `driver` and `readyTimeoutMs` are for tests. */
export async function startServer(
  config: Config,
  options: { driver?: Driver; readyTimeoutMs?: number } = {},
): Promise<RunningServer> {
  config.shares.forEach((share, i) => {
    if (!statSync(share.hostPath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`config.shares[${i}].hostPath: not a folder`);
    }
  });
  const driver =
    options.driver ??
    new DockerDriver({ name: config.driver, fallbackDiskPath: config.dataDir });
  const users = new Users(config);
  await users.load();
  const invites = new Invites(config.dataDir);
  await invites.load();
  const logins = new LoginStore(config.dataDir);
  await logins.load(users.owner().id);
  const configs = new ConfigStore(config.dataDir);
  const sandboxes = new Sandboxes(config, driver, {
    logins,
    configs,
    ...(options.readyTimeoutMs
      ? { readyTimeoutMs: options.readyTimeoutMs }
      : {}),
  });
  // In vm mode no thread gets a sandbox, so the image is not downloaded and Docker is not needed.
  if (config.mode === "sandboxes") await sandboxes.init(users.owner().id);
  else await sandboxes.load(users.owner().id);
  const policy = new Policy(config.dataDir);
  await policy.load();
  const blocked = new BlockLog();
  // The only way out of a sandbox on the isolated network: a proxy on its gateway, judging by who the source is.
  let egress: EgressProxy | null = null;
  if (config.network && sandboxes.networkGateway) {
    egress = new EgressProxy(
      (ip) => {
        const record = sandboxes
          .awakeRecords()
          .find((each) => each.address === ip);
        return (record && users.byId(record.owner)) ?? null;
      },
      policy,
      blocked,
    );
    await egress.listen(sandboxes.networkGateway, config.network.egressPort);
  }
  const lifecycle = new Lifecycle(config, sandboxes, driver);
  const capacity = new Capacity(config, sandboxes, lifecycle);
  sandboxes.admit = (user, key) => capacity.admit(user, key);
  const host: Host = {
    config,
    users,
    codes: new SignInCodes(),
    sessions: new Sessions(),
    invites,
    sandboxes,
    logins,
    lifecycle,
    capacity,
    configs,
    driver,
    policy,
    blocked,
  };
  host.lifecycle.start();
  const server = createServer((request, response) => {
    const target = sandboxFor(
      request.headers.host,
      sandboxes,
      config.sandboxDomain,
    );
    // Sandbox traffic is the user's own: it is not logged, and Core checks its Bearer token.
    if (target.kind === "sandbox") {
      return proxyRequest(request, response, target.record);
    }
    const started = Date.now();
    // Never the query: it can carry tokens.
    const log: Log = {
      path: redactPath((request.url ?? "/").split("?")[0] ?? "/"),
    };
    (target.kind === "unknown"
      ? Promise.reject(new HttpError(404, UNKNOWN_SANDBOX))
      : route(host, request, response, log)
    )
      .catch((error: unknown) => {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) {
          console.error(JSON.stringify({ error: String(error), ...log }));
        }
        sendJson(response, status, {
          error: error instanceof HttpError ? error.message : "Internal error",
          ...(error instanceof HttpError && error.code
            ? { code: error.code }
            : {}),
        });
      })
      .finally(() => {
        console.log(
          JSON.stringify({
            method: request.method,
            ...log,
            status: response.statusCode,
            ms: Date.now() - started,
          }),
        );
      });
  });
  // Upgraded sockets leave the HTTP server's own tracking; close() ends them here.
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head) => {
    upgraded.add(socket);
    socket.on("close", () => upgraded.delete(socket));
    const target = sandboxFor(
      request.headers.host,
      sandboxes,
      config.sandboxDomain,
    );
    if (target.kind === "sandbox") {
      proxyUpgrade(request, socket, head, target.record);
    } else {
      socket.destroy();
    }
  });
  // Sandboxes reach the gateway, which is this machine: only the egress proxy is theirs to use.
  if (config.network) {
    const sandboxNet = fromSubnet(config.network.subnet);
    server.on("connection", (socket) => {
      if (inSubnet(sandboxNet, socket.remoteAddress)) socket.destroy();
    });
  }
  // SSE streams and terminals stay open for hours; a slow header still times out.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  const { host: address, port } = parseListen(config.listen);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, address, () => resolve());
  });
  return {
    host,
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve) => {
        host.lifecycle.stop();
        void egress?.close();
        server.closeAllConnections();
        for (const socket of upgraded) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/** The addresses of a CIDR like `172.30.0.0/24`. */
export function fromSubnet(subnet: string): BlockList {
  const [address = "", bits = ""] = subnet.split("/");
  const list = new BlockList();
  list.addSubnet(address, Number(bits), "ipv4");
  return list;
}

/** True when `address` (IPv4, or IPv4-mapped IPv6) is inside `list`. */
export function inSubnet(
  list: BlockList,
  address: string | undefined,
): boolean {
  if (!address) return false;
  const plain = address.startsWith("::ffff:") ? address.slice(7) : address;
  return isIPv4(plain) && list.check(plain, "ipv4");
}
