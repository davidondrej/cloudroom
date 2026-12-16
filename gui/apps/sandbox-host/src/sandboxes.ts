// Each Cloud thread's sandbox: one container running Core, started the way docs/image.md records.
// Records live in ${dataDir}/sandboxes/<id>.json, one per thread.
import { randomBytes } from "node:crypto";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Config } from "./config.js";
import { coreOrigin } from "./core-origin.js";
import { applyConfig, type ConfigStore } from "./config-sync.js";
import type { Driver } from "./driver/index.js";
import { HttpError } from "./http.js";
import { applyLogins, type LoginStore } from "./logins.js";
import { readJson, writeJson } from "./state.js";
import type { User } from "./users.js";

export type ViewState =
  | "new"
  | "awake"
  | "asleep"
  | "archived"
  | "deleted"
  | "failed";

export type SandboxRecord = {
  /** The id of the user the sandbox belongs to. */
  owner: string;
  /** The app's thread id, such as thr_n2jdvnxhnk. */
  thread: string;
  /** 20 hex: container room-<id>, host <id>.<sandboxDomain>. */
  id: string;
  /** Core's token, 64 hex. */
  token: string;
  /** Core's port, from driver.start: a host loopback port, or 9840 on the sandbox's own address. */
  port: number;
  /** Core's address when it is on an isolated network; unset means the host's loopback. */
  address?: string;
  /** Made before the isolated network existed, and still on Docker's default bridge: unrestricted. */
  legacy?: boolean;
  /** Where Core keeps its state in this sandbox; its `environment` file sets what agents start with. */
  stateDir?: string;
  state: ViewState;
  /** +1 on every start from new, asleep, archived or failed. */
  generation: number;
  issue: string | null;
  /** sha256 of the skills tarball last unpacked into this sandbox. */
  configDigest?: string;
  /** ms; set at wake. */
  lastActive: number;
  createdAt: number;
};

export type View = {
  thread: string;
  state: ViewState;
  generation: number;
  issue: string | null;
  origin?: string;
  token?: string;
  startup?: { source: "image" | "resume"; duration_ms: number };
  reach?: { keys: null; environment: null; allow_mac: true };
};

const READY_TIMEOUT_MS = 90_000;
const READY_POLL_MS = 500;
const PULL_GRACE_MS = 2_000;
const CORE_ENV = "/etc/cloudroom/core.env";
const START = "/usr/local/lib/cloudroom/sandbox-start.sh";
/** Where Core keeps its state when image.env does not say (coreEnv writes the same). */
const DEFAULT_STATE_DIR = "/var/lib/cloudroom/state";
const START_FAILED = "Core did not start in the sandbox.";

/** A sandbox is found by its owner and the app's thread id: two users can have the same thread id. */
export type Key = `${string}/${string}`;
export const keyOf = (owner: string, thread: string): Key =>
  `${owner}/${thread}`;
export const recordKey = (record: Pick<SandboxRecord, "owner" | "thread">) =>
  keyOf(record.owner, record.thread);

export { coreOrigin };

export const containerName = (record: Pick<SandboxRecord, "id">) =>
  `room-${record.id}`;

/** core.env: per-sandbox keys, plus the four Core needs when the image's image.env lacks them. */
export function coreEnv(record: SandboxRecord, imageKeys: Set<string>): string {
  const lines = [
    `CLOUDROOM_TOKEN=${record.token}`,
    "CLOUDROOM_STORE=self-hosted",
    `CLOUDROOM_INSTANCE=${containerName(record)}`,
    "CLOUDROOM_LOCAL_HISTORY=1",
  ];
  const fill: Record<string, string> = {
    CLOUDROOM_LISTEN: "0.0.0.0:9840",
    CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP: "1",
    CLOUDROOM_ACCOUNT_HOME: "/home/cloudroom-agent",
    CLOUDROOM_STATE_DIR: "/var/lib/cloudroom/state",
  };
  for (const [key, value] of Object.entries(fill)) {
    if (!imageKeys.has(key)) lines.push(`${key}=${value}`);
  }
  return lines.join("\n") + "\n";
}

export function imageEnvKeys(text: string): Set<string> {
  return new Set(
    [...text.matchAll(/^(CLOUDROOM_[A-Z0-9_]+)=/gm)].map((match) => match[1]!),
  );
}

