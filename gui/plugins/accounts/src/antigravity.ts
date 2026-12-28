import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  ensureDataTempDir,
  findCliExecutable,
  killProcessGroup,
  spawnPortablePipedProcess,
} from "@cloudroom/process-utils";
import {
  AGY_NO_AUTO_UPDATE,
  readAntigravityStatus,
} from "@cloudroom/process-utils/antigravity-status";
import type { UsageWindow } from "./contract.js";

const execFileAsync = promisify(execFile);
const REFRESH_BUFFER_MS = 2 * 60_000;
const REFRESH_TIMEOUT_MS = 15_000;

// agy keeps this computer's login in the Keychain. In an SSH session it reads only this file under HOME instead, and a
// HOME without the login Keychain makes it save there too (agy 1.5.14, docs/scopes/multiple-subscriptions.md, 35).
// Added accounts run that way, so they never touch the computer's own login. agy 1.5.21 also has its own switch for it,
// which doesn't depend on how agy detects SSH (#3171).
export const AGY_TOKEN = path.join(".gemini", "antigravity-cli", "antigravity-oauth-token");
export const AGY_FILE_LOGIN = {
  SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
} as const;
const LOGIN_MS = 10 * 60_000;

const loginSchema = z.looseObject({
  token: z.looseObject({
    access_token: z.string().min(1),
    refresh_token: z.string().min(1),
    expiry: z.string().optional(),
  }),
  id_token_email: z.string().optional(),
});

const LOGIN_UNREADABLE =
  "This account's saved Antigravity login can't be read, so it needs a new sign-in.";
const parseLogin = (json: string) => {
  try {
    return loginSchema.parse(JSON.parse(json));
  } catch {
    return null;
  }
};

/** The first complete root object, without reparsing every nested `}` when the file has a corrupt tail. */
const firstJsonObject = (text: string) => {
  let depth = 0;
  let started = false;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (!started) {
      if (char === " " || char === "\t" || char === "\n" || char === "\r") continue;
      if (char !== "{") return text;
      started = true;
    }
    if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return text.slice(0, index + 1);
  }
  return text;
};

/** An account's login file. The refresh token names the grant: agy renews the access token beside it. agy rewrites
 *  the file in place, so two refreshes at once can leave the end of a longer login after a shorter one (#3996): the
 *  first complete login counts, and `text` is only that login, the file agy can read. */
export function readAgyLogin(text: string): {
  email: string | null;
  grant: string;
  expiryMs: number | null;
  raw: Record<string, unknown>;
  text: string;
} {
  let json = text;
  let login = parseLogin(json);
  if (!login) {
    json = firstJsonObject(text);
    if (json !== text) login = parseLogin(json);
  }
  if (!login) throw new Error(LOGIN_UNREADABLE);
  const parsedExpiry = login.token.expiry ? Date.parse(login.token.expiry) : NaN;
  return {
    email: login.id_token_email ?? null,
    grant: login.token.refresh_token,
    expiryMs: Number.isFinite(parsedExpiry) ? parsedExpiry : null,
    raw: login,
    text: json,
  };
}
const loginOf = (text: string) => {
  try {
    return readAgyLogin(text);
  } catch {
    return null;
  }
};

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, text, { mode: 0o600 });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

/** Reads the login in an added account's own HOME, cutting a tail agy left (above) off the file too, so agy there can
 *  read it again. Only for a HOME no other code removes meanwhile: a missing file is a broken login. */
export async function readOwnAgyLogin(home: string): Promise<string> {
  const file = path.join(home, AGY_TOKEN);
  const text = await fs
    .readFile(file, "utf8")
    .catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" ? new Error(LOGIN_UNREADABLE) : error;
    });
  const login = readAgyLogin(text);
  // Best effort: the login read is what counts.
  if (login.text !== text) await writeAtomic(file, login.text).catch(() => {});
  return login.text;
}

/** Puts the account in use's login where agy reads it in an SSH session, or restores/clears it (null) for this
 *  computer's own login. Any unrecognized login sitting there (e.g. an SSH login or agy's Keychain fallback copy) is
 *  backed up first and restored when returning to This Mac, so switching never gets locked out or loses a login. */
