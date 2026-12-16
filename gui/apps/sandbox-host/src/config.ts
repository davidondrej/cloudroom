import { join } from "node:path";
import { readJson, writeJson } from "./state.js";

export type Config = {
  /** `host:port`: "127.0.0.1:8790" on the Mac, "0.0.0.0:8790" on the VM. */
  listen: string;
  /** A bare origin: "http://127.0.0.1:8790" or "https://sandbox.example.com". */
  publicOrigin: string;
  /** "sandbox.example.com"; used only when publicOrigin is https. */
  sandboxDomain: string;
  dataDir: string;
  /** The owner's email: that user is always the owner. */
  email: string;
  /** Read once, when users.json is first made. "scrypt$<salt hex>$<key hex>". */
  passwordHash: string;
  /** Most users the host holds. */
  maxUsers: number;
  /** The existing single-VM Core, handed to the app at sign-in. */
  vm?: { url: string; token: string; gateToken?: string };
  /** Where new threads go: their own sandbox, or the single VM. */
  mode: "sandboxes" | "vm";
  driver: "runc" | "kata";
  /** Docker runtime name for kata. */
  kataRuntime: string;
  /** repository@sha256 digest. */
  image: string;
  idleMs: number;
  memoryBytes: number;
  /** Sandboxes a user may have awake at once, unless the admin page sets theirs. */
  defaultAwakeCap: number;
  /** Memory for all awake sandboxes together; globalCap(config) of them fit. */
  memoryBudgetBytes: number;
  /** Isolated sandbox network and its egress proxy. Unset: sandboxes use Docker's default bridge, unrestricted. */
  network?: { name: string; subnet: string; egressPort: number };
  /** Host folders every new sandbox sees read-only at /shared/<name>. */
  shares: { name: string; hostPath: string }[];
};

export const DEFAULTS = {
  listen: "127.0.0.1:8790",
  mode: "vm",
  driver: "runc",
  kataRuntime: "kata",
  image:
    "ghcr.io/cloudroom-dev/sandbox@sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4",
  maxUsers: 6,
  idleMs: 600_000,
  memoryBytes: 4 * 1024 ** 3,
  defaultAwakeCap: 2,
  memoryBudgetBytes: 3 * 4 * 1024 ** 3,
  shares: [] as { name: string; hostPath: string }[],
} as const;

/** How many sandboxes may be awake across all users. */
export const globalCap = (
  config: Pick<Config, "memoryBudgetBytes" | "memoryBytes">,
): number => Math.floor(config.memoryBudgetBytes / config.memoryBytes);

export const configPath = (dataDir: string) => join(dataDir, "config.json");

export function defaultDataDir(): string {
  return process.env.DATA_DIR ?? "/var/lib/sandbox-host";
}

/** Reads `${dataDir}/config.json` over DEFAULTS and validates it. A bad field throws with its name. */
export async function loadConfig(dataDir = defaultDataDir()): Promise<Config> {
  const raw = await readJson<Partial<Config>>(configPath(dataDir));
  if (!raw) throw new Error(`${configPath(dataDir)} is missing`);
  const config = {
    sandboxDomain: "",
    passwordHash: "",
    ...DEFAULTS,
    ...raw,
    dataDir,
  } as Config;
  validate(config);
  return config;
}

/** Sets one field in config.json, keeping the rest as written. */
export async function updateConfigFile(
  dataDir: string,
  patch: Partial<Config>,
): Promise<void> {
  const raw = (await readJson<Partial<Config>>(configPath(dataDir))) ?? {};
  await writeJson(configPath(dataDir), { ...raw, ...patch });
}

