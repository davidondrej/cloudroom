import { execFile } from "node:child_process";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { isIPv4, isIPv6 } from "node:net";
import { endianness } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isLoopbackHostname } from "./loopback.js";

export const CALLER_TOKEN_HEADER = "x-cloudroom-caller";
export const CALLER_TOKEN_COOKIE = "cloudroom_caller";
export const BROWSER_AUTH_PATH = "/auth/browser";
export const CALLER_AUTH_MODES = ["local", "required"] as const;
export type CallerAuthMode = (typeof CALLER_AUTH_MODES)[number];
export const DEFAULT_CALLER_AUTH_MODE: CallerAuthMode = "required";
export const CALLER_PROOF_STATUS_HEADER = "x-cloudroom-caller-proof";
export const CALLER_PROOF_REQUIRED_CODE = "caller_proof_required";
const CALLER_PROOF_REFUSED =
  "Cloudroom refused this request because the caller could not prove it runs outside a sandbox";
const CALLER_PROOF_ADVICE =
  "If a sandboxed agent sent it, run the command outside the sandbox (the user must approve it), or switch the thread to Full access.";
export const CALLER_PROOF_REQUIRED_MESSAGE = `${CALLER_PROOF_REFUSED}. ${CALLER_PROOF_ADVICE}`;
export const CALLER_PROOF_TIMED_OUT_MESSAGE =
  "Cloudroom's caller proof timed out while Cloudroom was busy or reconnecting, so this request was not run. Wait a moment and run it again; if it keeps happening in a sandboxed thread, the sandbox may be the cause.";
export const CALLER_PROOF_DIRECTORY_NAME = "caller-proofs";
export const SERVER_CALLER_PROOF_PATH = "/api/v1/caller-proofs";
export const SERVER_READ_PROOF_PATH = "/api/v1/caller-proofs/reads";
export const DAEMON_CALLER_PROOF_PATH = "/caller-proofs";
// The other way round: the server proves to the desktop app that it is this
// OS user's Cloudroom, not another program on its port. The app sends a fresh
// challenge with each request, and the server signs it with the key in its
// proof folder (isServerProofValid).
export const SERVER_CHALLENGE_HEADER = "x-cloudroom-server-challenge";
export const SERVER_PROOF_HEADER = "x-cloudroom-server-proof";
const SERVER_KEY_FILE_NAME = "server-key";
const SERVER_KEY_PATTERN = /^[0-9a-f]{64}$/u;
const SERVER_CHALLENGE_PATTERN = /^[0-9a-f]{64}$/u;