export async function placeAgyLogin(
  text: string | null,
  added: ReadonlySet<string>,
  home = os.homedir(),
  backupPath?: string,
): Promise<void> {
  const file = path.join(home, AGY_TOKEN);
  const readOptional = (target: string) =>
    fs.readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const before = await readOptional(file);
  const placed = before === null ? null : loginOf(before);
  const ours = before === null || (placed !== null && added.has(placed.grant));
  if (text === null) {
    const backup = backupPath ? await readOptional(backupPath) : null;
    if (backup !== null) {
      if (ours) {
        await writeAtomic(file, backup);
        await fs.rm(backupPath!, { force: true });
      }
    } else if (before !== null && ours) {
      await fs.rm(file, { force: true });
    }
    return;
  }
  const desired = readAgyLogin(text);
  // Already this account: keep the access token agy renewed there, minus a tail agy left.
  if (placed?.grant === desired.grant) {
    if (placed.text !== before) await writeAtomic(file, placed.text);
    return;
  }
  if (!ours) {
    if (!backupPath)
      throw new Error(`${file} holds another Antigravity login. Move it away, then try again.`);
    // Never overwrite the original backup with a later unrecognized file.
    if ((await readOptional(backupPath)) === null) await writeAtomic(backupPath, before!);
  }
  await writeAtomic(file, desired.text);
}

/** Reads an account's OAuth login JSON, letting unmodified `agy` refresh the access token first if it is expiring. */
export async function readFreshAgyOAuth(home: string): Promise<Record<string, unknown>> {
  const file = path.join(home, AGY_TOKEN);
  let parsed = readAgyLogin(await fs.readFile(file, "utf8"));
  if (parsed.expiryMs !== null && parsed.expiryMs <= Date.now() + REFRESH_BUFFER_MS) {
    const agy = findCliExecutable("agy");
    if (agy) {
      await execFileAsync(agy, ["models"], {
        timeout: REFRESH_TIMEOUT_MS,
        env: { ...process.env, HOME: home, ...AGY_FILE_LOGIN, ...AGY_NO_AUTO_UPDATE },
        windowsHide: true,
      }).catch(() => {});
      parsed = readAgyLogin(await fs.readFile(file, "utf8"));
    }
  }
  return parsed.raw;
}

const bucketSchema = z.looseObject({
  remaining_fraction: z.number().min(0).max(1).nullish(),
  reset_time: z.string().nullish(),
  reset_in_seconds: z.number().nonnegative().nullish(),
  disabled: z.boolean().nullish(),
});
const statusSchema = z.looseObject({
  plan_tier: z.string().nullish(),
  quota: z.record(z.string(), bucketSchema).nullish(),
});
// The labels the usage box uses for this computer's login (provider-maintenance.ts). 3P shows only once used.
const BUCKETS = [
  ["gemini-5h", "Five-hour limit"],
  ["gemini-weekly", "Weekly limit"],
  ["3p-5h", "Five-hour · 3P"],
  ["3p-weekly", "Weekly · 3P"],
] as const;

/** An added account's plan and limits, read with agy's statusLine in the account's own HOME. No tokens spent.
 *  agy runs outside any sandbox, so in a fresh folder in `dataDir`'s private temp folder (#5667). */
export async function agyUsage(
  home: string,
  dataDir: string,
): Promise<{ plan: string | null; windows: UsageWindow[] } | null> {
  const agy = findCliExecutable("agy");
  if (!agy) throw new Error("Install Antigravity on this computer to read this account's limits.");
  // In the account's own HOME agy can print the email seconds before the quota (#3647).
  const raw = await readAntigravityStatus(
    agy,
    ensureDataTempDir(dataDir),
    { ...process.env, HOME: home, ...AGY_FILE_LOGIN },
    8_000,
  );
  // Offline or slow, agy can exit without reporting a status.
  if (raw === null) return null;
  const status = statusSchema.parse(raw);
  const quota = status.quota ?? {};
  const now = Date.now();
  const window = (key: string, label: string): UsageWindow[] => {
    const bucket = quota[key];
    if (!bucket || bucket.disabled || bucket.remaining_fraction == null) return [];
    const usedPercent = Math.round((1 - bucket.remaining_fraction) * 100);
    if (key.startsWith("3p") && usedPercent === 0) return [];
    const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : NaN;
    return [{
      label,
      usedPercent,
      resetsAt: Number.isFinite(reset)
        ? reset
        : bucket.reset_in_seconds
          ? now + bucket.reset_in_seconds * 1_000
          : null,
      checkedAt: now,
    }];
  };
  const gemini = BUCKETS.slice(0, 2).flatMap(([key, label]) =>
    window(key, label),
  );
  const windows = [
    ...gemini,
    ...BUCKETS.slice(2).flatMap(([key, label]) => window(key, label)),
    // Without agy's two Gemini buckets, every other bucket shows under its own name, as for this computer's login
    // (normalizeAntigravityUsage in provider-maintenance.ts).
    ...(gemini.length
      ? []
      : Object.keys(quota)
          .filter((key) => !BUCKETS.some(([known]) => known === key))
          .flatMap((key) => window(key, key))),
  ];
  return { plan: status.plan_tier?.trim() || null, windows };
}

