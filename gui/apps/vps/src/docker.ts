// Each Cloud thread's sandbox is one Docker container on this VPS, run from Cloudroom's sandbox image (ADR 0319).
// This talks to the Docker Engine API on its socket; the website drives it through api.ts.
import { request } from "node:http";
import { readFile, rename, statfs, writeFile } from "node:fs/promises";

const SOCKET = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const LABEL = "cloudroom.sandbox";
/** The only images this service ever removes: old versions of the sandbox image (`VPS_IMAGE` in web/lib/providers/vps.ts). */
const SANDBOX_REPOSITORY = "ghcr.io/cloudroom-dev/sandbox";
/** A sandbox image's disk use (0.1.148: 9.4 GB, almost none shared with the last), when none is here to measure. */
const IMAGE_BYTES = 9.4e9;
/** The folder Docker and this service share, for their disk. */
const DATA = process.env.DATA_DIR ?? "/data";
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/;
/** An image as the website pins it: `repository:tag@sha256:…`. The tag only names the version. */
const PINNED = /^([\w./-]+):([\w.-]+)@(sha256:[a-f0-9]{64})$/;
/** The digests the website pinned here, latest first. Only these images may stand in for one still downloading. The
 *  installer starts the file with the image it pulled (web/app/vps/route.ts). */
const PINS = `${DATA}/images.json`;
const MAX_PINS = 20;
/** How long a Docker call in a pull or its prune may send nothing before it is dropped, so one that hangs holds the next
 *  pull this long at most (#3826). Dropping closes its connection, and Docker stops a pull whose client is gone. Docker
 *  reports a healthy pull's progress each second, unpacking too; older ones may unpack a 9.4 GB layer in silence. */
const QUIET_MS = 15 * 60_000;
/** Core's port inside every sandbox, published on the host's loopback only. */
const CORE_PORT = "9840/tcp";
const PORTS = { first: 20_000, last: 29_999 };
const NAME = /^room-[a-z0-9-]{1,57}$/;
const SHM_BYTES = 1024 ** 3;
// When the VPS runs out of memory, Linux kills agents' processes before this service (-500, set by the installer).
// The process cap stops a runaway agent from exhausting the VPS's process table.
const OOM_SCORE_ADJ = 500;
const PIDS_LIMIT = 8192;
// All sandboxes share this systemd slice; the installer caps it at 90% of the VPS's memory, so together they can't
// starve the VPS itself. Only with Docker's systemd cgroup driver (the default on current Debian and Ubuntu).
const SLICE = "cloudroom.slice";
// Sandboxes' own bridge network (#4435). On Docker's default bridge they could reach each other's ports, and with
// NET_RAW ARP-spoof each other and this VPS to read the Core tokens it sends them. Here no traffic passes between
// sandboxes, and they drop NET_RAW, so none can forge ARP or sniff. The internet, DNS, and Core's loopback port work.
const NETWORK = "cloudroom-sandboxes";
const ICC = "com.docker.network.bridge.enable_icc";

export type Status = "running" | "stopped" | "missing";
export type ExecResult = { exitCode: number | null; stdout: string | null; timedOut: boolean };
type Response = { status: number; body: Buffer };
type Container = { Id: string; Names: string[]; State: string; Labels: Record<string, string> };

/** One Docker Engine API call. `raw` sends a Buffer as-is (tar archives). */
function api(method: string, path: string, body?: unknown, options: { raw?: boolean; timeoutMs?: number } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : options.raw ? (body as Buffer) : Buffer.from(JSON.stringify(body));
    const req = request({ socketPath: SOCKET, method, path, headers: payload ? { "content-type": options.raw ? "application/x-tar" : "application/json", "content-length": payload.length } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    if (options.timeoutMs) req.setTimeout(options.timeoutMs, () => req.destroy(new TimeoutError()));
    req.on("error", reject);
    req.end(payload);
  });
}
class TimeoutError extends Error {
  constructor() {
    super("Docker stopped answering, so the call was dropped.");
  }
}

async function ok(response: Promise<Response>, what: string): Promise<Response> {
  const result = await response;
  if (result.status >= 300) throw new Error(`${what} failed (${result.status}): ${result.body.toString().slice(0, 500)}`);
  return result;
}

const json = <T>(response: Response) => JSON.parse(response.body.toString()) as T;
const named = (name: string) => {
  if (!NAME.test(name)) throw new Error("Invalid sandbox name");
  return name;
};