const REDACTED = "[redacted]";
const CALLER_PROOF_URL = /https?:\/\/[^\s"'<>]*\/auth\/browser\?[^\s"'<>]*/giu;
const CALLER_COOKIE = /(cloudroom_caller=)[^\s;,)"']+/giu;
const CALLER_HEADER = /(x-cloudroom-caller\s*:\s*)[^\s,;"']+/giu;
const PROOF_CLAIM = /([?&]claim=)[^&\s"'<>]+/giu;

/** Keeps caller tokens, cookies, proof claims, and full proof URLs out of logs and error lines (H33). */
export function redactCallerCredentials(text: string): string {
  return text
    .replace(CALLER_PROOF_URL, REDACTED)
    .replace(CALLER_COOKIE, `$1${REDACTED}`)
    .replace(CALLER_HEADER, `$1${REDACTED}`)
    .replace(PROOF_CLAIM, `$1${REDACTED}`);
}

const PROOF_MAX_AGE_MS = 30_000;
const STALE_PROOF_FILE_MS = 2 * PROOF_MAX_AGE_MS;
const MAX_CLAIM_LENGTH = 64;
const TOKEN_IDLE_MS = 24 * 60 * 60 * 1000;
const MAX_TOKENS = 10_000;
const MAX_TOKEN_LENGTH = 128;
const MAX_PROOF_FILE_BYTES = 256;
const MAX_READ_PROOFS = 32;
const PROOF_ID_PATTERN = /^[0-9a-f]{12}-[0-9a-f]{32}$/u;

const OPEN_POSTS = [
  /^\/api\/v1\/caller-proofs$/u,
  /^\/api\/v1\/caller-proofs\/[^/]+$/u,
  /^\/api\/v1\/caller-proofs\/reads\/[^/]+$/u,
];

// Reads of the user's data: threads with their tool output, projects,
// environments, plugins, settings. Where the OS can't name a loopback
// caller's user (Windows), only a caller with a read proof gets them.
const DATA_READS = [
  /^\/api\/v1\/system\/config$/u,
  /^\/api\/v1\/plugins(?:\/contributions)?$/u,
  /^\/api\/v1\/projects\/[^/]+$/u,
  /^\/api\/v1\/threads$/u,
  /^\/api\/v1\/threads\/[^/]+$/u,
  /^\/api\/v1\/threads\/[^/]+\/(?:timeline|output|events|events\/wait)$/u,
  /^\/api\/v1\/environments\/[^/]+$/u,
];

// The version, and reads whose URL holds its own secret (an OAuth state, a
// random preview lease). Browsers and sandboxed preview frames make them
// and can't prove, so any local caller gets them where the OS can't tell.
const ANY_CALLER_READS = [
  /^\/api\/v1\/system\/version$/u,
  /^\/api\/v1\/cloudroom\/account\/mcp\/callback$/u,
  /^\/api\/v1\/file-previews\/[^/]+\/.+$/u,
];

const OPEN_READS = [...DATA_READS, ...ANY_CALLER_READS];

const matches = (patterns: readonly RegExp[], path: string) =>
  patterns.some((pattern) => pattern.test(path));

// The TCP connection a request arrived on (a `net.Socket`).
export interface CallerPeer {
  localAddress?: string;
  localPort?: number;
  remoteAddress?: string;
  remotePort?: number;
}

type TcpTables = readonly [tcp: string | null, tcp6: string | null];

const PROC_NET_TCP = ["/proc/net/tcp", "/proc/net/tcp6"] as const;
const IPV4_MAPPED_PREFIX = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff];

function addressBytes(text: string): number[] | null {
  const address = text.split("%")[0] ?? "";
  if (isIPv4(address)) return address.split(".").map(Number);
  if (!isIPv6(address)) return null;
  const words = (part: string | undefined) =>
    part
      ? part.split(":").flatMap((group) => {
          if (!group.includes(".")) return [Number.parseInt(group, 16)];
          const [a = 0, b = 0, c = 0, d = 0] = group.split(".").map(Number);
          return [(a << 8) | b, (c << 8) | d];
        })
      : [];
  const [head, tail] = address.split("::");
  const front = words(head);
  const back = words(tail);
  const zeros = new Array<number>(
    Math.max(0, 8 - front.length - back.length),
  ).fill(0);
  return [...front, ...zeros, ...back].flatMap((word) => [
    word >> 8,
    word & 0xff,
  ]);
}

// /proc writes an address as 32-bit words, each one in host byte order.
function procEndpoint(bytes: number[], port: number): string {
  let hex = "";
  for (let at = 0; at < bytes.length; at += 4) {
    const word = bytes.slice(at, at + 4);
    if (endianness() === "LE") word.reverse();
    hex += word.map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }
  return `${hex}:${port.toString(16).padStart(4, "0")}`.toUpperCase();
}

const tableIndexes = new WeakMap<
  TcpTables,
  Map<number, Map<string, number[]>>
>();

// Each read is parsed once per port we listen on, however many lookups share
// it, and only rows that mention that port. Rows with inode 0 (TIME_WAIT)
// have no socket behind them, so they are left out.
function indexTcpTables(
  tables: TcpTables,
  port: number,
): Map<string, number[]> {
  let byPort = tableIndexes.get(tables);
  if (byPort === undefined) {
    byPort = new Map();
    tableIndexes.set(tables, byPort);
  }
  let index = byPort.get(port);
  if (index === undefined) {
    index = new Map();
    const portText = `${procEndpoint([], port)} `;
    for (const [table, rows] of tables.entries()) {
      for (const row of rows?.split("\n") ?? []) {
        if (!row.includes(portText)) continue;
        // sl, local, remote, state, queues, timer, retransmits, uid, timeout, inode
        const fields = row.trim().split(/\s+/u);
        if (fields.length < 10 || fields[9] === "0") continue;
        const key = `${table} ${fields[1]} ${fields[2]}`;
        const owners = index.get(key) ?? [];
        owners.push(Number(fields[7]));
        index.set(key, owners);
      }
    }
    byPort.set(port, index);
  }
  return index;
}

// The uid that owns the caller's end of this connection: the one live row in
// the kernel's TCP tables whose local end is the caller and whose remote end
// is us. An IPv4 socket is listed in `tcp`, an IPv6 one (also with an
// IPv4-mapped address) in `tcp6`. Null when no row, or more than one, matches.
export function tcpConnectionOwner(
  peer: CallerPeer,
  tables: TcpTables,
): number | null {
  const { localAddress, localPort, remoteAddress, remotePort } = peer;
  if (
    localAddress === undefined ||
    localPort === undefined ||
    remoteAddress === undefined ||
    remotePort === undefined
  ) {
    return null;
  }
  const caller = addressBytes(remoteAddress);
  const ours = addressBytes(localAddress);
  if (caller === null || ours === null) return null;
  const asV6 = (bytes: number[]) =>
    bytes.length === 4 ? [...IPV4_MAPPED_PREFIX, ...bytes] : bytes;
  const asV4 = (bytes: number[]) =>
    bytes.length === 4
      ? bytes
      : IPV4_MAPPED_PREFIX.every((byte, at) => bytes[at] === byte)
        ? bytes.slice(12)
        : null;
  const callerV4 = asV4(caller);
  const oursV4 = asV4(ours);
  const index = indexTcpTables(tables, localPort);
  const owners = [
    ...(callerV4 === null || oursV4 === null
      ? []
      : (index.get(
          `0 ${procEndpoint(callerV4, remotePort)} ${procEndpoint(oursV4, localPort)}`,
        ) ?? [])),
    ...(index.get(
      `1 ${procEndpoint(asV6(caller), remotePort)} ${procEndpoint(asV6(ours), localPort)}`,
    ) ?? []),
  ];
  return owners.length === 1 ? (owners[0] ?? null) : null;
}

function readTcpTables(): TcpTables {
  const read = (path: string) => {
    try {
      return readFileSync(path, "latin1");
    } catch {
      return null;
    }
  };
  return [read(PROC_NET_TCP[0]), read(PROC_NET_TCP[1])];
}

let tableWaiters: Array<(tables: TcpTables) => void> = [];

// One read of the tables per turn of the event loop, shared by every lookup
// waiting for it, so new connections can't make us read them more often. A
// read that started before a connection opened can't vouch for it, so each
// lookup waits for the next one. Sync, like the proof file: an async read
// waits behind Node's busy thread pool (#939).
function nextTcpTables(): Promise<TcpTables> {
  return new Promise((resolve) => {
    if (tableWaiters.push(resolve) > 1) return;
    setImmediate(() => {
      const waiters = tableWaiters;
      tableWaiters = [];
      const tables = readTcpTables();
      for (const waiter of waiters) waiter(tables);
    });
  });
}

const LSOF = "/usr/sbin/lsof";
const LSOF_TIMEOUT_MS = 5_000;
const LSOF_KILL_GRACE_MS = 1_000;
const LSOF_ABANDON_MS = 30_000;
let warnedAbandonedLsof = false;
const LSOF_MAX_BYTES = 8 * 1024 * 1024;

// One form for an address however it is written: `[::1]`, `::ffff:127.0.0.1`.
function comparableAddress(text: string): string | null {
  const bytes = addressBytes(text.replace(/^\[|\]$/gu, ""));
  if (bytes === null) return null;
  const mapped =
    bytes.length === 16 &&
    IPV4_MAPPED_PREFIX.every((byte, at) => bytes[at] === byte);
  return (mapped ? bytes.slice(12) : bytes).join(".");
}

// Programs that run as the user and connect to this computer's loopback for a
// VM or container (Docker Desktop, OrbStack, Podman's gvproxy, Lima and Colima,
// QEMU, UTM, VirtualBox), so their sockets hide who really called (#3909).
// Prefixes, as the OS may cut a name short.
const VM_RELAY_COMMAND =
  /^(?:com\.docker\.|vpnkit|orbstack|gvproxy|limactl|qemu-system|qemulauncher|vboxheadless|virtualboxvm)/iu;

// macOS has no table of socket owners. `lsof -u <uid> -Fcn` lists that user's
// processes, a `c<command>` line each, and under each its sockets, one
// `n<from>:<port>-><to>:<port>` line each. The caller runs as that user only
// when its end of this connection is listed: from the caller, to us, and not
// in a VM relay. Anything else, an empty listing included, is no.
export function lsofListsCaller(peer: CallerPeer, listing: string): boolean {
  const { localAddress, localPort, remoteAddress, remotePort } = peer;
  if (
    localAddress === undefined ||
    localPort === undefined ||
    remoteAddress === undefined ||
    remotePort === undefined
  ) {
    return false;
  }
  const caller = comparableAddress(remoteAddress);
  const ours = comparableAddress(localAddress);
  if (caller === null || ours === null) return false;
  const callersEnd = (line: string) => {
    if (!line.startsWith("n") || /[\r\u2028\u2029]/u.test(line)) return false;
    const toColon = line.lastIndexOf(":");
    const toPort = line.slice(toColon + 1);
    if (!/^\d+$/u.test(toPort)) return false;
    // The rightmost complete arrow wins, as it did with the greedy groups.
    // Scanning backward keeps that behavior without regex backtracking.
    let arrow = line.lastIndexOf("->");
    while (arrow !== -1) {
      let fromPortStart = arrow;
      while (
        fromPortStart > 0 &&
        line.charCodeAt(fromPortStart - 1) >= 48 &&
        line.charCodeAt(fromPortStart - 1) <= 57
      ) {
        fromPortStart--;
      }
      const fromColon = fromPortStart - 1;
      if (
        arrow + 2 < toColon &&
        fromPortStart < arrow &&
        fromColon > 1 &&
        line[fromColon] === ":"
      ) {
        return (
          Number(line.slice(fromPortStart, arrow)) === remotePort &&
          Number(toPort) === localPort &&
          comparableAddress(line.slice(1, fromColon)) === caller &&
          comparableAddress(line.slice(arrow + 2, toColon)) === ours
        );
      }
      arrow = line.lastIndexOf("->", arrow - 1);
    }
    return false;
  };
  // A socket a relay shares with another process is still the relay's.
  let relay = false;
  let listed = false;
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) relay = false;
    else if (line.startsWith("c")) relay = VM_RELAY_COMMAND.test(line.slice(1));
    else if (callersEnd(line)) {
      if (relay) return false;
      listed = true;
    }
  }
  return listed;
}