type Run = {
  child: ChildProcessWithoutNullStreams | ReturnType<typeof spawnPortablePipedProcess>;
  mac: boolean;
  home: string;
  url: string | null;
  sent: boolean;
  exited: boolean;
  done: Promise<string>;
  stop: () => void;
};
// Google's sign-in link, as agy prints it. Cloud accepts the same hosts (web/antigravity-login.py).
const SIGN_IN_HOSTS = new Set(["accounts.google.com", "antigravity.google"]);
const plainText = (output: string) =>
  output.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
const signInLink = (output: string): string | null => {
  const clean = plainText(output);
  for (const [url] of clean.matchAll(/https:\/\/[^\s<>]+(?=\s)/g)) {
    try {
      if (SIGN_IN_HOSTS.has(new URL(url).hostname)) return url;
    } catch {}
  }
  return null;
};
/** What Google shows after sign-in: one line of printable text. */
export const isAgyCode = (code: string) => /^[!-~]{1,4096}$/.test(code.trim());

// Added Antigravity accounts isolate HOME and file-token storage on macOS/Linux; Windows still only supports
// this computer's own login (`mac: true`, #3437).
export function assertAgyLoginSupported(): void {
  if (process.platform === "win32")
    throw new Error("Adding Antigravity accounts works on macOS and Linux for now.");
}

/** Google's sign-in for an added account: agy prints a link, the user pastes back the code Google shows, and agy
 *  saves the login in the account's own HOME. The same terminal flow Cloud uses (web/antigravity-login.py).
 *  `mac` signs in this computer's own login instead: the real HOME, saved where agy keeps it (OS keychain / Windows
 *  credential store). */
export class AntigravityLogin {
  private readonly runs = new Map<string, Run>();

