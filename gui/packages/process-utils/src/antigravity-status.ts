import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { execPortableFile } from "./index.js";

const execFileAsync = promisify(execFile);
const TIMEOUT_MS = 10_000;

/** Keeps a background `agy` run from starting its self-update. agy skips it only for exactly "true" ("1" does nothing,
 *  agy 1.5.20). On Windows the update's detached helper runs the new agy in a visible console window (#3040). */
export const AGY_NO_AUTO_UPDATE = {
  AGY_CLI_DISABLE_AUTO_UPDATE: "true",
} as const;

// agy starts the user's MCP servers and leaves them running when it exits, so agy gets a session of its own and the
// finally ends that whole group (#3564). execFile's timeout and the bridge's stop send SIGTERM: it only sets `stop`,
// so it can't interrupt starting agy, and the finally still runs.
const STATUSLINE_PTY_SCRIPT = `
import json, os, pty, select, shlex, signal, subprocess, sys, time
cmd, out_file, cwd, quota_wait = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
settings = json.dumps({"statusLine": {"type": "command", "command": f"cat > {shlex.quote(out_file)}"}})
master, slave = pty.openpty()
env = dict(os.environ)
stop = []
signal.signal(signal.SIGTERM, lambda *_: stop.append(1))
p = subprocess.Popen([cmd, "--settings", settings], stdin=slave, stdout=slave, stderr=slave, cwd=cwd, env=env, close_fds=True, start_new_session=True)
os.close(slave)
data = None
email_seen_at = None
deadline = time.time() + 10.0
try:
    while not stop and time.time() < deadline:
        r, _, _ = select.select([master], [], [], 0.2)
        if r:
            try:
                os.read(master, 4096)
            except OSError:
                break
        if os.path.exists(out_file) and os.path.getsize(out_file) > 10:
            try:
                parsed = json.loads(open(out_file, "r", encoding="utf-8").read())
                if isinstance(parsed, dict) and (parsed.get("quota") or parsed.get("email")):
                    data = parsed
                    if parsed.get("quota"):
                        break
                    if email_seen_at is None:
                        email_seen_at = time.time()
                    elif time.time() - email_seen_at >= quota_wait:
                        break
            except Exception:
                pass
        if p.poll() is not None:
            break
finally:
    # Until the group is empty: SIGTERM, then SIGKILL after 2 s. A group's ID stays reserved while any member lives.
    for sig, grace in ((signal.SIGTERM, 2.0), (signal.SIGKILL, 1.0)):
        end = time.time() + grace
        try:
            os.killpg(p.pid, sig)
            while time.time() < end:
                p.poll()
                time.sleep(0.05)
                os.killpg(p.pid, 0)
        except OSError:
            break
    try:
        os.close(master)
    except OSError:
        pass
if stop:
    sys.exit(143)
if data is not None:
    print(json.dumps(data))
`.trim();

// Windows lacks the Unix PTY used below. agy 1.5.22+ can report quota without starting a conversation.
// Index the buckets by ID so both callers can keep using their statusLine schemas (#3904).
async function readWindowsUsage(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
) {
  const { stdout } = await execPortableFile(command, ["usage", "--json"], {
    cwd,
    env: { ...env, ...AGY_NO_AUTO_UPDATE },
    timeoutMs: 15_000,
    maxBuffer: 1024 * 1024,
  });
  const report = JSON.parse(stdout);
  const groups = report?.command?.data?.groups;
  if (
    report?.status !== "SUCCESS" ||
    report.command?.name !== "usage" ||
    !Array.isArray(groups)
  ) {
    throw new Error("Antigravity returned an invalid usage report.");
  }
  const quota = new Map<string, unknown>();
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      if (typeof bucket?.id !== "string" || !bucket.id || bucket.disabled)
        continue;
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== "number" || remaining < 0 || remaining > 1)
        continue;
      // An unused window can have the Unix epoch as its reset time.
      const reset = bucket.reset_time;
      quota.set(bucket.id, {
        remaining_fraction: remaining,
        reset_time:
          typeof reset === "string" && Date.parse(reset) > 0 ? reset : null,
      });
    }
  }
  if (!quota.size)
    throw new Error("Antigravity did not report any usage limits.");
  return { quota: Object.fromEntries(quota) };
}

/** Reads live quotas for the login selected by `env` (the Accounts plugin passes an added account's HOME).
 *  On Windows `agy usage` returns only quotas. On Unix a session-only statusLine hook can also return an email.
 *  The hook waits up to `quotaWaitMs` after the email, within a 10 s deadline, and returns null for no output.
 *  agy runs outside any sandbox and loads `.agents/` hooks and MCP servers from its working folder up to the repository
 *  root, and the hook writes through a path. So both live in a fresh folder in `tempRoot`, a private folder only
 *  Cloudroom writes (a bridge's temp folder, or ensureDataTempDir), never the OS temp folder: sandboxed agents and
 *  other Linux accounts can write that (#5667). */