// `failed`: lsof exited but printed an error, such as not being able to list
// processes, so an empty listing doesn't mean another user (#2435).
type LsofListing = { failed: boolean; text: string } | null;

interface LsofQueue {
  running: boolean;
  stuck: boolean;
  waiting: Array<(listing: LsofListing) => void>;
}

const lsofQueues = new Map<number, LsofQueue>();

// A listing, or null when lsof didn't run to its own exit (killed at the
// timeout, stuck, failed to start): no answer for this connection, so the
// read is refused and the next one on it checks again (#2203).
function runLsof(port: number, uid: number, queue: LsofQueue): void {
  let waiters = queue.waiting;
  queue.waiting = [];
  const answer = (listing: LsofListing) => {
    for (const waiter of waiters) waiter(listing);
    waiters = [];
  };
  // execFile only calls back once lsof exits, and one stuck in the kernel
  // outlives its kill. Until it exits, reads are refused instead of waiting.
  const overdue = setTimeout(() => {
    queue.stuck = true;
    answer(null);
    for (const waiter of queue.waiting.splice(0)) waiter(null);
  }, LSOF_TIMEOUT_MS + LSOF_KILL_GRACE_MS);
  const child = execFile(
    LSOF,
    ["-nP", "-a", "-u", String(uid), `-iTCP:${port}`, "-Fcn"],
    {
      killSignal: "SIGKILL",
      maxBuffer: LSOF_MAX_BYTES,
      timeout: LSOF_TIMEOUT_MS,
    },
    // lsof exits 1 when it lists nothing; any exit code is its answer. Its
    // errors start "lsof: ", its warnings "lsof: WARNING".
    (error, stdout, stderr) =>
      answer(
        error === null || typeof error.code === "number"
          ? {
              failed: error !== null && /^lsof: (?!WARNING)/mu.test(stderr),
              text: stdout,
            }
          : null,
      ),
  );
  // The slot stays taken until lsof is really gone, so a failed kill can't
  // start a second one on this port. One still alive 30 s after its kill
  // gives the slot up anyway, so a fresh lookup can try again.
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(overdue);
    clearTimeout(abandon);
    queue.stuck = false;
    answer(null);
    if (queue.waiting.length > 0) runLsof(port, uid, queue);
    else queue.running = false;
  };
  const abandon = setTimeout(() => {
    if (!warnedAbandonedLsof) {
      warnedAbandonedLsof = true;
      console.warn("Cloudroom caller check: lsof did not exit after its kill");
    }
    release();
  }, LSOF_TIMEOUT_MS + LSOF_ABANDON_MS);
  child.once("close", release);
}

// One lsof at a time per port (about 70 ms on a busy Mac), shared by every
// lookup that was waiting when it started. A run that started before a
// connection opened can't vouch for it, so later lookups wait for the next.
function nextLsofListing(port: number, uid: number): Promise<LsofListing> {
  const queue = lsofQueues.get(port) ?? {
    running: false,
    stuck: false,
    waiting: [],
  };
  lsofQueues.set(port, queue);
  if (queue.stuck) return Promise.resolve(null);
  return new Promise((resolve) => {
    queue.waiting.push(resolve);
    if (queue.running) return;
    queue.running = true;
    setImmediate(() => runLsof(port, uid, queue));
  });
}

const peerUserChecks = new WeakMap<CallerPeer, Promise<boolean | null>>();

// Linux names each socket's owner, and on macOS lsof lists this user's
// sockets. Elsewhere (Windows) nothing cheap says who a loopback caller is.
function osUserCheckable(): boolean {
  const { platform } = process;
  return (
    (platform === "linux" || platform === "darwin") &&
    process.getuid !== undefined
  );
}

// Every OS account on a computer can reach its loopback, so the open reads
// need a caller that runs as this OS user. One lookup per connection. Null
// when lsof gave no answer or failed (#2435). Only where osUserCheckable().
function runsAsThisOsUser(peer: CallerPeer): Promise<boolean | null> {
  const uid = process.getuid!();
  const { platform } = process;
  let check = peerUserChecks.get(peer);
  if (check === undefined) {
    check =
      platform === "linux"
        ? nextTcpTables().then(
            (tables) => tcpConnectionOwner(peer, tables) === uid,
          )
        : peer.localPort === undefined
          ? Promise.resolve(false)
          : nextLsofListing(peer.localPort, uid).then((listing) => {
              if (listing === null) {
                peerUserChecks.delete(peer);
                return null;
              }
              // A failed run stays refused on this socket, as before, but says busy.
              return (
                lsofListsCaller(peer, listing.text) ||
                (listing.failed ? null : false)
              );
            });
    peerUserChecks.set(peer, check);
  }
  return check;
}

