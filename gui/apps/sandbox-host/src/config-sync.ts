// Each user's skills and instruction files, as the app uploads them: stored per user, and unpacked into that user's
// sandboxes when they wake and when the app pushes a change.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { newToken } from "./auth.js";
import { SKILL_ROOTS, trustedPath, type TarEntry } from "./config-tar.js";
import type { Driver } from "./driver/index.js";
import { readJson, writeJson } from "./state.js";
import { containerName, type SandboxRecord } from "./sandboxes.js";

export const CONFIG_LIMIT = 45 * 1024 * 1024; // the app's own cap (S:206)
const UPLOAD_TTL_MS = 10 * 60 * 1000;
/** Upload links a user may hold at once; asking for another cancels the oldest. */
const MAX_PENDING_UPLOADS = 3;

/** Runs at most `limit` actions at once, the rest in turn. */
export class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async run<T>(action: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await action();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }
}

export type StoredConfig = { gz: Buffer; digest: string; files: string[] };

export class ConfigStore {
  private readonly uploads = new Map<
    string,
    { userId: string; expires: number }
  >();

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private folder(userId: string) {
    return join(this.dataDir, "users", userId);
  }

  /** Single use, 10 minutes, bound to the user. */
  issueUpload(userId: string): string {
    const token = newToken();
    for (const [each, upload] of this.uploads) {
      if (upload.expires <= this.now()) this.uploads.delete(each);
    }
    // A Map keeps insertion order, so the first of a user's links is their oldest.
    const mine = [...this.uploads].filter(
      ([, upload]) => upload.userId === userId,
    );
    for (const [each] of mine.slice(
      0,
      Math.max(0, mine.length - MAX_PENDING_UPLOADS + 1),
    )) {
      this.uploads.delete(each);
    }
    this.uploads.set(token, {
      userId,
      expires: this.now() + UPLOAD_TTL_MS,
    });
    return token;
  }

  takeUpload(token: string): string | null {
    const upload = this.uploads.get(token);
    this.uploads.delete(token);
    return upload && upload.expires > this.now() ? upload.userId : null;
  }

  async save(userId: string, gz: Buffer, entries: TarEntry[]): Promise<void> {
    const folder = this.folder(userId);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const tmp = join(folder, `config.tgz.${newToken().slice(0, 8)}.tmp`);
    await writeFile(tmp, gz, { mode: 0o600 });
    await rename(tmp, join(folder, "config.tgz"));
    await writeJson(join(folder, "config.json"), {
      digest: createHash("sha256").update(gz).digest("hex"),
      files: entries
        .filter((entry) => entry.type !== "dir")
        .map((entry) => entry.path),
    });
  }

  async current(userId: string): Promise<StoredConfig | null> {
    const folder = this.folder(userId);
    const meta = await readJson<{ digest: string; files: string[] }>(
      join(folder, "config.json"),
    );
    if (!meta) return null;
    try {
      return { gz: await readFile(join(folder, "config.tgz")), ...meta };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async drop(userId: string): Promise<void> {
    await rm(join(this.folder(userId), "config.tgz"), { force: true });
    await rm(join(this.folder(userId), "config.json"), { force: true });
  }
}

const HOME = "/home/cloudroom-agent";
const CACHE = `${HOME}/.cache/sandbox-host`;
const STAGE = `${CACHE}/config.tgz`;
const LIST = `${CACHE}/config.list`;
const AGENT = "cloudroom-agent:cloudroom-agent";
const BATCH = 200;

/** One argument for the shell, in single quotes. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** Writes the user's tarball into an awake sandbox and unpacks it as the agent, removing files the last apply
 *  added that the new one lacks. Skipped when record.configDigest already matches. The caller saves the record. */
export async function applyConfig(
  driver: Driver,
  record: SandboxRecord,
  config: StoredConfig,
): Promise<void> {
  if (record.configDigest === config.digest) return;
  const name = containerName(record);
  const fail = (output: string | null) => {
    throw new Error(
      `Config apply failed: ${(output ?? "timed out").slice(0, 300)}`,
    );
  };
  const run = async (command: string, root = false) => {
    const result = await driver.exec(name, command, { root });
    if (result.exitCode !== 0) fail(result.output);
  };
  const old = (await driver.readFile(name, LIST))
    ?.toString("utf8")
    .split("\n")
    .filter(trustedPath);
  const keep = new Set(config.files);
  const stale = (old ?? []).filter((path) => !keep.has(path));
  // The folder is the agent's, so the agent can remove the staged file; writeFiles would make it root's.
  await run(
    `mkdir -p ${quote(CACHE)} && chown ${AGENT} ${quote(`${HOME}/.cache`)} ${quote(CACHE)} && chmod 700 ${quote(CACHE)}`,
    true,
  );
  await driver.writeFiles(name, [
    { path: STAGE, content: config.gz, mode: 0o600, owner: AGENT },
  ]);
  for (let at = 0; at < stale.length; at += BATCH) {
    await run(
      `cd ${HOME} && rm -f -- ${stale
        .slice(at, at + BATCH)
        .map(quote)
        .join(" ")}`,
    );
  }
  await run(
    `set -e; cd ${HOME}; tar -xzf ${quote(STAGE)} --no-same-owner --no-same-permissions --delay-directory-restore; rm -f ${quote(STAGE)}`,
  );
  await driver.writeFiles(name, [
    {
      path: LIST,
      content: Buffer.from(config.files.join("\n") + "\n"),
      mode: 0o600,
      owner: AGENT,
    },
  ]);
  // Removed skills leave empty directories.
  await run(
    `cd ${HOME}; for root in ${SKILL_ROOTS.map(quote).join(" ")}; do [ -d "$root" ] && find "$root" -mindepth 1 -type d -empty -delete; done; true`,
  );
  record.configDigest = config.digest;
}
