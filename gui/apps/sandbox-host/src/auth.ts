import {
  createHash,
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { HttpError } from "./http.js";

export const newToken = () => randomBytes(32).toString("hex");

export const digest = (value: string) =>
  createHash("sha256").update(value).digest();

/** True when `header` is `Basic base64(id:token)` for exactly this id and token. Compares digests in constant time. */
export function vmTokenMatches(
  header: string | undefined,
  id: string,
  token: string,
): boolean {
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "")?.[1];
  if (!encoded) return false;
  const presented = digest(Buffer.from(encoded, "base64").toString("utf8"));
  return timingSafeEqual(presented, digest(`${id}:${token}`));
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: typeof SCRYPT,
) => Promise<Buffer>;

/** Hashes on libuv's thread pool, so a burst of sign-ins does not stall the event loop (and the egress proxy with it). */
export async function checkPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  const [scheme, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !key || key.length !== 64) return false;
  const derived = await scryptAsync(
    password,
    Buffer.from(salt, "hex"),
    32,
    SCRYPT,
  );
  return timingSafeEqual(derived, Buffer.from(key, "hex"));
}

const CODE_TTL_MS = 5 * 60_000;

/** One-shot sign-in codes: code (64 hex) to the app's PKCE challenge and the user who signed in. */
export class SignInCodes {
  private readonly pending = new Map<
    string,
    { challenge: string; userId: string; expires: number }
  >();

  issue(challenge: string, userId: string): string {
    const now = Date.now();
    for (const [code, entry] of this.pending) {
      if (entry.expires <= now) this.pending.delete(code);
    }
    const code = randomBytes(32).toString("hex");
    this.pending.set(code, {
      challenge,
      userId,
      expires: now + CODE_TTL_MS,
    });
    return code;
  }

  /** Deletes the code before checking it, so a code works once. */
  redeem(code: string, verifier: string): { userId: string } | null {
    const entry = this.pending.get(code);
    this.pending.delete(code);
    if (!entry || entry.expires <= Date.now()) return null;
    const hashed = createHash("sha256").update(verifier).digest("hex");
    return timingSafeEqual(Buffer.from(hashed), Buffer.from(entry.challenge))
      ? { userId: entry.userId }
      : null;
  }
}

const FREE_TRIES = 5;
const MAX_WAIT_MS = 60_000;
const FORGET_MS = 15 * 60_000;
const MAX_TRACKED = 5_000;

/** Slows repeated wrong passwords for one email: after five in a row, the next try waits, and each further one longer (5 s,
 *  10 s ... 60 s) until the person gets it right. Sign-in for that email is the only thing slowed. */
export class SignInThrottle {
  private readonly failures = new Map<
    string,
    { count: number; last: number; until: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /** Throws 429 while `key` must wait. */
  check(key: string): void {
    const entry = this.failures.get(key);
    const wait = entry ? entry.until - this.now() : 0;
    if (wait > 0) {
      throw new HttpError(
        429,
        `Too many wrong passwords. Try again in ${Math.ceil(wait / 1000)} seconds.`,
      );
    }
  }

  fail(key: string): void {
    const now = this.now();
    for (const [each, entry] of this.failures) {
      if (now - entry.last > FORGET_MS) this.failures.delete(each);
    }
    const entry = this.failures.get(key);
    if (!entry && this.failures.size >= MAX_TRACKED) return;
    const count = (entry?.count ?? 0) + 1;
    const wait =
      count >= FREE_TRIES
        ? Math.min(MAX_WAIT_MS, 5_000 * 2 ** (count - FREE_TRIES))
        : 0;
    this.failures.set(key, { count, last: now, until: now + wait });
  }

  succeed(key: string): void {
    this.failures.delete(key);
  }
}