// The requests a caller without a token may make. The Mac's server and a
// remote machine's agent proxy both use this list. `peer` is the loopback
// connection the request came on; null skips the OS user check (no socket,
// or a request from another computer). `readProven`: the caller sent a read
// token, so it can read the proof folder. "unanswered" is an open read whose
// OS user check got no answer (a busy Mac), not a sandboxed caller (#2435).
// Windows runs Read-only computer access commands at Low integrity with no
// loopback block, so there a caller without a read token gets no user data.
export async function checkOpenWithoutCallerProof(
  method: string,
  path: string,
  peer: CallerPeer | null,
  readProven = false,
): Promise<"open" | "refused" | "unanswered"> {
  const verb = method.toUpperCase();
  if (verb === "POST") {
    return matches(OPEN_POSTS, path) ? "open" : "refused";
  }
  if ((verb !== "GET" && verb !== "HEAD") || !matches(OPEN_READS, path)) {
    return "refused";
  }
  if (peer === null || readProven) return "open";
  if (!osUserCheckable()) {
    return matches(ANY_CALLER_READS, path) ? "open" : "refused";
  }
  const sameUser = await runsAsThisOsUser(peer);
  return sameUser === null ? "unanswered" : sameUser ? "open" : "refused";
}

export async function isOpenWithoutCallerProof(
  method: string,
  path: string,
  peer: CallerPeer | null,
  readProven = false,
): Promise<boolean> {
  return (
    (await checkOpenWithoutCallerProof(method, path, peer, readProven)) ===
    "open"
  );
}

/** A read of the user's data that a read token opens (`createCallerProofFetch`). */
function isDataRead(method: string, path: string): boolean {
  const verb = method.toUpperCase();
  return (verb === "GET" || verb === "HEAD") && matches(DATA_READS, path);
}

export interface StartedCallerProof {
  claim: string;
  directory: string;
  id: string;
}

export interface StartedReadProof {
  directory: string;
  id: string;
}

export interface CallerProofIssuer {
  readonly directory: string;
  start(): StartedCallerProof;
  finish(id: string, claim: string): Promise<string | null>;
  /**
   * A read proof: the issuer writes a one-time secret to `<directory>/<id>`,
   * and a caller that can read it trades it for a read token. Null when the
   * file can't be written.
   */
  startRead(): StartedReadProof | null;
  finishRead(id: string, secret: string): string | null;
  /**
   * The answer to the desktop app's server challenge on a request that came in
   * on `socket` (isServerProofValid). Null for a missing or bad challenge, or
   * when there is no socket or no key.
   */
  serverProof(
    challenge: string | undefined,
    socket: Pick<CallerPeer, "localAddress" | "localPort"> | undefined,
  ): string | null;
  /** A full token: any request. Read tokens never pass. */
  verify(token: string | undefined): boolean;
  /** A read token or a full one: the open reads. */
  verifyRead(token: string | undefined): boolean;
  /** True for a token this process issued to its own code, like the phone relay. */
  isInternal(token: string | undefined): boolean;
  issueInternal(): string;
}

interface CreateCallerProofIssuerArgs {
  dataDir: string;
  now?: () => number;
}

function ownedByThisUser(stats: Stats): boolean {
  const uid = process.getuid?.();
  return uid === undefined || stats.uid === uid;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

async function prepareProofDirectory(dataDir: string): Promise<string> {
  const directory = join(dataDir, CALLER_PROOF_DIRECTORY_NAME);
  const existing = await lstat(directory).catch(() => null);
  if (existing !== null && !existing.isDirectory()) {
    await rm(directory, { force: true });
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const prepared = await lstat(directory);
  if (!prepared.isDirectory() || !ownedByThisUser(prepared)) {
    throw new Error(`${directory} must be a directory owned by this user`);
  }
  await chmod(directory, 0o700);
  const staleBefore = Date.now() - STALE_PROOF_FILE_MS;
  for (const entry of await readdir(directory)) {
    if (entry === SERVER_KEY_FILE_NAME) continue;
    const path = join(directory, entry);
    const stats = await lstat(path).catch(() => null);
    if (stats !== null && stats.mtimeMs < staleBefore) {
      await rm(path, { force: true, recursive: true });
    }
  }
  ensureServerKey(directory);
  return directory;
}

function readServerKey(directory: string): Buffer | null {
  const text = readProofFile(join(directory, SERVER_KEY_FILE_NAME));
  return text !== null && SERVER_KEY_PATTERN.test(text)
    ? Buffer.from(text, "hex")
    : null;
}

// One key for every Cloudroom process of this data folder, made once. Both
// sides read the file each time, so a key made by another process just wins.
// Best effort: without a key the server can't sign, and the app refuses it.
function ensureServerKey(directory: string): void {
  if (readServerKey(directory) !== null) return;
  const path = join(directory, SERVER_KEY_FILE_NAME);
  try {
    // Only when there is no file yet, so two processes starting at once never replace each other's key.
    writeFileSync(path, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
    });
    return;
  } catch {
    // A file is there: another process's key, or a bad one that is replaced below.
  }
  if (readServerKey(directory) !== null) return;
  const fresh = `${path}-${randomBytes(8).toString("hex")}`;
  try {
    writeFileSync(fresh, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
    });
    rmSync(path, { force: true, recursive: true });
    renameSync(fresh, path);
  } catch {
    rmSync(fresh, { force: true });
  }
}

// Names the local end of the connection, so a program on another address or
// port can't pass the app's request on to a real Cloudroom and reuse the answer.
function signServerChallenge(
  key: Buffer,
  challenge: string,
  address: string,
  port: number,
): string {
  return createHmac("sha256", key)
    .update(`${challenge} ${address} ${port}`)
    .digest("base64url");
}

// Sync on purpose: microseconds on a tiny local file. Async calls wait in
// Node's shared thread pool behind compression, file reads, and DNS; on a busy
// Mac that held a proof for 40+ s while plain reads stayed fast (#939).
// O_NONBLOCK keeps a FIFO planted at the path from blocking the event loop.
function readProofFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (
      !stats.isFile() ||
      stats.nlink !== 1 ||
      stats.size > MAX_PROOF_FILE_BYTES ||
      !ownedByThisUser(stats)
    ) {
      return null;
    }
    const buffer = Buffer.alloc(MAX_PROOF_FILE_BYTES + 1);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.toString("utf8", 0, bytes);
  } finally {
    closeSync(fd);
  }
}

