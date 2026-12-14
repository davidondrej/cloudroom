// The harness logins the app uploads for its sandboxes, encrypted at rest.
// Key: ${dataDir}/logins.key (32 random bytes, 0600). Data: ${dataDir}/logins.json, one AES-256-GCM value per name.
// Values are never logged.
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HttpError } from "./http.js";
import { readJson, writeJson } from "./state.js";

/** The names the hosted `status` reply lists (research Q9). */
export const LOGIN_NAMES = [
  "claude",
  "codex",
  "pi",
  "opencode",
  "hermes",
  "devin",
  "antigravity",
  "kimi",
  "agent-zero",
  "openclaw",
  "github",
  "cursor",
  "environment",
  "mcp",
] as const;
export type LoginName = (typeof LOGIN_NAMES)[number];

type Sealed = { iv: string; tag: string; data: string };
type Stored = { version: 1; values: Partial<Record<LoginName, Sealed>> };

const KEY_BYTES = 32;

export function isLoginName(name: unknown): name is LoginName {
  return (
    typeof name === "string" &&
    (LOGIN_NAMES as readonly string[]).includes(name)
  );
}

export class Logins {
  private key: Buffer | null = null;
  private values = new Map<LoginName, string>();
  /** Saves run one at a time, in the order they were asked for. */
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly dataDir: string) {}

  private get keyPath() {
    return join(this.dataDir, "logins.key");
  }

  private get dataPath() {
    return join(this.dataDir, "logins.json");
  }

  /** Reads the key, creating it on first use, and decrypts every stored value. One that does not decrypt is dropped. */
  async load(): Promise<void> {
    this.key = await this.loadKey();
    const stored = await readJson<Stored>(this.dataPath);
    this.values.clear();
    for (const [name, sealed] of Object.entries(stored?.values ?? {})) {
      if (!isLoginName(name) || !sealed) continue;
      try {
        this.values.set(name, this.open(name, sealed));
      } catch {
        // A lost key or a damaged file: the app uploads the login again at its next start or Connect.
        console.error(JSON.stringify({ login_unreadable: name }));
      }
    }
  }

  private async loadKey(): Promise<Buffer> {
    try {
      const key = await readFile(this.keyPath);
      if (key.length !== KEY_BYTES) {
        throw new Error(`${this.keyPath} is not ${KEY_BYTES} bytes`);
      }
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const key = randomBytes(KEY_BYTES);
    // "wx": two starts racing cannot both write a key.
    await writeFile(this.keyPath, key, { mode: 0o600, flag: "wx" });
    return key;
  }

  private requireKey(): Buffer {
    if (!this.key) throw new Error("Logins used before load()");
    return this.key;
  }

  /** The name is the associated data, so a value cannot be moved to another name. */
  private seal(name: LoginName, value: string): Sealed {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.requireKey(), iv);
    cipher.setAAD(Buffer.from(name));
    const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
  }

  private open(name: LoginName, sealed: Sealed): string {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.requireKey(),
      Buffer.from(sealed.iv, "base64"),
    );
    decipher.setAAD(Buffer.from(name));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(sealed.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }

  private save(): Promise<void> {
    const next = this.saving.then(() => {
      const values: Stored["values"] = {};
      for (const [name, value] of this.values) {
        values[name] = this.seal(name, value);
      }
      return writeJson(this.dataPath, { version: 1, values } satisfies Stored);
    });
    this.saving = next.catch(() => {});
    return next;
  }

  /** Stores a value; false when it is the one already stored. */
  async put(name: unknown, value: unknown): Promise<boolean> {
    if (!isLoginName(name)) {
      throw new HttpError(400, "Unknown login name", "invalid_login");
    }
    if (typeof value !== "string" || !value) {
      throw new HttpError(400, "A login value is required", "invalid_login");
    }
    const current = this.values.get(name);
    if (current !== undefined && same(current, value)) return false;
    this.values.set(name, value);
    await this.save();
    return true;
  }

  get(name: unknown): string | null {
    return isLoginName(name) ? (this.values.get(name) ?? null) : null;
  }

  async remove(name: unknown): Promise<void> {
    if (!isLoginName(name) || !this.values.delete(name)) return;
    await this.save();
  }

  status(): Record<LoginName, boolean> {
    return Object.fromEntries(
      LOGIN_NAMES.map((name) => [name, this.values.has(name)]),
    ) as Record<LoginName, boolean>;
  }
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** The logins Core can take through its own routes. The others are stored and reported only (research Q9). */
export const APPLIED_LOGINS = new Set<LoginName>(["claude", "codex", "pi"]);

const CORE_TIMEOUT_MS = 30_000;
/** Core's rule for a Claude plan name. */
const PLAN = /^[a-z_]{1,32}$/;

/** Where one sandbox's Core answers on the loopback. */
export type CoreTarget = { port: number; token: string };

type ClaudeLogin = { token?: unknown; plan?: unknown; apiKey?: unknown };

function parse(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const requestId = () => `sbx-${randomBytes(8).toString("hex")}`;

/** Writes the stored logins into one awake sandbox through Core's routes. A failed step is logged, by name and
 *  status only, and the next goes on. `names` limits it to the logins that just changed. */
export async function applyLogins(
  target: CoreTarget,
  logins: Logins,
  names: ReadonlySet<LoginName> = APPLIED_LOGINS,
): Promise<void> {
  const core = async (name: LoginName, path: string, body: unknown = {}) => {
    try {
      const response = await fetch(`http://127.0.0.1:${target.port}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CORE_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.ok) return true;
      console.error(
        JSON.stringify({
          login_apply_failed: name,
          path,
          status: response.status,
        }),
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          login_apply_failed: name,
          path,
          error: error instanceof Error ? error.name : "error",
        }),
      );
    }
    return false;
  };

  const claude = names.has("claude")
    ? (parse(logins.get("claude")) as ClaudeLogin | null)
    : null;
  if (claude) {
    const written =
      typeof claude.token === "string"
        ? await core("claude", "/v1/accounts/claude/token", {
            request_id: requestId(),
            token: claude.token,
            ...(typeof claude.plan === "string" && PLAN.test(claude.plan)
              ? { plan: claude.plan }
              : {}),
          })
        : typeof claude.apiKey === "string"
          ? await core("claude", "/v1/accounts/claude/key", {
              request_id: requestId(),
              api_key: claude.apiKey,
            })
          : false;
    if (written) await core("claude", "/v1/accounts/claude/switched");
  }
  const codex = names.has("codex") ? parse(logins.get("codex")) : null;
  if (codex && (await core("codex", "/v1/accounts/codex/import", codex))) {
    await core("codex", "/v1/accounts/codex/switched");
  }
  const pi = names.has("pi") ? parse(logins.get("pi")) : null;
  if (pi) await core("pi", "/v1/accounts/pi/import", pi);
}