async function containers(): Promise<Container[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [LABEL] }));
  return json<Container[]>(await ok(api("GET", `/containers/json?all=1&filters=${filters}`), "List"));
}

/** The loopback ports sandboxes publish Core on. Only these reach the relay (tunnel.ts). */
export async function sandboxPorts(): Promise<Set<number>> {
  return new Set((await containers()).map((each) => Number(each.Labels["cloudroom.port"])).filter(Number.isInteger));
}

export async function status(name: string): Promise<Status> {
  const found = await api("GET", `/containers/${named(name)}/json`);
  if (found.status === 404) return "missing";
  return json<{ State: { Running: boolean } }>(await ok(Promise.resolve(found), "Inspect")).State.Running ? "running" : "stopped";
}

export async function list(prefix: string): Promise<{ name: string; status: Status }[]> {
  return (await containers())
    .map((each) => ({ name: each.Names[0]?.replace(/^\//, "") ?? "", status: each.State === "running" ? ("running" as const) : ("stopped" as const) }))
    .filter((each) => each.name.startsWith(prefix));
}

/** The sandboxes' network's ID. Made when missing: on first use, or after `docker network prune` removed it while
 *  every sandbox was stopped. A network of that name that lets sandboxes reach each other is refused, never changed.
 *  Calls at the same time share one lookup, since Docker before 25 can make two networks with the same name. */
let networking: Promise<string> | null = null;
function sandboxNetwork(): Promise<string> {
  networking ??= findOrMakeNetwork().finally(() => {
    networking = null;
  });
  return networking;
}

async function findOrMakeNetwork(): Promise<string> {
  let found = await api("GET", `/networks/${NETWORK}`);
  if (found.status === 404) {
    const made = await api("POST", "/networks/create", {
      Name: NETWORK,
      CheckDuplicate: true,
      Driver: "bridge",
      Labels: { [LABEL]: "true" },
      Options: { [ICC]: "false" },
    });
    // 409: another call made it meanwhile, so it is checked like any found one.
    if (made.status !== 409)
      return json<{ Id: string }>(
        await ok(Promise.resolve(made), "Create network"),
      ).Id;
    found = await api("GET", `/networks/${NETWORK}`);
  }
  const network = json<{
    Id: string;
    Driver?: string;
    Options?: Record<string, string> | null;
  }>(await ok(Promise.resolve(found), "Inspect network"));
  if (network.Driver !== "bridge" || network.Options?.[ICC] !== "false")
    throw new Error(
      `The Docker network ${NETWORK} lets sandboxes reach each other. Remove it with: docker network rm ${NETWORK}`,
    );
  return network.Id;
}

// Creates are one at a time, so two never take the same port.
let creating: Promise<unknown> = Promise.resolve();
/** Creates not done yet. A remove marks its sandbox's, so a create that
 *  finishes after it leaves no container (#2429). */
const pending = new Set<{ name: string; removed: boolean }>();
const CONTAINER_ID = /^[a-f0-9]{64}$/;

/** Creates a stopped sandbox from `image`, pinned to a digest. An existing one is kept. A missing image starts
 *  downloading, and the last pinned one already here is used meanwhile; with none, it waits for the download. */
export function create(name: string, image: string): Promise<{ created: boolean }> {
  const mine = { name, removed: false };
  pending.add(mine);
  const next = creating.then(async () => {
    if ((await status(named(name))) !== "missing") return { created: false };
    const used = await sandboxPorts();
    let port = PORTS.first;
    while (used.has(port)) port += 1;
    if (port > PORTS.last) throw new Error("This VPS has no free sandbox ports left.");
    const memory = Math.floor((await memoryInfo()).total * 0.9);
    await sandboxNetwork();
    const body = {
      Image: await usableImage(image),
      Cmd: ["sleep", "infinity"],
      Labels: { [LABEL]: "true", "cloudroom.port": String(port) },
      ExposedPorts: { [CORE_PORT]: {} },
      HostConfig: {
        Init: true,
        PortBindings: { [CORE_PORT]: [{ HostIp: "127.0.0.1", HostPort: String(port) }] },
        ShmSize: SHM_BYTES,
        Memory: memory,
        OomScoreAdj: OOM_SCORE_ADJ,
        PidsLimit: PIDS_LIMIT,
        ...((await hostInfo()).CgroupDriver === "systemd" ? { CgroupParent: SLICE } : {}),
        RestartPolicy: { Name: "no" },
        NetworkMode: NETWORK,
        CapDrop: ["NET_RAW"],
      },
    };
    const removed = () =>
      new Error("This sandbox was deleted while it was being created.");
    if (mine.removed) throw removed();
    const made = await ok(
      api("POST", `/containers/create?name=${name}`, body),
      "Create",
    );
    if (mine.removed) {
      // The remove came while Docker made it: delete exactly the container
      // this call made, never one found by name.
      const { Id } = json<{ Id?: unknown }>(made);
      if (typeof Id !== "string" || !CONTAINER_ID.test(Id))
        throw new Error("Docker gave no valid ID, so the sandbox may remain.");
      await drop(Id);
      throw removed();
    }
    return { created: true };
  });
  creating = next.catch(() => {}).finally(() => pending.delete(mine));
  return next;
}

type Image = {
  Id: string;
  Created: number;
  RepoTags: string[] | null;
  RepoDigests: string[] | null;
  Size: number;
};

/** A pinned image's parts. `ref` (`repository@sha256:…`) is the only name Docker is asked for, so a tag, here or on
 *  the registry, never picks what runs. Anything without a digest is refused. */
function pinned(image: string) {
  const [, repository, tag, digest] = PINNED.exec(image) ?? [];
  if (!repository || !tag || !digest)
    throw new Error(`The image ${image} is not pinned to a digest.`);
  return { repository, tag, digest, ref: `${repository}@${digest}` };
}

let pins: Promise<string[]> | undefined;
/** An unreadable file means no pins, so no fallback. */
function knownPins(): Promise<string[]> {
  return (pins ??= readFile(PINS, "utf8")
    .then((text) =>
      (JSON.parse(text) as string[]).filter((each) => IMAGE_ID.test(each)),
    )
    .catch(() => []));
}

async function rememberPin(digest: string): Promise<void> {
  const known = await knownPins();
  if (known[0] === digest) return;
  const next = [digest, ...known.filter((each) => each !== digest)].slice(0, MAX_PINS);
  pins = Promise.resolve(next);
  await writeFile(`${PINS}.tmp`, JSON.stringify(next), { mode: 0o600 })
    .then(() => rename(`${PINS}.tmp`, PINS))
    .catch((error: unknown) =>
      console.error(JSON.stringify({ pins_not_saved: String(error) })),
    );
}

/** The images here from `repository`, best first: the last pinned, then the newest. `pin` is the name of a pinned one. */
async function localImages(
  repository: string,
): Promise<(Image & { pin: string | undefined })[]> {
  const filters = encodeURIComponent(
    JSON.stringify({ reference: [repository] }),
  );
  const images = json<Image[]>(
    await ok(
      api("GET", `/images/json?filters=${filters}`, undefined, {
        timeoutMs: QUIET_MS,
      }),
      "Images",
    ),
  );
  const refs = (await knownPins()).map((digest) => `${repository}@${digest}`);
  const rank = (pin: string | undefined) => (pin ? refs.indexOf(pin) : refs.length);
  return images
    .map((each) => ({
      ...each,
      pin: refs.find((ref) => each.RepoDigests?.includes(ref)),
    }))
    .sort((a, b) => rank(a.pin) - rank(b.pin) || b.Created - a.Created);
}

async function usableImage(image: string): Promise<string> {
  const { repository, digest, ref } = pinned(image);
  await rememberPin(digest);
  if ((await api("GET", `/images/${encodeURIComponent(ref)}/json`)).status === 200) return ref;
  const fallback = (await localImages(repository))[0]?.pin;
  // Started after the lookup, so its failure always has a handler: a refused pull (roomFor) fails within milliseconds.
  const pulling = pull(image);
  if (fallback) {
    pulling.catch((error: unknown) => console.error(JSON.stringify({ pull_failed: String(error) })));
    console.log(JSON.stringify({ image_fallback: fallback, wanted: image }));
    return fallback;
  }
  await pulling;
  return ref;
}

const pulls = new Map<string, Promise<void>>();
/** The last pull and its prune. Pulls run one at a time, so each one's disk check (roomFor) sees what the one before
 *  left: two versions downloading at once each passed it alone, then filled the disk together (#3826). */
let lastPull: Promise<void> = Promise.resolve();
/** Downloads a pinned image by its digest, once at a time. Docker checks what arrives against it. */
export function pull(image: string): Promise<void> {
  const { repository, tag, digest, ref } = pinned(image);
  const existing = pulls.get(ref);
  if (existing) return existing;
  const pending = lastPull
    .then(() => roomFor(image))
    .then(() =>
      ok(
        api(
          "POST",
          `/images/create?fromImage=${encodeURIComponent(repository)}&tag=${encodeURIComponent(digest)}`,
          undefined,
          { timeoutMs: QUIET_MS },
        ),
        "Pull",
      ),
    )
    .then(async (result) => {
      // The pull streams progress as JSON lines; an error arrives as a line, not a status code.
      const failed = result.body.toString().split("\n").find((line) => line.includes('"error"'));
      if (failed) throw new Error(`Pull failed: ${failed.slice(0, 500)}`);
      // A pull by digest leaves no tag. This names the version, and keeps `docker image prune` from removing it.
      await ok(
        api(
          "POST",
          `/images/${encodeURIComponent(ref)}/tag?repo=${encodeURIComponent(repository)}&tag=${encodeURIComponent(tag)}`,
          undefined,
          { timeoutMs: QUIET_MS },
        ),
        "Tag",
      ).catch((error: unknown) =>
        console.error(JSON.stringify({ tag_failed: String(error) })),
      );
    })
    .finally(() => pulls.delete(ref));
  pulls.set(ref, pending);
  // A failed pull lets the next one run; a pulled one first prunes what it replaced.
  lastPull = pending.then(
    () =>
      prune(image).catch((error: unknown) =>
        console.error(JSON.stringify({ prune_failed: String(error) })),
      ),
    () => {},
  );
  return pending;
}

/** Refuses a pull that would fill the disk (#3826). A new image takes about what the newest of its kind here does, a
 *  quarter more while its download (2.4 GB of 9.4) unpacks, and 10% of the disk stays free: past 90% the website sends
 *  no new threads here (busyReason in web/lib/providers/vps.ts), and the sandboxes here still need room. When short, it
 *  prunes unused old sandbox images first, the fallback too: new sandboxes use only the last pinned (usableImage), and
 *  the pull's own prune keeps the one it replaces. A refused pull leaves new sandboxes on the last pinned image here, or
 *  fails the create when there is none. The refusal is logged as `pull_failed` by the caller. */
async function roomFor(image: string): Promise<void> {
  const [best] = await localImages(pinned(image).repository);
  const disk = await statfs(DATA);
  const needed =
    1.25 * (best?.Size ?? IMAGE_BYTES) + 0.1 * disk.blocks * disk.bsize;
  if (disk.bavail * disk.bsize >= needed) return;
  await prune(undefined, false).catch(() => {});
  const free = (await statfs(DATA)).bavail * disk.bsize;
  const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
  if (free < needed)
    throw new Error(
      `Not enough disk to download ${image}: ${gb(free)} GB free, ${gb(needed)} GB needed (the image, its download, and 10% of the disk kept free).`,
    );
}

/** Removes old Cloudroom sandbox images, several GB each (#1581): after a new one arrives, and on start. Keeps
 *  `image` (else the last pinned, or the newest when none is), the next best one as a fallback
 *  (unless `fallback` is false: roomFor, short of disk), any being pulled, and any a container uses, running or
 *  stopped. Never forced, so Docker also refuses an image in use. Other images, containers, and volumes are never
 *  touched. */
export async function prune(image?: string, fallback = true): Promise<void> {
  const wanted = image ? pinned(image) : undefined;
  if (wanted && wanted.repository !== SANDBOX_REPOSITORY) return;
  const local = await localImages(SANDBOX_REPOSITORY);
  const current = wanted
    ? local.find((each) => each.RepoDigests?.includes(wanted.ref))
    : local[0];
  if (!current) return;
  const used = json<{ Image: string; ImageID: string }[]>(
    await ok(
      api("GET", "/containers/json?all=1", undefined, { timeoutMs: QUIET_MS }),
      "List",
    ),
  );
  const old = local.filter((each) => each !== current).slice(fallback ? 1 : 0);
  for (const each of old) {
    // One pulled by digest may have no tag.
    const names = [...(each.RepoTags ?? []), ...(each.RepoDigests ?? [])];
    if (
      !IMAGE_ID.test(each.Id) ||
      !names.length ||
      names.some(
        (name) =>
          !(
            name.startsWith(`${SANDBOX_REPOSITORY}:`) ||
            name.startsWith(`${SANDBOX_REPOSITORY}@`)
          ) || pulls.has(name),
      )
    )
      continue;
    if (
      used.some(
        (container) =>
          container.ImageID === each.Id || names.includes(container.Image),
      )
    )
      continue;
    await ok(
      api("DELETE", `/images/${each.Id}`, undefined, { timeoutMs: QUIET_MS }),
      "Remove image",
    ).then(
      () => console.log(JSON.stringify({ image_removed: names })),
      (error: unknown) =>
        console.error(JSON.stringify({ image_remove_failed: String(error) })),
    );
  }
}

/** Starts the sandbox if needed and returns the host port its Core listens on. */
export async function start(name: string): Promise<number> {
  const found = await ok(api("GET", `/containers/${named(name)}/json`), "Inspect");
  const info = json<{
    State: { Running: boolean };
    Config: { Labels: Record<string, string> };
    NetworkSettings?: {
      Networks?: Record<string, { NetworkID?: string }> | null;
    };
  }>(found);
  if (!info.State.Running) {
    // Sandboxes made before #4435 keep the default bridge (and NET_RAW) until they are made again, so none joins
    // this network able to ARP-spoof it. One here whose network was pruned and made again still names the old one,
    // which Docker refuses to start: it joins the new one.
    const joined = info.NetworkSettings?.Networks?.[NETWORK];
    if (joined) {
      const id = await sandboxNetwork();
      if (joined.NetworkID && joined.NetworkID !== id) {
        await ok(
          api("POST", `/networks/${NETWORK}/disconnect`, {
            Container: name,
            Force: true,
          }),
          "Leave old network",
        );
        await ok(
          api("POST", `/networks/${NETWORK}/connect`, { Container: name }),
          "Join network",
        );
      }
    }
    await ok(api("POST", `/containers/${name}/start`), "Start");
  }
  return Number(info.Config.Labels["cloudroom.port"]);
}

export async function stop(name: string): Promise<void> {
  const result = await api("POST", `/containers/${named(name)}/stop?t=10`);
  if (result.status !== 304) await ok(Promise.resolve(result), "Stop");
}

export async function remove(name: string): Promise<void> {
  named(name);
  for (const each of pending) if (each.name === name) each.removed = true;
  await drop(name);
}

/** Deletes a container by name or ID, with its volumes. One already gone
 *  counts as deleted. */
async function drop(container: string): Promise<void> {
  const result = await api("DELETE", `/containers/${container}?force=1&v=1`);
  if (result.status !== 404) await ok(Promise.resolve(result), "Remove");
}

/** Runs a command as root with `sudo`, else as the agent. Output is stdout and stderr together. */
export async function exec(name: string, command: string, options: { sudo?: boolean; detached?: boolean; timeoutMs?: number } = {}): Promise<ExecResult> {
  const created = json<{ Id: string }>(await ok(api("POST", `/containers/${named(name)}/exec`, {
    Cmd: ["bash", "-c", command],
    User: options.sudo ? "root" : "cloudroom-agent",
    AttachStdout: !options.detached,
    AttachStderr: !options.detached,
  }), "Exec"));
  if (options.detached) {
    await ok(api("POST", `/exec/${created.Id}/start`, { Detach: true, Tty: false }), "Exec start");
    return { exitCode: null, stdout: null, timedOut: false };
  }
  try {
    const output = await ok(api("POST", `/exec/${created.Id}/start`, { Detach: false, Tty: false }, { timeoutMs: options.timeoutMs ?? 30_000 }), "Exec start");
    const result = json<{ ExitCode: number | null }>(await ok(api("GET", `/exec/${created.Id}/json`), "Exec result"));
    return { exitCode: result.ExitCode, stdout: demux(output.body), timedOut: false };
  } catch (error) {
    if (error instanceof TimeoutError) return { exitCode: null, stdout: null, timedOut: true };
    throw error;
  }
}

/** Docker frames non-TTY output: 1 byte stream, 3 zero bytes, 4 bytes length, then the bytes. */
function demux(raw: Buffer): string {
  const parts: Buffer[] = [];
  for (let at = 0; at + 8 <= raw.length; ) {
    const size = raw.readUInt32BE(at + 4);
    parts.push(raw.subarray(at + 8, at + 8 + size));
    at += 8 + size;
  }
  return Buffer.concat(parts).toString();
}

/** Writes files as root, mode 0600; the website moves them into place with `install` (web/lib/sandboxes.ts putAll). */
export async function writeFiles(name: string, files: { path: string; content: Buffer }[]): Promise<void> {
  await ok(api("PUT", `/containers/${named(name)}/archive?path=/`, tar(files), { raw: true }), "Write files");
}

/** Reads one regular file, or null when it does not exist. Docker sends it as a tar archive. */
export async function readSandboxFile(name: string, path: string): Promise<Buffer | null> {
  const result = await api("GET", `/containers/${named(name)}/archive?path=${encodeURIComponent(path)}`);
  if (result.status === 404) return null;
  const body = (await ok(Promise.resolve(result), "Read file")).body;
  for (let at = 0; at + 512 <= body.length; ) {
    const type = body.toString("latin1", at + 156, at + 157);
    const size = parseInt(body.toString("latin1", at + 124, at + 136).replace(/\0/g, "").trim() || "0", 8);
    // Extended headers (x, g) describe the next entry; skip them.
    if (type === "x" || type === "g") { at += 512 + Math.ceil(size / 512) * 512; continue; }
    return type === "0" || type === "\0" ? body.subarray(at + 512, at + 512 + size) : null;
  }
  return null;
}

/** A minimal ustar archive of regular files, owned by root with mode 0600. Docker makes the parent folders. */
function tar(files: { path: string; content: Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { path, content } of files) {
    const full = path.replace(/^\/+/, "");
    const cut = Buffer.byteLength(full) <= 100 ? -1 : full.lastIndexOf("/", 155);
    const [prefix, file] = cut < 0 ? ["", full] : [full.slice(0, cut), full.slice(cut + 1)];
    if (Buffer.byteLength(file) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`Path too long: ${path}`);
    const header = Buffer.alloc(512);
    const field = (value: string, offset: number, length: number) => header.write(value, offset, length, "latin1");
    field(file, 0, 100);
    field("0000600\0", 100, 8);
    field("0000000\0", 108, 8);
    field("0000000\0", 116, 8);
    field(content.length.toString(8).padStart(11, "0") + "\0", 124, 12);
    field(Math.floor(Date.now() / 1000).toString(8).padStart(11, "0") + "\0", 136, 12);
    field("        ", 148, 8);
    field("0", 156, 1);
    field("ustar\u000000", 257, 8);
    field(prefix, 345, 155);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    blocks.push(header, content, Buffer.alloc((512 - (content.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
}

async function memoryInfo(): Promise<{ used: number; total: number }> {
  const text = await readFile("/proc/meminfo", "utf8");
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0) * 1024;
  const total = kb("MemTotal");
  return { used: total - kb("MemAvailable"), total };
}

// CPU over the last minute and memory over the last 2, from /proc samples every 5 s. /proc shows the whole VPS, even
// from a container.
const samples: { busy: number; total: number }[] = [];
const memorySamples: number[] = [];
async function sample(): Promise<void> {
  const [, ...fields] = (await readFile("/proc/stat", "utf8")).split("\n")[0]!.trim().split(/\s+/);
  const values = fields.map(Number);
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  samples.push({ busy: total - idle, total });
  if (samples.length > 13) samples.shift();
  memorySamples.push((await memoryInfo()).used);
  if (memorySamples.length > 24) memorySamples.shift();
}
void sample();
setInterval(() => void sample().catch(() => {}), 5_000).unref();

/** What the website checks before it starts a thread here (ADR 0319). Disk is the folder Docker and this service share. */
// Docker's view of the host: its OS ("Ubuntu 24.04.5 LTS", for its logo in Settings; this service's own container
// would report the image's) and cgroup driver. It never changes while the service runs.
type HostInfo = { OperatingSystem?: string; CgroupDriver?: string };
let host: Promise<HostInfo> | undefined;
const hostInfo = (): Promise<HostInfo> => (host ??= ok(api("GET", "/info"), "Info").then((info) => json<HostInfo>(info)).catch(() => {
  host = undefined;
  return {} as HostInfo;
}));

export async function health() {
  const first = samples[0], last = samples[samples.length - 1];
  const cpu = first && last && last.total > first.total ? (last.busy - first.busy) / (last.total - first.total) : 0;
  const disk = await statfs(DATA);
  const running = (await containers()).filter((each) => each.State === "running").length;
  const memory = await memoryInfo();
  return {
    cpu: Math.round(cpu * 1000) / 1000,
    // `sustained`: the least used in the last 2 minutes, so a short spike never reads as a full VPS.
    memory: { ...memory, sustained: memorySamples.length >= 24 ? Math.min(...memorySamples) : 0 },
    disk: { used: (disk.blocks - disk.bavail) * disk.bsize, total: disk.blocks * disk.bsize },
    running,
    os: (await hostInfo()).OperatingSystem ?? null,
  };
}