export async function createCallerProofIssuer(
  args: CreateCallerProofIssuerArgs,
): Promise<CallerProofIssuer> {
  const now = args.now ?? Date.now;
  const directory = await prepareProofDirectory(args.dataDir);
  const secret = randomBytes(32);
  const finished = new Map<string, number>();
  const tokens = new Map<string, number>();
  const readTokens = new Map<string, number>();
  const internalTokens = new Set<string>();
  // Open read proofs: ID → when it started and the SHA-256 of its secret.
  const readProofs = new Map<string, { at: number; secret: string }>();

  const sign = (id: string) =>
    createHmac("sha256", secret).update(id).digest("base64url");

  const newId = () =>
    `${now().toString(16).padStart(12, "0")}-${randomBytes(16).toString("hex")}`;

  const issue = (into: Map<string, number>): string => {
    const token = randomBytes(32).toString("base64url");
    into.set(sha256(token), now());
    while (into.size > MAX_TOKENS) {
      const oldest = into.keys().next().value;
      if (oldest === undefined) break;
      into.delete(oldest);
    }
    return token;
  };

  // Moves a live token to the back, so the oldest idle ones go first.
  const touch = (from: Map<string, number>, key: string): boolean => {
    const lastUsedAt = from.get(key);
    if (lastUsedAt === undefined) return false;
    from.delete(key);
    if (now() - lastUsedAt > TOKEN_IDLE_MS) return false;
    from.set(key, now());
    return true;
  };

  const verify = (token: string | undefined): boolean => {
    if (token === undefined || token.length > MAX_TOKEN_LENGTH) return false;
    const key = sha256(token);
    return internalTokens.has(key) || touch(tokens, key);
  };

  const dropReadProof = (id: string) => {
    readProofs.delete(id);
    try {
      unlinkSync(join(directory, id));
    } catch {
      // Already gone; a stale file is swept at startup.
    }
  };

  return {
    directory,
    start() {
      const id = newId();
      return { claim: sign(id), directory, id };
    },
    async finish(id, claim) {
      if (
        !PROOF_ID_PATTERN.test(id) ||
        claim.length > MAX_CLAIM_LENGTH ||
        !sameText(claim, sign(id))
      ) {
        return null;
      }
      const age = now() - Number.parseInt(id.slice(0, 12), 16);
      for (const [usedId, usedAt] of finished) {
        if (now() - usedAt > PROOF_MAX_AGE_MS) finished.delete(usedId);
      }
      if (age < 0 || age > PROOF_MAX_AGE_MS || finished.has(id)) return null;
      finished.set(id, now());
      const path = join(directory, id);
      if (readProofFile(path) !== id) {
        finished.delete(id);
        return null;
      }
      try {
        unlinkSync(path);
      } catch {
        // The caller removes it too; a stale file is swept at startup.
      }
      return issue(tokens);
    },
    startRead() {
      for (const [id, proof] of readProofs) {
        if (now() - proof.at > PROOF_MAX_AGE_MS) dropReadProof(id);
      }
      while (readProofs.size >= MAX_READ_PROOFS) {
        const oldest = readProofs.keys().next().value;
        if (oldest === undefined) break;
        dropReadProof(oldest);
      }
      const id = newId();
      const value = randomBytes(32).toString("base64url");
      // Sync, like the proof reads (#939). `wx` never follows or reuses a
      // file someone else put at this name.
      try {
        writeFileSync(join(directory, id), value, { flag: "wx", mode: 0o600 });
      } catch {
        return null;
      }
      readProofs.set(id, { at: now(), secret: sha256(value) });
      return { directory, id };
    },
    finishRead(id, value) {
      const proof = readProofs.get(id);
      if (proof === undefined) return null;
      // One try, right or wrong.
      dropReadProof(id);
      if (
        value.length > MAX_CLAIM_LENGTH ||
        now() - proof.at > PROOF_MAX_AGE_MS ||
        !sameText(sha256(value), proof.secret)
      ) {
        return null;
      }
      return issue(readTokens);
    },
    serverProof(challenge, socket) {
      const address =
        socket?.localAddress === undefined
          ? null
          : comparableAddress(socket.localAddress);
      if (
        challenge === undefined ||
        !SERVER_CHALLENGE_PATTERN.test(challenge) ||
        address === null ||
        socket?.localPort === undefined
      ) {
        return null;
      }
      const key = readServerKey(directory);
      return key === null
        ? null
        : signServerChallenge(key, challenge, address, socket.localPort);
    },
    verify,
    verifyRead(token) {
      return (
        verify(token) ||
        (token !== undefined &&
          token.length <= MAX_TOKEN_LENGTH &&
          touch(readTokens, sha256(token)))
      );
    },
    isInternal(token) {
      return (
        token !== undefined &&
        token.length <= MAX_TOKEN_LENGTH &&
        internalTokens.has(sha256(token))
      );
    },
    issueInternal() {
      const token = randomBytes(32).toString("base64url");
      internalTokens.add(sha256(token));
      return token;
    },
  };
}

// A read proof's challenge has no claim (`read`): its secret is in the file.
function parseStartedProof(
  value: unknown,
  read: boolean,
): StartedCallerProof | null {
  if (typeof value !== "object" || value === null) return null;
  const { claim, directory, id } = value as Record<string, unknown>;
  const claimOk = read
    ? claim === undefined
    : typeof claim === "string" &&
      claim.length > 0 &&
      claim.length <= MAX_CLAIM_LENGTH;
  if (
    !claimOk ||
    typeof directory !== "string" ||
    typeof id !== "string" ||
    !PROOF_ID_PATTERN.test(id) ||
    !isAbsolute(directory) ||
    basename(directory) !== CALLER_PROOF_DIRECTORY_NAME
  ) {
    return null;
  }
  return { claim: typeof claim === "string" ? claim : "", directory, id };
}

async function isOwnedDirectory(path: string): Promise<boolean> {
  const stats = await lstat(path).catch(() => null);
  return stats !== null && stats.isDirectory() && ownedByThisUser(stats);
}

export interface ProveLocalCallerArgs {
  baseUrl: string;
  fetch?: typeof fetch;
  proofPath: string;
  signal?: AbortSignal;
}

// A machine daemon's agent proxy listens on a new port each start. It writes
// that URL here so room-cli in a plain shell, cron or launchd job finds it
// without thread env (#1564).
export const MACHINE_PROXY_URL_FILE_NAME = "machine-proxy-url";

export function readMachineProxyUrl(dataDir: string): string | null {
  const raw = readProofFile(join(dataDir, MACHINE_PROXY_URL_FILE_NAME))?.trim();
  return raw !== undefined && isLocalCallerProofTarget(raw)
    ? new URL(raw).origin
    : null;
}

