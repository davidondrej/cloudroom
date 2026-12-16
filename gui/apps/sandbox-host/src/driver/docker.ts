// Sandboxes as Docker containers, over the Docker Engine API on its socket. Adapted from gui/apps/vps/src/docker.ts.
// Core listens on 9840 inside each container, published on the host's loopback only.
import { request } from "node:http";
import { createServer } from "node:net";
import { statfs } from "node:fs/promises";
import type {
  CreateOpts,
  Driver,
  Endpoint,
  ExecResult,
  SandboxFile,
  Status,
} from "./index.js";

const LABEL = "cloudroom.sandbox";
const PORT_LABEL = "cloudroom.port";
/** The only images this driver ever removes: other versions of the sandbox image. */
const SANDBOX_REPOSITORY = "ghcr.io/cloudroom-dev/sandbox";
/** A sandbox image's disk use (0.1.157: about 9.4 GB), when none is here to measure. */
const IMAGE_BYTES = 9.4e9;
const CORE_PORT = "9840/tcp";
const CORE_PORT_NUMBER = 9840;
/** Docker's own networks: a sandbox on only one of these is reached through its published port. */
const BUILT_IN_NETWORKS = new Set(["bridge", "host", "none", "default"]);
const ICC = "com.docker.network.bridge.enable_icc";
const PORTS = { first: 20_000, last: 29_999 };
const NAME = /^room-[a-z0-9-]{1,57}$/;
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
const CONTAINER_ID = /^[a-f0-9]{64}$/;
const SHM_BYTES = 1024 ** 3;
// When the host runs out of memory, Linux kills agents' processes before other services.
const OOM_SCORE_ADJ = 500;
// Stops a runaway agent from exhausting the host's process table.
const PIDS_LIMIT = 8192;
// All sandboxes share this systemd slice, with Docker's systemd cgroup driver.
const SLICE = "cloudroom.slice";
/** Paths and owners go into shell commands; sandbox-host makes them, and these keep them quote-free. */
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_OWNER = /^[a-z0-9_-]+:[a-z0-9_-]+$/;
/** Base64 per exec argument, well under Linux's 128 KiB limit for one argument. */
const CHUNK_CHARS = 64 * 1024;

type Response = { status: number; body: Buffer };
type Container = {
  Id: string;
  Names: string[];
  State: string;
  Labels: Record<string, string>;
  Image: string;
  ImageID: string;
};
type Image = {
  Id: string;
  Created: number;
  RepoTags: string[] | null;
  RepoDigests: string[] | null;
  Size: number;
};

class TimeoutError extends Error {}

// Creates are one at a time across every driver in this process, so two never take the same port.
let creating: Promise<unknown> = Promise.resolve();

/** True when nothing on this host's loopback holds `port`. Docker only finds a taken port at start. */
function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

const PORT_TAKEN = /port is already allocated|address already in use/i;
/** Docker's zero time: the container was never started. */
const NEVER_STARTED = /^0001-01-01/;

export const named = (name: string) => {
  if (!NAME.test(name)) throw new Error("Invalid sandbox name");
  return name;
};

const json = <T>(response: Response) =>
  JSON.parse(response.body.toString()) as T;

