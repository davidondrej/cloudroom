import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { join } from "node:path";
import type { Config } from "./config.js";
import { readJson, writeJson } from "./state.js";

/** The one account this host serves. `sandboxToken` is the app's desktop token; sign-out rotates it. */
export type Account = { id: string; email: string; sandboxToken: string };

const accountPath = (config: Config) => join(config.dataDir, "account.json");
const newToken = () => randomBytes(32).toString("hex");

/** `${dataDir}/account.json`, created on first start. */
export async function loadAccount(config: Config): Promise<Account> {
  const saved = await readJson<{ id: string; sandboxToken: string }>(
    accountPath(config),
  );
  if (saved) return { ...saved, email: config.email };
  const created = { id: randomUUID(), sandboxToken: newToken() };
  await writeJson(accountPath(config), created);
  return { ...created, email: config.email };
}

/** Ends the app's sign-in: the old token stops working at once. */
export async function rotateToken(
  config: Config,
  account: Account,
): Promise<void> {
  account.sandboxToken = newToken();
  await writeJson(accountPath(config), {
    id: account.id,
    sandboxToken: account.sandboxToken,
  });
}

const digest = (value: string) => createHash("sha256").update(value).digest();

/** True when `header` is `Basic base64(id:token)` for one of `tokens`. Compares digests in constant time. */
export function authorized(
  header: string | undefined,
  account: Account,
  tokens: readonly string[] = [account.sandboxToken],
): boolean {
  const encoded = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "")?.[1];
  if (!encoded) return false;
  const presented = digest(Buffer.from(encoded, "base64").toString("utf8"));
  let ok = false;
  for (const token of tokens) {
    if (timingSafeEqual(presented, digest(`${account.id}:${token}`))) ok = true;
  }
  return ok;
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export function checkPassword(password: string, stored: string): boolean {
  const [scheme, salt, key] = stored.split("$");
  if (scheme !== "scrypt" || !salt || !key || key.length !== 64) return false;
  const derived = scryptSync(password, Buffer.from(salt, "hex"), 32, SCRYPT);
  return timingSafeEqual(derived, Buffer.from(key, "hex"));
}

const CODE_TTL_MS = 5 * 60_000;

/** One-shot sign-in codes: code (64 hex) to the app's PKCE challenge. */
export class SignInCodes {
  private readonly pending = new Map<
    string,
    { challenge: string; expires: number }
  >();

  issue(challenge: string): string {
    const now = Date.now();
    for (const [code, entry] of this.pending) {
      if (entry.expires <= now) this.pending.delete(code);
    }
    const code = randomBytes(32).toString("hex");
    this.pending.set(code, { challenge, expires: now + CODE_TTL_MS });
    return code;
  }

  /** Deletes the code before checking it, so a code works once. */
  redeem(code: string, verifier: string): boolean {
    const entry = this.pending.get(code);
    this.pending.delete(code);
    if (!entry || entry.expires <= Date.now()) return false;
    const hashed = createHash("sha256").update(verifier).digest("hex");
    return timingSafeEqual(Buffer.from(hashed), Buffer.from(entry.challenge));
  }
}