export function isLocalCallerProofTarget(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "http:" && isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export interface StartLocalCallerProofArgs {
  baseUrl: string;
  fetch?: typeof fetch;
  proofPath?: string;
  signal?: AbortSignal;
}

// Starts a proof and leaves it open for someone else to redeem, such as the
// browser sign-in route the launcher prints. It writes the proof file the
// server checks, but never finishes the proof or removes the file.
export async function startLocalCallerProof(
  args: StartLocalCallerProofArgs,
): Promise<StartedCallerProof | null> {
  if (!isLocalCallerProofTarget(args.baseUrl)) return null;
  const fetchImpl = args.fetch ?? fetch;
  try {
    const startResponse = await fetchImpl(
      new URL(args.proofPath ?? SERVER_CALLER_PROOF_PATH, args.baseUrl),
      {
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
        method: "POST",
        redirect: "error",
        ...(args.signal ? { signal: args.signal } : {}),
      },
    );
    if (!startResponse.ok) return null;
    const started = parseStartedProof(await startResponse.json(), false);
    if (started === null || !(await isOwnedDirectory(started.directory))) {
      return null;
    }
    await writeFile(join(started.directory, started.id), started.id, {
      flag: "wx",
      mode: 0o600,
    });
    return started;
  } catch {
    return null;
  }
}

// `failed` names the step that failed, for the refusal's message (#3072).
// `noChallenge`: the server offered none, like one without read proofs.
type ProofAttempt =
  | { token: string }
  | { retry: string }
  | { failed: string; noChallenge?: true }
  | null;

// A sandbox's answer to a write; a full disk is not one.
const SANDBOX_WRITE_ERRORS = new Set(["EACCES", "EPERM", "EROFS"]);

// A write proof writes the challenge's file; a read proof (`read`) reads the
// secret the server wrote there, which earns only a read token.
async function attemptProof(
  args: ProveLocalCallerArgs,
  read = false,
): Promise<ProofAttempt> {
  if (!isLocalCallerProofTarget(args.baseUrl)) {
    return { failed: `${args.baseUrl} is not a loopback http address` };
  }
  const fetchImpl = args.fetch ?? fetch;
  const post = (path: string, body: unknown) =>
    fetchImpl(new URL(path, args.baseUrl), {
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
      method: "POST",
      redirect: "error",
      ...(args.signal ? { signal: args.signal } : {}),
    });
  const finish = async (
    id: string,
    body: { claim: string } | { secret: string },
  ): Promise<ProofAttempt> => {
    const finishResponse = await post(`${args.proofPath}/${id}`, body);
    if (!finishResponse.ok) {
      return { retry: `was refused (${finishResponse.status})` };
    }
    const answer: unknown = await finishResponse.json();
    const token =
      typeof answer === "object" && answer !== null
        ? (answer as { token?: unknown }).token
        : undefined;
    return typeof token === "string" ? { token } : null;
  };
  try {
    const startResponse = await post(args.proofPath, {});
    const started = startResponse.ok
      ? parseStartedProof(await startResponse.json(), read)
      : null;
    if (started === null) {
      return {
        failed: `its ${read ? "read " : ""}proof request got no challenge (HTTP ${startResponse.status})`,
        noChallenge: true,
      };
    }
    if (!(await isOwnedDirectory(started.directory))) {
      return { failed: `it found no folder it owns at ${started.directory}` };
    }
    const filePath = join(started.directory, started.id);
    if (read) {
      const secret = readProofFile(filePath);
      return secret === null
        ? {
            failed: `it could not read ${filePath}, so it most likely runs in a sandbox that hides Cloudroom's data, such as a Read-only computer access command`,
          }
        : await finish(started.id, { secret });
    }
    try {
      await writeFile(filePath, started.id, { flag: "wx", mode: 0o600 });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      // The agent's own view of its access can be wrong; this write is not (#3072).
      return {
        failed: `it could not write in ${started.directory} (${code})${SANDBOX_WRITE_ERRORS.has(code) ? ", so it most likely runs in a sandbox, even if its thread shows Full access" : ""}`,
      };
    }
    try {
      return await finish(started.id, { claim: started.claim });
    } finally {
      await unlink(filePath).catch(() => {});
    }
  } catch (error) {
    const timedOut =
      args.signal?.aborted === true ||
      (error instanceof Error && error.name.endsWith("TimeoutError"));
    return timedOut ? { retry: "timed out" } : null;
  }
}

export async function proveLocalCaller(
  args: ProveLocalCallerArgs,
): Promise<string | null> {
  const attempt = await attemptProof(args);
  return attempt !== null && "token" in attempt ? attempt.token : null;
}

// What a connection to this host can reach: `localhost` is either loopback.
function connectableAddresses(hostname: string): string[] {
  const host = hostname.toLowerCase();
  return host === "localhost" ? ["127.0.0.1", "::1"] : [host];
}

export function newServerChallenge(): string {
  return randomBytes(32).toString("hex");
}

/**
 * True when `proof` answers `challenge` for the server at `serverUrl` with the
 * key in this app's own data folder: the server is this OS user's Cloudroom.
 * Sandboxed agents and other OS accounts can't read that folder, so a program
 * of theirs that holds the port can't answer.
 */
export function isServerProofValid(args: {
  challenge: string;
  /** This app's own data folder, never one a server names. */
  dataDir: string;
  proof: string | null | undefined;
  serverUrl: string;
}): boolean {
  const { proof } = args;
  if (typeof proof !== "string" || !isLocalCallerProofTarget(args.serverUrl)) {
    return false;
  }
  const directory = join(args.dataDir, CALLER_PROOF_DIRECTORY_NAME);
  let folder: Stats;
  try {
    folder = lstatSync(directory);
  } catch {
    return false;
  }
  if (!folder.isDirectory() || !ownedByThisUser(folder)) return false;
  const key = readServerKey(directory);
  if (key === null) return false;
  const url = new URL(args.serverUrl);
  const port = Number(url.port || 80);
  return connectableAddresses(url.hostname).some((candidate) => {
    const address = comparableAddress(candidate);
    return (
      address !== null &&
      sameText(proof, signServerChallenge(key, args.challenge, address, port))
    );
  });
}

/** The server answered, but not as this user's Cloudroom. */
export class ServerProofError extends Error {
  override name = "ServerProofError";
}

/**
 * `fetchImpl` for this computer's own server: each loopback request carries a
 * fresh server challenge, and a reply without the right answer is dropped with
 * a ServerProofError. Other addresses pass as they are.
 */
export function createServerProofFetch(
  dataDir: () => string,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = requestUrl(input);
    if (url === null || !isLocalCallerProofTarget(url.origin)) {
      return fetchImpl(input, init);
    }
    const challenge = newServerChallenge();
    const headers = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    new Headers(init?.headers).forEach((value, name) => {
      headers.set(name, value);
    });
    headers.set(SERVER_CHALLENGE_HEADER, challenge);
    const response = await fetchImpl(input, { ...init, headers });
    if (
      isServerProofValid({
        challenge,
        dataDir: dataDir(),
        proof: response.headers.get(SERVER_PROOF_HEADER),
        serverUrl: url.origin,
      })
    ) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    throw new ServerProofError(
      `${url.origin} answered, but could not prove it is this user's Cloudroom`,
    );
  };
  return wrapped as typeof fetch;
}