export function validate(config: Config): void {
  const fail = (field: string, why: string) => {
    throw new Error(`config.${field}: ${why}`);
  };
  if (!/^[^:\s]+:\d{1,5}$/.test(config.listen)) fail("listen", "use host:port");
  const origin = URL.canParse(config.publicOrigin)
    ? new URL(config.publicOrigin)
    : null;
  if (
    !origin ||
    origin.origin !== config.publicOrigin ||
    !(
      origin.protocol === "https:" ||
      (origin.protocol === "http:" &&
        origin.hostname === "127.0.0.1" &&
        origin.port)
    )
  ) {
    fail(
      "publicOrigin",
      "use https://host or http://127.0.0.1:<port>, no path",
    );
  }
  if (origin?.protocol === "https:" && !config.sandboxDomain) {
    fail("sandboxDomain", "required when publicOrigin is https");
  }
  if (typeof config.email !== "string" || !config.email.includes("@")) {
    fail("email", "must be an email address");
  }
  if (config.vm) {
    if (!URL.canParse(config.vm.url)) fail("vm.url", "must be a URL");
    if (typeof config.vm.token !== "string" || config.vm.token.length < 32) {
      fail("vm.token", "must be at least 32 characters");
    }
  }
  if (config.mode !== "sandboxes" && config.mode !== "vm") {
    fail("mode", 'use "sandboxes" or "vm"');
  }
  if (config.driver !== "runc" && config.driver !== "kata") {
    fail("driver", 'use "runc" or "kata"');
  }
  if (!config.image.includes("@sha256:")) {
    fail("image", "pin it as repository@sha256:<digest>");
  }
  if (
    !Number.isFinite(config.idleMs) ||
    (config.idleMs < 60_000 && process.env.NODE_ENV !== "test")
  ) {
    fail("idleMs", "must be at least 60000");
  }
  if (
    !Number.isInteger(config.maxUsers) ||
    config.maxUsers < 1 ||
    config.maxUsers > 50
  ) {
    fail("maxUsers", "must be an integer from 1 to 50");
  }
  if (config.network) validateNetwork(config.network, fail);
  validateShares(config.shares, fail);
  if (!Number.isFinite(config.memoryBytes) || config.memoryBytes <= 0) {
    fail("memoryBytes", "must be a positive number");
  }
  if (
    !Number.isInteger(config.defaultAwakeCap) ||
    config.defaultAwakeCap < 1 ||
    config.defaultAwakeCap > 10
  ) {
    fail("defaultAwakeCap", "must be an integer from 1 to 10");
  }
  if (
    !Number.isFinite(config.memoryBudgetBytes) ||
    config.memoryBudgetBytes < config.memoryBytes
  ) {
    fail("memoryBudgetBytes", "must be at least memoryBytes");
  }
}

function validateShares(
  shares: Config["shares"],
  fail: (field: string, why: string) => never,
): void {
  if (!Array.isArray(shares)) fail("shares", "must be a list");
  const seen = new Set<string>();
  shares.forEach((share, i) => {
    const at = `shares[${i}]`;
    if (
      typeof share?.name !== "string" ||
      !/^[a-z0-9-]{1,32}$/.test(share.name)
    ) {
      fail(`${at}.name`, "use 1 to 32 of a-z, 0-9 and -");
    }
    if (seen.has(share.name)) fail(`${at}.name`, "must be unique");
    seen.add(share.name);
    const path = share.hostPath;
    if (
      typeof path !== "string" ||
      !path.startsWith("/") ||
      path.split("/").includes("..") ||
      /[:,\0]/.test(path)
    ) {
      fail(
        `${at}.hostPath`,
        "must be an absolute path without .. , a colon or a comma",
      );
    }
  });
}

function validateNetwork(
  network: NonNullable<Config["network"]>,
  fail: (field: string, why: string) => never,
): void {
  if (
    typeof network.name !== "string" ||
    !/^[a-z0-9-]{1,32}$/.test(network.name)
  ) {
    fail("network.name", "use 1 to 32 of a-z, 0-9 and -");
  }
  const cidr = /^((?:\d{1,3}\.){3}\d{1,3})\/(\d{1,2})$/.exec(
    String(network.subnet),
  );
  const octets = cidr?.[1]?.split(".").map(Number) ?? [];
  const bits = Number(cidr?.[2]);
  if (!cidr || octets.some((octet) => octet > 255) || bits < 16 || bits > 28) {
    fail(
      "network.subnet",
      "use an IPv4 CIDR from /16 to /28, like 172.30.0.0/24",
    );
  }
  if (
    !Number.isInteger(network.egressPort) ||
    network.egressPort < 1024 ||
    network.egressPort > 65535
  ) {
    fail("network.egressPort", "must be an integer from 1024 to 65535");
  }
}

/** Why a kata host cannot start, naming everything missing, or null when it can (or the driver is runc). */
export function kataMissing(
  config: Pick<Config, "driver" | "kataRuntime">,
  runtimes: string[],
  kvm: boolean,
): string | null {
  if (config.driver !== "kata") return null;
  const missing = [
    ...(runtimes.includes(config.kataRuntime)
      ? []
      : [
          `Docker has no "${config.kataRuntime}" runtime (it has: ${runtimes.join(", ") || "none"})`,
        ]),
    ...(kvm ? [] : ["/dev/kvm is missing, so this machine cannot run VMs"]),
  ];
  return missing.length
    ? `driver "kata" cannot start: ${missing.join("; ")}. See deploy/kata.md.`
    : null;
}