  async start(home: string, mac = false): Promise<{ sessionId: string; authorizeUrl: string }> {
    // Checked first: an agy that is installed but not found must not ask Windows users to install it again (#3437).
    if (!mac) assertAgyLoginSupported();
    const agy = findCliExecutable("agy");
    if (!agy) throw new Error("Install Antigravity on this computer, then try again.");
    const windows = process.platform === "win32";
    const command = 'stty cols 4000 2>/dev/null; exec "$AGY_BIN" acp --login --disable-telemetry';
    // `script` gives agy the terminal its sign-in needs on Unix. It takes the code from a pipe (`cat`; macOS `script`
    // refuses Node's socket), and the whole group ends with it, as in spawnInTerminal. On Windows, `agy acp --login`
    // reads the pasted code over plain stdio pipes (#3475).
    const tty =
      process.platform === "darwin"
        ? `/usr/bin/script -q /dev/null /bin/sh -c '${command}'`
        : `/usr/bin/script -q -c '${command}' /dev/null`;
    const child = windows
      ? spawnPortablePipedProcess({
          command: agy,
          args: ["acp", "--login", "--disable-telemetry"],
          env: {
            ...process.env,
            ...AGY_NO_AUTO_UPDATE,
          },
        })
      : spawn("/bin/sh", ["-c", `cat | { ${tty}; kill 0; }`], {
          env: {
            ...process.env,
            ...(mac ? {} : AGY_FILE_LOGIN),
            HOME: home,
            AGY_BIN: agy,
            ...AGY_NO_AUTO_UPDATE,
          },
          stdio: "pipe",
          detached: true,
        });
    // Typing into an agy that already ended must not throw where nothing catches it.
    child.stdin.on("error", () => {});
    let stdoutOutput = "";
    let stderrOutput = "";
    let stopped = false;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const sessionId = randomUUID();
    const run: Run = {
      child,
      mac,
      home,
      url: null,
      sent: false,
      exited: false,
      done: Promise.resolve(""),
      stop: () => {
        stopped = true;
        try {
          killProcessGroup({ child, signal: "SIGTERM" });
        } catch {}
      },
    };
    const timer = setTimeout(run.stop, LOGIN_MS);
    run.done = new Promise<string>((resolve, reject) => {
      const settle = (exitCode: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (drainTimer !== null) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        run.exited = true;
        // Release pipe handles if a stray descendant kept them open past process exit.
        child.stdout.destroy();
        child.stderr.destroy();
        // Ended before a code was sent (timed out or cancelled): nothing can finish it any more.
        if (!run.sent) this.runs.delete(sessionId);
        // This computer's login isn't a file: agy ending by itself without saying Google refused is the success.
        if (mac && run.sent) {
          const combined = plainText(`${stdoutOutput}\n${stderrOutput}`);
          if (stopped) reject(new Error("Antigravity sign-in timed out. Start again."));
          else if (/couldn't log in|login cancelled/iu.test(combined) || (windows && exitCode !== 0))
            reject(new Error("Google didn't accept that code. Start again."));
          else resolve("");
          return;
        }
        fs.readFile(path.join(home, AGY_TOKEN), "utf8")
          .then((text) => {
            resolve(readAgyLogin(text).text);
          })
          .catch(() =>
            reject(
              new Error(
                stopped && !run.sent
                  ? "Antigravity sign-in timed out. Try again."
                  : "Google didn't accept that code. Start again.",
              ),
            ),
          );
      };
      child.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (drainTimer !== null) {
          clearTimeout(drainTimer);
          drainTimer = null;
        }
        run.exited = true;
        if (!run.sent) this.runs.delete(sessionId);
        reject(new Error("Could not start Antigravity."));
      });
      // The saved login decides, not how agy ended. Settle on `exit` after a short drain in case a descendant
      // inherits stdout/stderr pipes and prevents `close` from firing.
      child.on("close", (exitCode) => settle(exitCode));
      child.on("exit", (exitCode) => {
        if (!settled && drainTimer === null) {
          drainTimer = setTimeout(() => settle(exitCode), 500);
        }
      });
    });
    run.done.catch(() => {});
    const onOutput = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (run.url && !mac) return;
      const text = chunk.toString();
      if (stream === "stdout") stdoutOutput = (stdoutOutput + text).slice(-32_768);
      else stderrOutput = (stderrOutput + text).slice(-32_768);
      // After the link, only what agy says about the code matters.
      if (run.url) return;
      run.url = signInLink(stdoutOutput) ?? signInLink(stderrOutput);
      if (run.url) {
        stdoutOutput = "";
        stderrOutput = "";
      }
    };
    child.stdout.on("data", onOutput("stdout"));
    child.stderr.on("data", onOutput("stderr"));
    this.runs.set(sessionId, run);
    for (let waited = 0; !run.url && !run.exited && waited < 20_000; waited += 250)
      await new Promise((resolve) => setTimeout(resolve, 250));
    if (!run.url || run.exited) {
      run.stop();
      this.runs.delete(sessionId);
      throw new Error("Antigravity did not show its Google sign-in link. Try again.");
    }
    return { sessionId, authorizeUrl: run.url };
  }

  /** Types the code into agy once and waits for its login. Resolves to the account's HOME and login text. */
  async complete(sessionId: string, code: string): Promise<{ home: string; login: string }> {
    const run = this.runs.get(sessionId);
    if (!run || (run.exited && !run.sent)) throw new Error("This sign-in expired. Start again.");
    if (!isAgyCode(code)) throw new Error("Paste the code Google showed.");
    if (!run.sent) {
      run.sent = true;
      run.child.stdin.write(`${code.trim()}${process.platform === "win32" ? "\r\n" : "\n"}`);
    }
    // A wrong code makes agy ask again instead of exiting; enforce our own deadline even if pipes stay open.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        run.stop();
        reject(new Error("Antigravity sign-in timed out. Start again."));
      }, 60_000);
    });
    try {
      return { home: run.home, login: await Promise.race([run.done, timeout]) };
    } finally {
      clearTimeout(timer);
      this.runs.delete(sessionId);
    }
  }

  /** Ends a sign-in the user closed. Returns an added account's HOME, for the caller to delete; never the real one. */
  cancel(sessionId: string): string | null {
    const run = this.runs.get(sessionId);
    if (!run) return null;
    this.runs.delete(sessionId);
    run.stop();
    return run.mac ? null : run.home;
  }

  /** Ends every sign-in, when the plugin stops. */
  stopAll(): void {
    for (const sessionId of [...this.runs.keys()]) this.cancel(sessionId);
  }
}