export const CALLER_PROOF_WAIT_MS = 50_000;
const FIRST_PROOF_RETRY_DELAY_MS = 1_000;
const FAILED_PROOF_RETRY_MS = 2_000;

interface ProofResult {
  failure?: string;
  noChallenge?: boolean;
  timedOut?: boolean;
  token: string | null;
}

async function proveWithRetries(
  baseUrl: string,
  fetchImpl: typeof fetch,
  proofPath: string,
  stop: AbortSignal,
  read: boolean,
): Promise<ProofResult> {
  const deadline = Date.now() + CALLER_PROOF_WAIT_MS;
  let warned = false;
  for (let delay = FIRST_PROOF_RETRY_DELAY_MS; ; delay *= 2) {
    const startedAt = Date.now();
    // No 30 s cap per attempt: time queued on a busy server before it issues
    // the challenge counted against that cap, so every attempt was aborted
    // even when the server would have accepted it (#939). A proof that really
    // got too old is refused, and that retries.
    const attempt = await attemptProof(
      {
        baseUrl,
        fetch: fetchImpl,
        proofPath,
        signal: AbortSignal.any([
          AbortSignal.timeout(Math.max(deadline - Date.now(), 1)),
          stop,
        ]),
      },
      read,
    );
    if (attempt === null) return { token: null };
    if ("failed" in attempt) {
      return {
        failure: attempt.failed,
        ...(attempt.noChallenge ? { noChallenge: true } : {}),
        token: null,
      };
    }
    if ("token" in attempt) {
      if (warned) console.warn("Cloudroom caller proof succeeded on retry");
      return { token: attempt.token };
    }
    if (stop.aborted) return { token: null };
    warned = true;
    const retrying = Date.now() + delay < deadline;
    console.warn(
      `Cloudroom caller proof ${attempt.retry}; ${retrying ? `retrying in ${delay / 1_000} s` : "giving up"}`,
    );
    if (!retrying) {
      // A refusal counts as a timeout when a busy server used up the budget,
      // such as a proof that aged past 30 s on its way through (#1285).
      const timedOut =
        attempt.retry === "timed out" ||
        deadline - Date.now() < Date.now() - startedAt;
      return {
        failure: `its proof file ${attempt.retry} on the last try`,
        timedOut,
        token: null,
      };
    }
    await sleep(delay, undefined, { signal: stop }).catch(() => {});
    if (stop.aborted) return { token: null };
  }
}

interface CachedCallerToken {
  proof: Promise<ProofResult>;
  settledAt?: number;
  value?: string | null;
  // Requests waiting for this proof. It stops once the last one is aborted; one without a signal never leaves (#2446).
  waiting: number;
  stop: AbortController;
}

interface ProvenTokenOptions {
  force?: boolean;
  proofPath?: string;
  // A read proof, for a read token (SERVER_READ_PROOF_PATH unless `proofPath`).
  read?: boolean;
  rejected?: string | null;
}

// Each origin's full token, and apart from it, its read token.
const callerTokens = new Map<string, CachedCallerToken>();
const readTokens = new Map<string, CachedCallerToken>();

function keepsCachedToken(
  cached: CachedCallerToken,
  options: ProvenTokenOptions,
): boolean {
  if (cached.value === undefined) return true;
  if (cached.value === null) {
    return (
      options.force !== true &&
      Date.now() - (cached.settledAt ?? 0) < FAILED_PROOF_RETRY_MS
    );
  }
  if (options.force === true) return false;
  return !("rejected" in options) || cached.value !== options.rejected;
}

function provenProof(
  origin: string,
  fetchImpl: typeof fetch,
  options: ProvenTokenOptions = {},
  signal?: AbortSignal,
): Promise<ProofResult> {
  const read = options.read === true;
  const cache = read ? readTokens : callerTokens;
  let entry = cache.get(origin);
  if (entry === undefined || !keepsCachedToken(entry, options)) {
    const stop = new AbortController();
    const created: CachedCallerToken = {
      proof: proveWithRetries(
        origin,
        fetchImpl,
        options.proofPath ??
          (read ? SERVER_READ_PROOF_PATH : SERVER_CALLER_PROOF_PATH),
        stop.signal,
        read,
      ).then((result) => {
        created.value = result.token;
        created.settledAt = Date.now();
        return result;
      }),
      waiting: 0,
      stop,
    };
    cache.set(origin, created);
    entry = created;
  }
  if (entry.value !== undefined) return entry.proof;
  entry.waiting += 1;
  return signal === undefined
    ? entry.proof
    : waitForProof(cache, origin, entry, signal);
}

// An aborted request stops waiting at once, like fetch; the proof stops when no request waits for it.
function waitForProof(
  cache: Map<string, CachedCallerToken>,
  origin: string,
  entry: CachedCallerToken,
  signal: AbortSignal,
): Promise<ProofResult> {
  return new Promise((resolve, reject) => {
    const leave = () => {
      reject(signal.reason);
      entry.waiting -= 1;
      if (entry.waiting > 0 || entry.value !== undefined) return;
      entry.stop.abort();
      // Not a failed proof: the next request proves afresh.
      if (cache.get(origin) === entry) cache.delete(origin);
    };
    if (signal.aborted) {
      leave();
      return;
    }
    signal.addEventListener("abort", leave, { once: true });
    void entry.proof
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", leave));
  });
}

async function provenToken(
  origin: string,
  fetchImpl: typeof fetch,
  options: ProvenTokenOptions = {},
): Promise<string | null> {
  return (await provenProof(origin, fetchImpl, options)).token;
}

function requestUrl(input: Parameters<typeof fetch>[0]): URL | null {
  try {
    return new URL(input instanceof Request ? input.url : String(input));
  } catch {
    return null;
  }
}