export async function readAntigravityStatus(
  command: string,
  tempRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  quotaWaitMs = 2_000,
): Promise<unknown> {
  const dir = await fs.mkdtemp(path.join(tempRoot, "agy-usage-"));
  const outFile = path.join(dir, "status.json");
  try {
    if (process.platform === "win32")
      return await readWindowsUsage(command, env, dir);
    const { stdout } = await execFileAsync(
      "python3",
      [
        // Isolated: Python imports nothing from its working folder or PYTHON* variables.
        "-I",
        "-c",
        STATUSLINE_PTY_SCRIPT,
        command,
        outFile,
        dir,
        String(quotaWaitMs / 1_000),
      ],
      {
        timeout: TIMEOUT_MS + 4_000,
        env: { ...env, ...AGY_NO_AUTO_UPDATE },
        windowsHide: true,
      },
    );
    const trimmed = stdout.trim();
    return trimmed ? (JSON.parse(trimmed) as unknown) : null;
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** agy runs commands in the first workspace saved in its conversation: `trajectory_metadata_blob`, a protobuf whose
 *  field 7 lists workspace URIs and field 1 holds workspaces (folder URI 1, git root URI 2). Moves `from` to `to` there;
 *  without `from`, the first saved folder moves (#3060). Never all of `/`. */
export function moveAntigravityWorkspace(
  blob: Uint8Array,
  from: string | undefined,
  to: string,
): Buffer {
  return rewriteAntigravityWorkspace(blob, from, to).data;
}

function rewriteAntigravityWorkspace(
  blob: Uint8Array,
  from: string | undefined,
  to: string,
) {
  let root = from?.replace(/\/+$/, "");
  const move = (value: Buffer, folder = true) => {
    if (!value.toString().startsWith("file://")) return value;
    const current = decodeURIComponent(new URL(value.toString()).pathname);
    root ??= folder ? current.replace(/\/+$/, "") : undefined;
    if (!root || (current !== root && !current.startsWith(root + "/")))
      return value;
    const moved = pathToFileURL(path.join(to, current.slice(root.length)));
    // The same folder written another way stays as agy wrote it, so an unmoved thread changes nothing.
    return decodeURIComponent(moved.pathname) === current
      ? value
      : Buffer.from(moved.href);
  };
  // Unchanged bytes are copied in ranges, so a large blob costs no more than its own size.
  const rewrite = (
    data: Buffer,
    map: (field: number, value: Buffer) => Buffer,
  ) => {
    const parts: Buffer[] = [];
    let at = 0,
      copied = 0;
    const varint = () => {
      let value = 0;
      for (let scale = 1; ; scale *= 128) {
        if (at >= data.length || scale > 2 ** 63)
          throw new Error("Invalid protobuf");
        const byte = data[at++]!;
        value += (byte & 127) * scale;
        if (byte < 128) return value;
      }
    };
    const encode = (value: number) => {
      const bytes: number[] = [];
      for (; value > 127; value = Math.floor(value / 128))
        bytes.push((value % 128) | 128);
      return Buffer.from([...bytes, value]);
    };
    while (at < data.length) {
      const start = at,
        key = varint(),
        type = key % 8;
      if (type === 0) varint();
      else if (type === 1 || type === 5) at += type === 1 ? 8 : 4;
      else if (type !== 2) throw new Error("Invalid protobuf");
      const length = type === 2 ? varint() : 0,
        value = data.subarray(at, (at += length));
      if (at > data.length) throw new Error("Invalid protobuf");
      const mapped = type === 2 ? map(Math.floor(key / 8), value) : value;
      if (mapped === value) continue;
      parts.push(
        data.subarray(copied, start),
        encode(key),
        encode(mapped.length),
        mapped,
      );
      copied = at;
    }
    return parts.length
      ? Buffer.concat([...parts, data.subarray(copied)])
      : data;
  };
  // agy can save both the given path and its real path. Manual checks exactly those two paths.
  const destination = path.resolve(to);
  let realDestination: string | undefined;
  let hasFolder = false;
  let hasListing = false;
  let matches = true;
  const folder = (uri: Buffer, listing: boolean) => {
    const moved = move(uri);
    if (listing) hasListing = true;
    else hasFolder = true;
    try {
      const saved = path.resolve(fileURLToPath(moved.toString()));
      if (saved !== destination) {
        realDestination ??= realpathSync.native(destination);
        matches &&= saved === realDestination;
      }
    } catch {
      matches = false;
    }
    return moved;
  };
  const data = rewrite(Buffer.from(blob), (field, value) =>
    field === 7
      ? folder(value, true)
      : field === 1
        ? rewrite(value, (inner, uri) => {
            if (inner === 1) return folder(uri, false);
            return inner === 2 ? move(uri, false) : uri;
          })
        : value,
  );
  return { data, verified: hasFolder && hasListing && matches };
}

/** Writes the moved workspace into an agy conversation file only when it is exactly the layout agy 1.5 makes: anything
 *  else, or an error, leaves it as it came. No triggers or foreign keys, so the update changes this one row and nothing else. */
export function moveAntigravityConversation(
  file: string,
  id: string,
  from: string | undefined,
  to: string,
) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=OFF");
    const table = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'",
      )
      .get();
    if (
      table?.sql !==
        'CREATE TABLE `trajectory_metadata_blob` (`id` text DEFAULT "main",`data` blob,PRIMARY KEY (`id`))' ||
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' LIMIT 1")
        .get() ||
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='trajectory_metadata_blob' COLLATE NOCASE AND sql IS NOT NULL LIMIT 1",
        )
        .get() ||
      db
        .prepare(
          "SELECT 1 FROM sqlite_master m, pragma_foreign_key_list(m.name) WHERE m.type='table' LIMIT 1",
        )
        .get() ||
      !db
        .prepare("SELECT 1 FROM trajectory_meta WHERE cascade_id=? LIMIT 1")
        .get(id)
    )
      return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          "SELECT data FROM trajectory_metadata_blob WHERE id='main' AND typeof(data)='blob' AND length(data) <= 1048576",
        )
        .get();
      const moved =
        row?.data instanceof Uint8Array
          ? rewriteAntigravityWorkspace(row.data, from, to)
          : null;
      // Never commit a partial move if another saved workspace still points elsewhere.
      if (moved?.verified && !moved.data.equals(row!.data as Uint8Array))
        db.prepare(
          "UPDATE trajectory_metadata_blob SET data=? WHERE id='main'",
        ).run(moved.data);
      db.exec("COMMIT");
      return moved?.verified ?? false;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}