type Pull =
  | { state: "pulling" }
  | { state: "ready" }
  | { state: "failed"; error: string };

export class Sandboxes {
  private readonly records = new Map<Key, SandboxRecord>();
  private readonly wakes = new Map<Key, Promise<View>>();
  private readonly chains = new Map<Key, Promise<void>>();
  /** The isolated network's gateway, where the egress proxy listens; set by init when `network` is configured. */
  networkGateway: string | null = null;
  private pullState: Pull = { state: "pulling" };
  private pulling: Promise<void> = Promise.resolve();

  private readonly readyTimeoutMs: number;
  private readonly logins: LoginStore | null;
  private readonly configs: ConfigStore | null;
  /** Set once Capacity exists, which needs this object first. */
  admit: ((user: User, key: Key) => Promise<() => void>) | null = null;

  constructor(
    private readonly config: Config,
    private readonly driver: Driver,
    options: {
      readyTimeoutMs?: number;
      logins?: LoginStore;
      configs?: ConfigStore;
    } = {},
  ) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;
    this.logins = options.logins ?? null;
    this.configs = options.configs ?? null;
  }

  private get folder() {
    return join(this.config.dataDir, "sandboxes");
  }

  save(record: SandboxRecord): Promise<void> {
    return writeJson(join(this.folder, `${record.id}.json`), record);
  }

  /** Drops a removed sandbox's record, in memory and on disk. */
  async forget(record: SandboxRecord): Promise<void> {
    this.records.delete(recordKey(record));
    await rm(join(this.folder, `${record.id}.json`), { force: true });
  }

  /** Runs one action for a sandbox after the ones before it: wake, sleep, archive, restore and remove never overlap. */
  serial<T>(key: Key, action: () => Promise<T>): Promise<T> {
    const before = this.chains.get(key) ?? Promise.resolve();
    const next = before.then(action, action);
    const settled = next.then(
      () => {},
      () => {},
    );
    this.chains.set(key, settled);
    void settled.then(() => {
      if (this.chains.get(key) === settled) this.chains.delete(key);
    });
    return next;
  }

  /** Like `serial`, but only when nothing is queued for `key`: undefined when it is busy.
   *  For callers that must not wait, such as eviction inside the admission queue, which a busy wake could be waiting on. */
  serialIfIdle<T>(key: Key, action: () => Promise<T>): Promise<T> | undefined {
    return this.chains.has(key) ? undefined : this.serial(key, action);
  }

  /** Loads records, starts the image pull, marks records whose container is no longer running as asleep,
   *  and writes the stored logins into the ones still running. `ownerId` takes records saved before users existed. */
  async init(ownerId: string): Promise<void> {
    this.startPull();
    const network = this.config.network;
    if (network) {
      this.networkGateway = (
        await this.driver.ensureNetwork(network.name, network.subnet)
      ).gateway;
    }
    await this.load(ownerId);
    await this.reconcile().catch((error: unknown) =>
      console.error(JSON.stringify({ reconcile_failed: String(error) })),
    );
    // Activity is kept in memory only, so a restart counts as activity: a thread in use is not put to sleep
    // by the first sweep just because the saved time is from its wake.
    const started = Date.now();
    for (const record of this.awakeRecords()) {
      record.lastActive = Math.max(record.lastActive, started);
    }
    // Sandboxes that ran through a restart may have missed a login change; in the background.
    const store = this.logins;
    if (store) {
      for (const record of this.awakeRecords()) {
        void store
          .forUser(record.owner)
          .then((logins) =>
            applyLogins(
              {
                ...(record.address ? { address: record.address } : {}),
                port: record.port,
                token: record.token,
              },
              logins,
            ),
          )
          .catch((error: unknown) =>
            console.error(
              JSON.stringify({
                logins_apply_failed: record.thread,
                error: String(error),
              }),
            ),
          );
      }
    }
  }

  private startPull(): void {
    this.pullState = { state: "pulling" };
    this.pulling = this.driver.pull(this.config.image).then(
      () => {
        this.pullState = { state: "ready" };
        console.log(JSON.stringify({ image: "ready" }));
      },
      (error: unknown) => {
        this.pullState = { state: "failed", error: String(error) };
        console.error(JSON.stringify({ pull_failed: String(error) }));
      },
    );
  }

  /** A record without an owner was made before users existed: it belongs to `ownerId`. */
  async load(ownerId: string): Promise<void> {
    let names: string[] = [];
    try {
      names = await readdir(this.folder);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const name of names.filter((each) =>
      /^[a-f0-9]{20}\.json$/.test(each),
    )) {
      const record = await readJson<SandboxRecord>(join(this.folder, name));
      if (!record) continue;
      if (!record.owner) {
        record.owner = ownerId;
        await this.save(record);
      }
      this.records.set(recordKey(record), record);
    }
  }

  private async reconcile(): Promise<void> {
    const containers = await this.driver.list("room-");
    const running = new Set(
      containers
        .filter((each) => each.status === "running")
        .map((each) => each.name),
    );
    const known = new Set([...this.records.values()].map(containerName));
    for (const record of this.records.values()) {
      if (record.state === "awake" && !running.has(containerName(record))) {
        record.state = "asleep";
        await this.save(record);
      }
    }
    for (const each of containers) {
      if (!known.has(each.name)) {
        console.log(JSON.stringify({ unknown_container: each.name }));
      }
    }
  }

  origin(record: SandboxRecord): string {
    return new URL(this.config.publicOrigin).protocol === "https:"
      ? `https://${record.id}.${this.config.sandboxDomain}`
      : coreOrigin(record);
  }

  /** A thread's state, never with its origin or token. An unknown thread is new. */
  view(owner: string, thread: string): View {
    const record = this.records.get(keyOf(owner, thread));
    if (!record) return { thread, state: "new", generation: 0, issue: null };
    return {
      thread,
      state: record.state,
      generation: record.generation,
      issue: record.issue,
    };
  }

  awake(owner: string): { thread: string; origin: string; token: string }[] {
    return this.awakeRecords(owner).map((record) => ({
      thread: record.thread,
      origin: this.origin(record),
      token: record.token,
    }));
  }

  /** Every sandbox Core is running in now, or only `owner`'s. */
  awakeRecords(owner?: string): SandboxRecord[] {
    return [...this.records.values()].filter(
      (record) =>
        record.state === "awake" &&
        (owner === undefined || record.owner === owner),
    );
  }

  /** Sandboxes still on Docker's default bridge, made before the isolated network. */
  legacyRecords(): SandboxRecord[] {
    return [...this.records.values()].filter((record) => record.legacy);
  }

  record(owner: string, thread: string): SandboxRecord | undefined {
    return this.records.get(keyOf(owner, thread));
  }

  /** Every sandbox of one user, in any state. */
  ownedBy(owner: string): SandboxRecord[] {
    return [...this.records.values()].filter(
      (record) => record.owner === owner,
    );
  }

  /** The sandbox behind host <id>.<sandboxDomain>. */
  byId(id: string): SandboxRecord | undefined {
    for (const record of this.records.values()) {
      if (record.id === id) return record;
    }
    return undefined;
  }

  /** Starts the thread's sandbox if needed and returns where its Core answers. Calls during a wake share it. */
  wake(owner: User, thread: string): Promise<View> {
    const key = keyOf(owner.id, thread);
    const running = this.wakes.get(key);
    if (running) return running;
    const next = this.serial(key, () => this.doWake(owner, thread)).finally(
      () => this.wakes.delete(key),
    );
    this.wakes.set(key, next);
    return next;
  }

  private awakeView(record: SandboxRecord, startup?: View["startup"]): View {
    return {
      thread: record.thread,
      state: "awake",
      generation: record.generation,
      issue: null,
      origin: this.origin(record),
      token: record.token,
      ...(startup ? { startup } : {}),
      reach: { keys: null, environment: null, allow_mac: true },
    };
  }

  private async doWake(owner: User, thread: string): Promise<View> {
    // An image already here is confirmed within moments of startup; only a real download makes the app wait.
    if (this.pullState.state === "pulling") {
      await Promise.race([this.pulling, sleep(PULL_GRACE_MS)]);
    }
    if (this.pullState.state === "pulling") {
      throw new HttpError(
        503,
        "The sandbox image is still downloading.",
        "sandbox_restarting",
      );
    }
    if (this.pullState.state === "failed") {
      const error = this.pullState.error;
      this.startPull();
      throw new HttpError(
        503,
        `The sandbox image could not be downloaded: ${error}`,
        "sandbox_outage",
      );
    }
    const key = keyOf(owner.id, thread);
    let record = this.records.get(key);
    if (!record) {
      const now = Date.now();
      record = {
        owner: owner.id,
        thread,
        id: randomBytes(10).toString("hex"),
        token: randomBytes(32).toString("hex"),
        port: 0,
        state: "new",
        generation: 0,
        issue: null,
        lastActive: now,
        createdAt: now,
      };
      this.records.set(key, record);
      await this.save(record);
    }
    const name = containerName(record);
    if (
      record.state === "awake" &&
      (await this.driver.status(name)) === "running" &&
      (await this.ready(record, record.token))
    ) {
      record.lastActive = Date.now();
      await this.save(record);
      return this.awakeView(record);
    }

    // A sandbox that is already awake needs no slot; a start does.
    const release = (await this.admit?.(owner, key)) ?? (() => {});
    const started = Date.now();
    const network = this.config.network;
    try {
      const { created } = await this.driver.create(name, {
        image: this.config.image,
        memoryBytes: this.config.memoryBytes,
        ...(this.config.driver === "kata"
          ? { runtime: this.config.kataRuntime }
          : {}),
        ...(network ? { network: network.name } : {}),
        ...(this.config.shares.length > 0
          ? {
              binds: this.config.shares.map(
                (share) => `${share.hostPath}:/shared/${share.name}:ro`,
              ),
            }
          : {}),
        env: [],
      });
      const wasRunning = (await this.driver.status(name)) === "running";
      if (network && !created)
        await this.moveOntoNetwork(record, network.name, wasRunning);
      const endpoint = await this.driver.start(name);
      const port = endpoint.port;
      if (created || !(await this.driver.readFile(name, CORE_ENV))) {
        await this.configure(record);
      }
      if (network) await this.writeEnvironment(record);
      // /run survives docker stop, so a fresh start must not trust an old supervisor pid (docs/image.md).
      if (!wasRunning) {
        await this.run(name, "rm -f /run/cloudroom-supervisor.pid");
      }
      await this.driver.exec(name, START, { root: true, detached: true });
      const target = {
        ...(endpoint.address === "127.0.0.1"
          ? {}
          : { address: endpoint.address }),
        port,
      };
      if (!(await this.waitReady(target, record.token))) {
        const tail = await this.driver
          .exec(name, "tail -n 40 /var/log/cloudroom/core.log", { root: true })
          .catch(() => null);
        console.error(
          JSON.stringify({ core_not_ready: name, log: tail?.output ?? null }),
        );
        throw new HttpError(503, START_FAILED, "sandbox_outage");
      }
      // Before answering, so the thread's first prompt already has the logins. A resume gets them again,
      // since they may have changed while the sandbox slept.
      if (this.logins) {
        await applyLogins(
          { ...target, token: record.token },
          await this.logins.forUser(record.owner),
        );
      }
      // A new container has none of the files an earlier apply wrote.
      if (created) delete record.configDigest;
      await this.applySkills(record);
      record.state = "awake";
      record.generation += 1;
      record.port = port;
      if (target.address) record.address = target.address;
      else delete record.address;
      record.lastActive = Date.now();
      record.issue = null;
      await this.save(record);
      return this.awakeView(record, {
        source: created ? "image" : "resume",
        duration_ms: Date.now() - started,
      });
    } catch (error) {
      const issue =
        error instanceof HttpError
          ? error.message
          : "The sandbox could not start.";
      if (!(error instanceof HttpError)) {
        console.error(
          JSON.stringify({ wake_failed: name, error: String(error) }),
        );
      }
      record.state = "failed";
      record.issue = issue;
      await this.save(record);
      // A failed record counts toward no cap, so the container must not keep running at full memory.
      await this.driver.stop(name).catch(() => {});
      throw error instanceof HttpError
        ? error
        : new HttpError(503, issue, "sandbox_outage");
    } finally {
      release();
    }
  }

  /** A sandbox made before the isolated network existed moves onto it while stopped. One that cannot move
   *  stays on Docker's default bridge, marked legacy. */
  private async moveOntoNetwork(
    record: SandboxRecord,
    network: string,
    running: boolean,
  ): Promise<void> {
    const name = containerName(record);
    const now = await this.driver.networksOf(name);
    if (now.length === 1 && now[0] === network) {
      delete record.legacy;
      return;
    }
    if (!running && (await this.driver.joinOnly(name, network))) {
      delete record.legacy;
      return;
    }
    record.legacy = true;
    console.log(JSON.stringify({ legacy_network: record.thread }));
  }

  /** Core reads `environment` in its state directory at every agent start: agents get the egress proxy. */
  private async writeEnvironment(record: SandboxRecord): Promise<void> {
    const network = this.config.network;
    const gateway = this.networkGateway;
    if (!network || !gateway || record.legacy) return;
    const name = containerName(record);
    if (!record.stateDir) {
      const imageEnv = await this.driver.readFile(
        name,
        "/etc/cloudroom/image.env",
      );
      record.stateDir =
        /^CLOUDROOM_STATE_DIR=(.+)$/m
          .exec(imageEnv?.toString("utf8") ?? "")?.[1]
          ?.trim() || DEFAULT_STATE_DIR;
    }
    const proxy = `http://${gateway}:${network.egressPort}`;
    await this.driver.writeFiles(name, [
      {
        path: `${record.stateDir}/environment`,
        mode: 0o600,
        owner: "cloudroom-agent:cloudroom-agent",
        content: Buffer.from(
          [
            `HTTP_PROXY=${proxy}`,
            `HTTPS_PROXY=${proxy}`,
            `http_proxy=${proxy}`,
            `https_proxy=${proxy}`,
            "NO_PROXY=localhost,127.0.0.1,::1",
            "no_proxy=localhost,127.0.0.1,::1",
            "NODE_USE_ENV_PROXY=1",
          ].join("\n") + "\n",
        ),
      },
    ]);
  }

  /** The owner's skills and instruction files; a failure is logged and does not stop the wake. */
  private async applySkills(record: SandboxRecord): Promise<void> {
    if (!this.configs) return;
    try {
      const config = await this.configs.current(record.owner);
      if (config) await applyConfig(this.driver, record, config);
    } catch (error) {
      console.error(
        JSON.stringify({
          config_apply_failed: record.thread,
          error: String(error),
        }),
      );
    }
  }

  /** Writes core.env, storage.json and the shared-disk marker, keeping /etc/cloudroom as the image made it. */
  private async configure(record: SandboxRecord): Promise<void> {
    const name = containerName(record);
    const imageEnv = await this.driver.readFile(
      name,
      "/etc/cloudroom/image.env",
    );
    const ids = await this.run(
      name,
      "id -u cloudroom-agent; id -g cloudroom-agent",
    );
    const [uid, gid] = ids.trim().split(/\s+/).map(Number);
    if (!uid || !gid) throw new Error(`Unexpected agent ids: ${ids.trim()}`);
    const storage = JSON.stringify({
      agent_uid: uid,
      agent_gid: gid,
      cache_dir: "/var/lib/cloudroom-cache",
      cgroup_root: null,
      agent_sudo: true,
    });
    await this.driver.writeFiles(name, [
      {
        path: CORE_ENV,
        content: Buffer.from(
          coreEnv(record, imageEnvKeys(imageEnv?.toString("utf8") ?? "")),
        ),
        mode: 0o600,
      },
      {
        path: "/etc/cloudroom/storage.json",
        content: Buffer.from(storage),
        mode: 0o644,
      },
      { path: "/etc/cloudroom/vps", content: Buffer.alloc(0), mode: 0o644 },
    ]);
  }

  private async run(name: string, command: string): Promise<string> {
    const result = await this.driver.exec(name, command, { root: true });
    if (result.exitCode !== 0) {
      throw new Error(
        `${command} failed: ${result.output?.slice(0, 300) ?? "timed out"}`,
      );
    }
    return result.output ?? "";
  }

  private async ready(
    target: { address?: string; port: number },
    token: string,
  ): Promise<boolean> {
    if (!target.port) return false;
    try {
      const response = await fetch(`${coreOrigin(target)}/v1/ready`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2_000),
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  }

  private async waitReady(
    target: { address?: string; port: number },
    token: string,
  ): Promise<boolean> {
    const deadline = Date.now() + this.readyTimeoutMs;
    while (Date.now() < deadline) {
      if (await this.ready(target, token)) return true;
      await sleep(READY_POLL_MS);
    }
    return false;
  }
}