/** Docker frames non-TTY output: 1 byte stream, 3 zero bytes, 4 bytes length, then the bytes. */
function demux(raw: Buffer): string {
  const parts: Buffer[] = [];
  for (let at = 0; at + 8 <= raw.length;) {
    const size = raw.readUInt32BE(at + 4);
    parts.push(raw.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  return Buffer.concat(parts).toString();
}

const sandboxRefs = (image: Image) =>
  [...(image.RepoTags ?? []), ...(image.RepoDigests ?? [])].filter(
    (ref) => ref !== "<none>:<none>" && ref !== "<none>@<none>",
  );

export type DockerDriverOptions = {
  name?: "runc" | "kata";
  socketPath?: string;
  /** Checked for free disk when Docker's data root is not visible (sandbox-host in a container). */
  fallbackDiskPath?: string;
};

export class DockerDriver implements Driver {
  readonly name: "runc" | "kata";
  private readonly socketPath: string;
  private readonly fallbackDiskPath: string;
  /** Creates not done yet. A remove marks its sandbox's, so a create that finishes after it leaves no container (#2429). */
  private readonly pending = new Set<{ name: string; removed: boolean }>();
  private readonly pulls = new Map<string, Promise<void>>();
  private info:
    | Promise<{ CgroupDriver?: string; DockerRootDir?: string }>
    | undefined;

  constructor(options: DockerDriverOptions = {}) {
    this.name = options.name ?? "runc";
    this.socketPath =
      options.socketPath ?? process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
    this.fallbackDiskPath = options.fallbackDiskPath ?? "/";
  }

  private api(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      const payload =
        body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const req = request(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: payload
            ? {
                "content-type": "application/json",
                "content-length": payload.length,
              }
            : {},
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              body: Buffer.concat(chunks),
            }),
          );
          res.on("error", reject);
        },
      );
      if (timeoutMs) {
        req.setTimeout(timeoutMs, () => req.destroy(new TimeoutError()));
      }
      req.on("error", reject);
      req.end(payload);
    });
  }

  private async ok(
    response: Promise<Response>,
    what: string,
  ): Promise<Response> {
    const result = await response;
    if (result.status >= 300) {
      throw new Error(
        `${what} failed (${result.status}): ${result.body.toString().slice(0, 500)}`,
      );
    }
    return result;
  }

  private dockerInfo() {
    this.info ??= this.ok(this.api("GET", "/info"), "Info")
      .then((info) =>
        json<{ CgroupDriver?: string; DockerRootDir?: string }>(info),
      )
      .catch((error: unknown) => {
        this.info = undefined;
        throw error;
      });
    return this.info;
  }

  /** The runtimes Docker offers, such as runc and kata. Read fresh: a daemon restart can add one. */
  async runtimes(): Promise<string[]> {
    const info = json<{ Runtimes?: Record<string, unknown> }>(
      await this.ok(this.api("GET", "/info"), "Info"),
    );
    return Object.keys(info.Runtimes ?? {});
  }

  private async containers(): Promise<Container[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
    return json<Container[]>(
      await this.ok(
        this.api("GET", `/containers/json?all=1&filters=${filters}`),
        "List",
      ),
    );
  }

  private async sandboxImages(): Promise<Image[]> {
    const all = json<Image[]>(
      await this.ok(this.api("GET", "/images/json"), "Images"),
    );
    return all.filter((image) => {
      const refs = sandboxRefs(image);
      return (
        refs.length > 0 &&
        refs.every(
          (ref) =>
            ref.startsWith(`${SANDBOX_REPOSITORY}:`) ||
            ref.startsWith(`${SANDBOX_REPOSITORY}@`),
        )
      );
    });
  }

  private async hasImage(image: string): Promise<boolean> {
    const found = await this.api(
      "GET",
      `/images/${encodeURIComponent(image)}/json`,
    );
    return found.status === 200;
  }

  /** Downloads a pinned `repository@sha256:…` image, once at a time per image. Already here: no download. */
  pull(image: string): Promise<void> {
    const existing = this.pulls.get(image);
    if (existing) return existing;
    const pending = (async () => {
      if (!(await this.hasImage(image))) {
        await this.roomFor(image);
        const result = await this.ok(
          this.api(
            "POST",
            `/images/create?fromImage=${encodeURIComponent(image)}`,
          ),
          "Pull",
        );
        // The pull streams progress as JSON lines; an error arrives as a line, not a status code.
        const failed = result.body
          .toString()
          .split("\n")
          .find((line) => line.includes('"error"'));
        if (failed) throw new Error(`Pull failed: ${failed.slice(0, 500)}`);
      }
      await this.prune(image).catch((error: unknown) =>
        console.error(JSON.stringify({ prune_failed: String(error) })),
      );
    })().finally(() => this.pulls.delete(image));
    this.pulls.set(image, pending);
    return pending;
  }

  /** Refuses a pull that would fill the disk (#3826): the image, a quarter more while it unpacks, and 10% of the disk free. */
  private async roomFor(image: string): Promise<void> {
    const [newest] = (await this.sandboxImages()).sort(
      (a, b) => b.Created - a.Created,
    );
    const root = await this.dockerInfo()
      .then((info) => info.DockerRootDir)
      .catch(() => undefined);
    const disk = await statfs(root ?? this.fallbackDiskPath).catch(() =>
      statfs(this.fallbackDiskPath),
    );
    const needed =
      1.25 * (newest?.Size ?? IMAGE_BYTES) + 0.1 * disk.blocks * disk.bsize;
    const free = disk.bavail * disk.bsize;
    if (free >= needed) return;
    const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
    throw new Error(
      `Not enough disk to download ${image}: ${gb(free)} GB free, ${gb(needed)} GB needed`,
    );
  }

  /** Removes other sandbox images no container uses, never forced. Other images are never touched. */
  private async prune(keep: string): Promise<void> {
    const used = json<Container[]>(
      await this.ok(this.api("GET", "/containers/json?all=1"), "List"),
    );
    for (const image of await this.sandboxImages()) {
      const refs = sandboxRefs(image);
      if (refs.includes(keep) || !IMAGE_ID.test(image.Id)) continue;
      if (
        used.some(
          (container) =>
            container.ImageID === image.Id || refs.includes(container.Image),
        )
      )
        continue;
      await this.ok(
        this.api("DELETE", `/images/${image.Id}`),
        "Remove image",
      ).then(
        () => console.log(JSON.stringify({ image_removed: refs })),
        (error: unknown) =>
          console.error(JSON.stringify({ image_remove_failed: String(error) })),
      );
    }
  }

  /** Creates a stopped sandbox. An existing one is kept. The image must already be here. */
  create(name: string, opts: CreateOpts): Promise<{ created: boolean }> {
    named(name);
    const mine = { name, removed: false };
    this.pending.add(mine);
    const next = creating.then(async () => {
      if ((await this.status(name)) !== "missing") return { created: false };
      const binds = opts.binds ?? [];
      for (const bind of binds) {
        if (!bind.endsWith(":ro")) {
          throw new Error(`Bind ${bind} must be read-only (end it with :ro).`);
        }
      }
      // On an isolated network nothing is published: the host reaches Core by the sandbox's own address.
      const isolated = opts.network !== undefined;
      const port = isolated ? 0 : await this.freePort(opts.avoidPorts ?? []);
      const info = await this.dockerInfo();
      const body = {
        Image: opts.image,
        Cmd: ["sleep", "infinity"],
        Env: opts.env ?? [],
        Labels: { [LABEL]: "true", [PORT_LABEL]: String(port) },
        ...(isolated ? {} : { ExposedPorts: { [CORE_PORT]: {} } }),
        HostConfig: {
          Init: true,
          // No raw sockets: an agent with sudo could otherwise forge another sandbox's address to the egress proxy.
          CapDrop: ["NET_RAW"],
          ...(isolated
            ? { NetworkMode: opts.network }
            : {
                PortBindings: {
                  [CORE_PORT]: [
                    { HostIp: "127.0.0.1", HostPort: String(port) },
                  ],
                },
              }),
          ...(binds.length > 0 ? { Binds: binds } : {}),
          ShmSize: SHM_BYTES,
          Memory: opts.memoryBytes,
          OomScoreAdj: OOM_SCORE_ADJ,
          PidsLimit: PIDS_LIMIT,
          ...(info.CgroupDriver === "systemd" ? { CgroupParent: SLICE } : {}),
          ...(opts.runtime ? { Runtime: opts.runtime } : {}),
          RestartPolicy: { Name: "no" },
        },
      };
      const removed = () =>
        new Error("This sandbox was deleted while it was being created.");
      if (mine.removed) throw removed();
      const made = await this.ok(
        this.api("POST", `/containers/create?name=${name}`, body),
        "Create",
      );
      if (mine.removed) {
        // The remove came while Docker made it: delete exactly the container this call made, never one found by name.
        const { Id } = json<{ Id?: unknown }>(made);
        if (typeof Id !== "string" || !CONTAINER_ID.test(Id)) {
          throw new Error(
            "Docker gave no valid ID, so the sandbox may remain.",
          );
        }
        await this.drop(Id);
        throw removed();
      }
      return { created: true };
    });
    creating = next.catch(() => {}).finally(() => this.pending.delete(mine));
    return next;
  }

  /** The lowest sandbox port no sandbox is labeled with and nothing on the loopback holds. */
  private async freePort(avoid: number[]): Promise<number> {
    const used = new Set([
      ...avoid,
      ...(await this.containers())
        .map((each) => Number(each.Labels[PORT_LABEL]))
        .filter(Number.isInteger),
    ]);
    for (let port = PORTS.first; port <= PORTS.last; port += 1) {
      if (!used.has(port) && (await portFree(port))) return port;
    }
    throw new Error("No free sandbox ports left.");
  }

  /** Where Core answers now: the published loopback port, or the address on the isolated network. */
  private async endpoint(name: string): Promise<Endpoint> {
    const info = json<{
      Config: { Labels: Record<string, string> };
      NetworkSettings?: {
        Networks?: Record<string, { IPAddress?: string }> | null;
      };
    }>(
      await this.ok(
        this.api("GET", `/containers/${named(name)}/json`),
        "Inspect",
      ),
    );
    const port = Number(info.Config.Labels[PORT_LABEL]);
    if (!Number.isInteger(port)) throw new Error(`${name} has no port label`);
    const networks = Object.entries(info.NetworkSettings?.Networks ?? {});
    const only = networks.length === 1 ? networks[0] : undefined;
    if (port === 0 || (only && !BUILT_IN_NETWORKS.has(only[0]))) {
      const address = only?.[1].IPAddress;
      if (!address) throw new Error(`${name} has no address on its network`);
      return { address, port: CORE_PORT_NUMBER };
    }
    return { address: "127.0.0.1", port };
  }

  async start(name: string): Promise<Endpoint> {
    const avoid: number[] = [];
    for (let attempt = 0; ; attempt += 1) {
      const info = json<{
        State: { Running: boolean; StartedAt: string };
        Config: {
          Image: string;
          Env: string[] | null;
          Labels: Record<string, string>;
        };
        HostConfig: {
          Memory: number;
          Runtime?: string;
          Binds?: string[] | null;
        };
      }>(
        await this.ok(
          this.api("GET", `/containers/${named(name)}/json`),
          "Inspect",
        ),
      );
      const port = Number(info.Config.Labels[PORT_LABEL]);
      if (!Number.isInteger(port)) throw new Error(`${name} has no port label`);
      if (info.State.Running) return this.endpoint(name);
      const started = await this.api("POST", `/containers/${name}/start`);
      // The address is assigned at start, so it is read again.
      if (started.status < 300) return this.endpoint(name);
      // Something else took the port before the first start: make the never-used container again on another port.
      if (
        attempt < 3 &&
        port !== 0 &&
        PORT_TAKEN.test(started.body.toString()) &&
        NEVER_STARTED.test(info.State.StartedAt)
      ) {
        avoid.push(port);
        await this.drop(name);
        await this.create(name, {
          image: info.Config.Image,
          memoryBytes: info.HostConfig.Memory,
          env: info.Config.Env ?? [],
          ...(info.HostConfig.Runtime && info.HostConfig.Runtime !== "runc"
            ? { runtime: info.HostConfig.Runtime }
            : {}),
          avoidPorts: avoid,
          ...(info.HostConfig.Binds?.length
            ? { binds: info.HostConfig.Binds }
            : {}),
        });
        continue;
      }
      await this.ok(Promise.resolve(started), "Start");
    }
  }

  async ensureNetwork(
    name: string,
    subnet: string,
  ): Promise<{ gateway: string }> {
    type Network = {
      Internal?: boolean;
      Options?: Record<string, string> | null;
      IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] | null };
    };
    const inspect = () =>
      this.api("GET", `/networks/${encodeURIComponent(name)}`);
    let found = await inspect();
    if (found.status === 404) {
      await this.ok(
        this.api("POST", "/networks/create", {
          Name: name,
          Driver: "bridge",
          Internal: true,
          CheckDuplicate: true,
          IPAM: { Config: [{ Subnet: subnet }] },
          Options: { [ICC]: "false" },
          Labels: { [LABEL]: "true" },
        }),
        "Create network",
      );
      found = await inspect();
    }
    const network = json<Network>(
      await this.ok(Promise.resolve(found), "Inspect network"),
    );
    if (network.Internal !== true || network.Options?.[ICC] !== "false") {
      throw new Error(
        `Network ${name} exists but is not isolated; remove it or pick another name`,
      );
    }
    const gateway = network.IPAM?.Config?.[0]?.Gateway;
    if (!gateway) throw new Error(`Network ${name} has no gateway address`);
    return { gateway };
  }

  async joinOnly(name: string, network: string): Promise<boolean> {
    try {
      // Connect first: a failed connect leaves the sandbox where it was, never on no network at all.
      if (!(await this.networksOf(name)).includes(network)) {
        await this.ok(
          this.api("POST", `/networks/${encodeURIComponent(network)}/connect`, {
            Container: named(name),
          }),
          `Connect to ${network}`,
        );
      }
      try {
        for (const each of await this.networksOf(name)) {
          if (each === network) continue;
          await this.ok(
            this.api(
              "POST",
              `/networks/${encodeURIComponent(each)}/disconnect`,
              { Container: named(name), Force: true },
            ),
            `Disconnect from ${each}`,
          );
        }
      } catch (error) {
        // Still on the old network too: undo the connect so it stays as it was (and legacy), not on both.
        await this.api(
          "POST",
          `/networks/${encodeURIComponent(network)}/disconnect`,
          { Container: named(name), Force: true },
        ).catch(() => {});
        throw error;
      }
      return true;
    } catch (error) {
      console.error(
        JSON.stringify({ network_join_failed: name, error: String(error) }),
      );
      return false;
    }
  }

  async networksOf(name: string): Promise<string[]> {
    const info = json<{
      NetworkSettings?: { Networks?: Record<string, unknown> | null };
    }>(
      await this.ok(
        this.api("GET", `/containers/${named(name)}/json`),
        "Inspect",
      ),
    );
    return Object.keys(info.NetworkSettings?.Networks ?? {});
  }

  async stop(name: string): Promise<void> {
    const result = await this.api(
      "POST",
      `/containers/${named(name)}/stop?t=10`,
    );
    if (result.status !== 304) await this.ok(Promise.resolve(result), "Stop");
  }

  async remove(name: string): Promise<void> {
    named(name);
    for (const each of this.pending)
      if (each.name === name) each.removed = true;
    await this.drop(name);
  }

  /** Deletes a container by name or ID, with its volumes. One already gone counts as deleted. */
  private async drop(container: string): Promise<void> {
    const result = await this.api(
      "DELETE",
      `/containers/${container}?force=1&v=1`,
    );
    if (result.status !== 404) await this.ok(Promise.resolve(result), "Remove");
  }

  async status(name: string): Promise<Status> {
    const found = await this.api("GET", `/containers/${named(name)}/json`);
    if (found.status === 404) return "missing";
    return json<{ State: { Running: boolean } }>(
      await this.ok(Promise.resolve(found), "Inspect"),
    ).State.Running
      ? "running"
      : "stopped";
  }

  async list(prefix: string): Promise<{ name: string; status: Status }[]> {
    return (await this.containers())
      .map((each) => ({
        name: each.Names[0]?.replace(/^\//, "") ?? "",
        status:
          each.State === "running"
            ? ("running" as const)
            : ("stopped" as const),
      }))
      .filter((each) => each.name.startsWith(prefix));
  }

  /** Runs `bash -c command` as root, else as the agent. */
  async exec(
    name: string,
    command: string,
    opts: { root?: boolean; detached?: boolean; timeoutMs?: number } = {},
  ): Promise<ExecResult> {
    const created = json<{ Id: string }>(
      await this.ok(
        this.api("POST", `/containers/${named(name)}/exec`, {
          Cmd: ["bash", "-c", command],
          User: opts.root ? "root" : "cloudroom-agent",
          AttachStdout: !opts.detached,
          AttachStderr: !opts.detached,
        }),
        "Exec",
      ),
    );
    if (opts.detached) {
      await this.ok(
        this.api("POST", `/exec/${created.Id}/start`, {
          Detach: true,
          Tty: false,
        }),
        "Exec start",
      );
      return { exitCode: null, output: null, timedOut: false };
    }
    try {
      const output = await this.ok(
        this.api(
          "POST",
          `/exec/${created.Id}/start`,
          { Detach: false, Tty: false },
          opts.timeoutMs ?? 30_000,
        ),
        "Exec start",
      );
      const result = json<{ ExitCode: number | null }>(
        await this.ok(
          this.api("GET", `/exec/${created.Id}/json`),
          "Exec result",
        ),
      );
      return {
        exitCode: result.ExitCode,
        output: demux(output.body),
        timedOut: false,
      };
    } catch (error) {
      if (error instanceof TimeoutError) {
        return { exitCode: null, output: null, timedOut: true };
      }
      throw error;
    }
  }

  /** Writes each file atomically through exec (not the archive endpoint), so it works the same under Kata. */
  async writeFiles(name: string, files: SandboxFile[]): Promise<void> {
    for (const file of files) {
      const owner = file.owner ?? "root:root";
      if (!SAFE_PATH.test(file.path) || file.path.includes("..")) {
        throw new Error(`Unsafe sandbox path: ${file.path}`);
      }
      if (!SAFE_OWNER.test(owner)) throw new Error(`Unsafe owner: ${owner}`);
      if (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777) {
        throw new Error(`Invalid mode for ${file.path}`);
      }
      const dir = file.path.replace(/\/[^/]+$/, "") || "/";
      const staged = `${file.path}.sandbox-host`;
      const encoded = file.content.toString("base64");
      const run = async (command: string) => {
        const result = await this.exec(name, command, { root: true });
        if (result.exitCode !== 0) {
          throw new Error(
            `Write ${file.path} failed: ${result.output?.slice(0, 300) ?? "timed out"}`,
          );
        }
      };
      await run(`set -e; umask 077; mkdir -p '${dir}'; : > '${staged}.b64'`);
      for (let at = 0; at < encoded.length; at += CHUNK_CHARS) {
        await run(
          `printf %s '${encoded.slice(at, at + CHUNK_CHARS)}' >> '${staged}.b64'`,
        );
      }
      await run(
        `set -e; umask 077; base64 -d '${staged}.b64' > '${staged}'; rm -f '${staged}.b64'; ` +
          `chown ${owner} '${staged}'; chmod ${file.mode.toString(8)} '${staged}'; mv -f '${staged}' '${file.path}'`,
      );
    }
  }

  async readFile(name: string, path: string): Promise<Buffer | null> {
    if (!SAFE_PATH.test(path)) throw new Error(`Unsafe sandbox path: ${path}`);
    const result = await this.exec(
      name,
      `[ -f '${path}' ] || exit 3; base64 -w0 '${path}'`,
      { root: true },
    );
    if (result.exitCode === 3) return null;
    if (result.exitCode !== 0 || result.output === null) {
      throw new Error(`Read ${path} failed`);
    }
    return Buffer.from(result.output, "base64");
  }
}