export function canReplay(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
): boolean {
  // A Request's own body can be read only once; one without a body can go again.
  if (input instanceof Request && input.body !== null) return false;
  const body = init?.body;
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof URLSearchParams ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof Blob ||
    body instanceof FormData
  );
}

function withCallerToken(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  token: string | null | undefined,
): RequestInit | undefined {
  if (token === null || token === undefined) return init;
  const headers = new Headers(
    input instanceof Request ? input.headers : undefined,
  );
  new Headers(init?.headers).forEach((value, name) => {
    headers.set(name, value);
  });
  headers.set(CALLER_TOKEN_HEADER, token);
  return { ...init, headers };
}

export function isCallerProofRequired(response: Response): boolean {
  const status = response.headers.get(CALLER_PROOF_STATUS_HEADER);
  return (
    response.status === 401 && (status === "required" || status === "invalid")
  );
}

function callerProofRefusal(message: string): Response {
  return new Response(
    JSON.stringify({ code: CALLER_PROOF_REQUIRED_CODE, message }),
    {
      headers: {
        "content-type": "application/json",
        [CALLER_PROOF_STATUS_HEADER]: "required",
      },
      status: 401,
    },
  );
}

// A refusal after this request's own proof timed out says Cloudroom was busy
// or reconnecting, instead of the sandbox advice (#1285). One whose proof
// failed at a known step names it, so an agent learns its real access (#3072).
async function explainFailedProof(
  proof: ProofResult | undefined,
  response: Response,
): Promise<Response> {
  const message =
    proof?.timedOut === true
      ? CALLER_PROOF_TIMED_OUT_MESSAGE
      : proof?.failure === undefined
        ? null
        : `${CALLER_PROOF_REFUSED}: ${proof.failure}. ${CALLER_PROOF_ADVICE}`;
  if (message === null || !isCallerProofRequired(response)) return response;
  // The server's own busy refusal of a read (#2435) stays: it says to retry.
  if (message !== CALLER_PROOF_TIMED_OUT_MESSAGE) {
    const said = (await response
      .clone()
      .json()
      .catch(() => null)) as { message?: unknown } | null;
    if (said?.message === CALLER_PROOF_TIMED_OUT_MESSAGE) return response;
  }
  await response.body?.cancel().catch(() => {});
  return callerProofRefusal(message);
}

// A read of the user's data without a full token at hand goes with a read
// token, proved when the server asks (Windows): a sandbox that can read
// Cloudroom's data folder but not write it keeps these reads. Undefined
// sends the request the usual way: a server without read proofs, or a
// failure that a write proof may still get past.
async function readWithReadToken(
  fetchImpl: typeof fetch,
  origin: string,
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  signal: AbortSignal | undefined,
): Promise<Response | undefined> {
  const held = readTokens.has(origin)
    ? await provenProof(origin, fetchImpl, { read: true }, signal)
    : undefined;
  const sent = held?.token ?? undefined;
  const response = await fetchImpl(input, withCallerToken(input, init, sent));
  if (!isCallerProofRequired(response) || !canReplay(input, init)) {
    return response;
  }
  const fresh = await provenProof(
    origin,
    fetchImpl,
    { read: true, rejected: sent ?? null },
    signal,
  ).catch(async (error: unknown) => {
    await response.body?.cancel().catch(() => {});
    throw error;
  });
  if (fresh.token === null || fresh.token === sent) {
    // It could not read the proof folder: a write proof can't pass either.
    if (fresh.failure !== undefined && fresh.noChallenge !== true) {
      return explainFailedProof(fresh, response);
    }
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  await response.body?.cancel().catch(() => {});
  return fetchImpl(input, withCallerToken(input, init, fresh.token));
}

export function createCallerProofFetch(fetchImpl: typeof fetch): typeof fetch {
  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = requestUrl(input);
    if (
      url === null ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.pathname.startsWith(SERVER_CALLER_PROOF_PATH) ||
      new Headers(init?.headers).has(CALLER_TOKEN_HEADER) ||
      (input instanceof Request && input.headers.has(CALLER_TOKEN_HEADER))
    ) {
      return fetchImpl(input, init);
    }
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const unsafe = method !== "GET" && method !== "HEAD";
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    // `null`: no full token (a failed proof); undefined: none tried, or one is on its way.
    if (
      isDataRead(method, url.pathname) &&
      (!callerTokens.has(url.origin) ||
        callerTokens.get(url.origin)?.value === null)
    ) {
      const read = await readWithReadToken(
        fetchImpl,
        url.origin,
        input,
        init,
        signal,
      );
      if (read !== undefined) return read;
    }
    const proof =
      unsafe || callerTokens.has(url.origin)
        ? await provenProof(url.origin, fetchImpl, {}, signal)
        : undefined;
    const token = proof?.token;
    // Sent without a token, it would only be refused, and a server too busy
    // to prove may never answer it, leaving the caller hanging (#1285).
    if (unsafe && proof?.timedOut === true) {
      return callerProofRefusal(CALLER_PROOF_TIMED_OUT_MESSAGE);
    }
    const response = await fetchImpl(
      input,
      withCallerToken(input, init, token),
    );
    // `null` means this request's proof just failed; proving again would only
    // wait another 50 s for the same answer (#939).
    if (
      token === null ||
      !isCallerProofRequired(response) ||
      !canReplay(input, init)
    ) {
      return explainFailedProof(proof, response);
    }
    const fresh = await provenProof(
      url.origin,
      fetchImpl,
      { rejected: token ?? null },
      signal,
    ).catch(async (error: unknown) => {
      await response.body?.cancel().catch(() => {});
      throw error;
    });
    if (fresh.token === null || fresh.token === token) {
      return explainFailedProof(fresh, response);
    }
    await response.body?.cancel().catch(() => {});
    return fetchImpl(input, withCallerToken(input, init, fresh.token));
  };
  return wrapped as typeof fetch;
}

/**
 * `fetch` sends the proof's requests: the desktop app passes a server proof
 * fetch (createServerProofFetch) for its own server, so it writes no proof file
 * for a program that took the port and passes on another service's challenge.
 */
export function callerTokenFor(
  baseUrl: string,
  options: { fetch?: typeof fetch; force?: boolean; proofPath?: string } = {},
): Promise<string | null> {
  const { fetch: fetchImpl = fetch, ...tokenOptions } = options;
  return provenToken(new URL(baseUrl).origin, fetchImpl, tokenOptions);
}

export function renewCallerToken(
  baseUrl: string,
  rejected: string | null,
  proofPath: string = SERVER_CALLER_PROOF_PATH,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  return provenToken(new URL(baseUrl).origin, fetchImpl, {
    proofPath,
    rejected,
  });
}
