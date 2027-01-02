import { createReadStream } from "node:fs";
import type { Writable } from "node:stream";
import { linuxSandboxRefusedMessage } from "@cloudroom/sdk/node";
import { Agent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { LOOP_GRANT_HEADER } from "@cloudroom/config/caller-proof";
import { CLI_READ_TIMEOUT_MS, cliFetch, loopGrantFor } from "./client.js";
import { resolveContextProjectId, resolveContextThreadId } from "./context-env.js";

export interface PluginCliContributionEntry {
  pluginId: string;
  name: string;
  summary: string;
  commands: Array<{ name: string; summary: string; usage: string }>;
  rendersHelp?: boolean;
}

export const PLUGIN_CLI_HEADERS_TIMEOUT_MS = 65 * 60 * 1000;

const DEFAULT_DISCOVERY_MS = 2_000;
const RETRY_PAUSE_MS = [150, 500] as const;
const STDIN_MAX_BYTES = 16 * 1024;
const SNIPPET_MAX_BYTES = 3 * 1024 * 1024;
const STDIN_FLAG_RE = /^--([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)-stdin$/u;
const BAD_LIST_MSG = "sent a malformed plugin command list";

const TRANSIENT_NET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

// Maps CLI command names to owning plugin IDs so disabled/starting plugins report status instead of "unknown command" (#1930).
const CMD_TO_PLUGIN_ID: Readonly<Record<string, string>> = {
  automation: "automations",
  loop: "automations",
  secret: "secrets",
  instructions: "custom-instructions",
};

const CMD_ALIAS: Readonly<Record<string, string>> = {
  automation: "loop",
  loop: "automation",
};

// Bundled subcommands that only read, so a lost answer can be asked for again. Anything else may have run (#3414, #3506).
const READ_ONLY_SUBCOMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  automations: new Set(["list", "show", "runs", "templates"]),
  "custom-instructions": new Set(["get", "list"]),
  tasks: new Set(["list", "show", "status"]),
};

const RETRY_AFTER_MAX_MS = 5_000;

/** A proxy or relay's 502/503/504 lost the answer for a moment, so another try can help (#3506). Connect's marked 503
 *  means the computer is offline, and its marked 504 that its deadline passed while the request still runs there, so
 *  another try would only stack a second slow run. Returns the pause before the next try (Retry-After seconds up to
 *  5 s), or null for any other answer. */
function gatewayRetryPause(res: Response, attempt: number): number | null {
  if (
    ![502, 503, 504].includes(res.status) ||
    res.headers.get("x-room-tunnel-offline") === "1" ||
    (res.status === 504 && res.headers.get("x-cloudroom-tunnel-error") === "1")
  )
    return null;
  const after = Number(res.headers.get("retry-after") ?? Number.NaN) * 1000;
  return Math.max(
    RETRY_PAUSE_MS[attempt]!,
    Number.isFinite(after) ? Math.min(after, RETRY_AFTER_MAX_MS) : 0,
  );
}

type DiscoveryOutcome =
  | { outcome: "ok"; contributions: PluginCliContributionEntry[] }
  | { outcome: "unreachable"; cause: unknown; attempts: number; lastTimeoutMs: number }
  | { outcome: "invalid"; detail: string };

interface NetDiagnosis {
  blocked: "EPERM" | "EACCES" | undefined;
  timedOut: boolean;
  refused: boolean;
  retryable: boolean;
  notes: string[];
}

function inspectNetworkError(root: unknown): NetDiagnosis {
  let blocked: "EPERM" | "EACCES" | undefined;
  let timedOut = false;
  let hasTransientCode = false;
  const notes: string[] = [];
  const leafCodes: Array<string | undefined> = [];
  const seen = new Set<object>();
  const stack: unknown[] = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) {
      leafCodes.push(undefined);
      continue;
    }
    seen.add(node);
    const rec = node as { cause?: unknown; code?: unknown; errors?: unknown; name?: unknown; message?: unknown };
    const code = typeof rec.code === "string" ? rec.code : undefined;

    if (code === "EPERM" || code === "EACCES") blocked ??= code;
    if (code && TRANSIENT_NET_CODES.has(code)) hasTransientCode = true;
    if (rec.name === "TimeoutError" || rec.name === "AbortError" || rec.name === "RoomRequestTimeoutError") {
      timedOut = true;
    }
    if (typeof rec.message === "string" && rec.message.length > 0) notes.push(rec.message);

    const kids: unknown[] = [];
    if (rec.cause !== undefined && rec.cause !== null) kids.push(rec.cause);
    if (Array.isArray(rec.errors)) kids.push(...rec.errors);
    if (kids.length === 0) {
      leafCodes.push(code);
    } else {
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push(kids[i]);
    }
  }

  const refused = leafCodes.length > 0 && leafCodes.every((c) => c === "ECONNREFUSED");
  return {
    blocked,
    timedOut,
    refused,
    retryable: !blocked && !refused && (timedOut || hasTransientCode),
    notes,
  };
}

export function describeUnreachableServer(
  baseUrl: string,
  cause: unknown,
  timeoutMs: number = DEFAULT_DISCOVERY_MS,
  attempts = 1,
): string {
  const diag = inspectNetworkError(cause);
  if (diag.blocked) {
    return (
      `Cannot reach Cloudroom at ${baseUrl}: ${diag.blocked} — the connection was blocked. ` +
      `Cloudroom may still be running. In an agent's sandbox, run this command outside the sandbox (the user must ` +
      `approve it); otherwise check firewall rules for this shell.`
    );
  }
  if (diag.refused) {
    return (
      linuxSandboxRefusedMessage() ??
      `Cloudroom is not running at ${baseUrl} — open the Cloudroom app, then re-run this command.`
    );
  }
  if (diag.timedOut || diag.retryable) {
    const span = attempts > 1 ? ` after ${attempts} attempts (last window ${timeoutMs}ms)` : ` within ${timeoutMs}ms`;
    return (
      `Cloudroom did not respond at ${baseUrl}${span} — it may be busy or temporarily unreachable. ` +
      `No server response was received and your command did not run; re-run it.`
    );
  }
  return `Cannot reach Cloudroom at ${baseUrl}: ${diag.notes.length > 0 ? diag.notes.join(": ") : String(cause)}`;
}

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function fetchPluginCliContributions(
  baseUrl: string,
  timeoutMs: number = DEFAULT_DISCOVERY_MS,
  opts: { sleep?: (ms: number) => Promise<void>; lastWindowMs?: number; once?: boolean; waitOutRefusals?: boolean } = {},
): Promise<DiscoveryOutcome> {
  const wait = opts.sleep ?? pause;
  // Retry discovery with widening timeouts to survive brief server startup or event-loop spikes (#1533).
  const windows = opts.once ? [timeoutMs] : [timeoutMs, timeoutMs * 2, opts.lastWindowMs ?? CLI_READ_TIMEOUT_MS];

  for (let i = 0; i < windows.length; i += 1) {
    const win = windows[i]!;
    try {
      const res = await cliFetch(`${baseUrl}/api/v1/plugins/contributions`, {
        signal: AbortSignal.timeout(win),
      });
      if (!res.ok) {
        const retryIn =
          i < windows.length - 1 ? gatewayRetryPause(res, i) : null;
        if (retryIn !== null) {
          await res.body?.cancel().catch(() => {});
          await wait(retryIn);
          continue;
        }
        const body = (await res.json().catch(() => null)) as { error?: unknown; code?: unknown; message?: unknown } | null;
        const codeTag = typeof body?.code === "string" ? ` ${body.code}` : "";
        const msg = typeof body?.message === "string" ? body.message : body?.error;
        return {
          outcome: "invalid",
          detail: `did not return the plugin command list (HTTP ${res.status}${codeTag})${
            typeof msg === "string" ? `: ${msg.slice(0, 300)}` : ""
          }`,
        };
      }
      let doc: { cliCommands?: unknown } | null;
      try {
        doc = (await res.json()) as { cliCommands?: unknown } | null;
      } catch (err) {
        if (!inspectNetworkError(err).retryable) return { outcome: "invalid", detail: BAD_LIST_MSG };
        throw err;
      }
      if (!Array.isArray(doc?.cliCommands)) return { outcome: "invalid", detail: BAD_LIST_MSG };
      return {
        outcome: "ok",
        contributions: doc.cliCommands.filter(
          (row): row is PluginCliContributionEntry =>
            Boolean(row && typeof row === "object") &&
            typeof (row as { pluginId?: unknown }).pluginId === "string" &&
            typeof (row as { name?: unknown }).name === "string",
        ),
      };
    } catch (err) {
      const diag = inspectNetworkError(err);
      // A command waits out a restarting server's refusals, as built-in commands do: a refusal tries the next
      // window, and cliFetch's 5 s refused window still bounds the total. Help and listing keep the short window,
      // and the Linux sandbox, which refuses every connection, never waits (#4495).
      const again =
        diag.retryable || (opts.waitOutRefusals === true && diag.refused && linuxSandboxRefusedMessage() === undefined);
      if (i === windows.length - 1 || !again) {
        return { outcome: "unreachable", cause: err, attempts: i + 1, lastTimeoutMs: win };
      }
      await wait(RETRY_PAUSE_MS[i]!);
    }
  }
  return { outcome: "invalid", detail: BAD_LIST_MSG };
}

export async function findPluginStatusForCommand(
  baseUrl: string,
  name: string,
  timeoutMs: number = DEFAULT_DISCOVERY_MS,
): Promise<{ id: string; status: string; detail: string | null } | null> {
  const id = Object.hasOwn(CMD_TO_PLUGIN_ID, name) ? CMD_TO_PLUGIN_ID[name]! : name;
  try {
    const res = await cliFetch(`${baseUrl}/api/v1/plugins`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const doc = (await res.json()) as { plugins?: unknown } | null;
    if (!Array.isArray(doc?.plugins)) return null;
    const hit = doc.plugins.find(
      (p) =>
        Boolean(p && typeof p === "object") &&
        (p as { id?: unknown }).id === id &&
        typeof (p as { enabled?: unknown }).enabled === "boolean",
    ) as { enabled: boolean; status?: unknown; statusDetail?: unknown } | undefined;
    if (!hit) return null;
    return {
      id,
      status: hit.enabled ? (typeof hit.status === "string" ? hit.status : "running") : "disabled",
      detail: typeof hit.statusDetail === "string" ? hit.statusDetail : null,
    };
  } catch {
    return null;
  }
}

export function findPluginCliCommand(
  list: readonly PluginCliContributionEntry[],
  name: string,
): PluginCliContributionEntry | undefined {
  const alias = Object.hasOwn(CMD_ALIAS, name) ? CMD_ALIAS[name]! : name;
  return list.find((e) => e.name === name) ?? list.find((e) => e.name === alias);
}

interface InputStream extends AsyncIterable<Buffer | string> {
  isTTY?: boolean;
}

export function snippetArguments(argv: string[]) {
  let command: string | undefined;
  let help = false;
  let source: { flag: string; index: number } | undefined;
  let duplicate = false;
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--help" || tok === "-h") help = true;
    else if (tok === "--file" || tok === "--data-stdin" || tok === "--text-stdin") {
      if (source) duplicate = true;
      source = { flag: tok, index: i };
      if (tok === "--file") i += 1;
    } else if (tok.startsWith("--")) {
      if (tok !== "--json") i += 1;
    } else {
      command ??= tok;
    }
  }
  return { command, help, source, duplicate };
}

async function readBoundedStream(stream: AsyncIterable<Buffer | string>, maxBytes: number, tooBigMsg: string): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const piece of stream) {
    const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
    bytes += buf.byteLength;
    if (bytes > maxBytes) throw new Error(tooBigMsg);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function expandSnippetArgs(argv: string[], stdin: InputStream): Promise<string[]> {
  const { command, source, duplicate } = snippetArguments(argv);
  if (duplicate) throw new Error("Choose one snippet input source.");
  if (!source) return argv;
  const { flag, index } = source;
  const filePath = argv[index + 1];
  if (flag === "--file" && (!filePath || command !== "import")) throw new Error("Use import --file PATH.");
  if (flag !== "--file" && stdin.isTTY) throw new Error(`Pipe input into ${flag}.`);
  const text = await readBoundedStream(
    flag === "--file" ? createReadStream(filePath!) : stdin,
    SNIPPET_MAX_BYTES,
    "Snippet input exceeds 3 MiB.",
  );
  return [
    ...argv.slice(0, index),
    flag === "--text-stdin" ? "--text" : "--data",
    text,
    ...argv.slice(index + (flag === "--file" ? 2 : 1)),
  ];
}

async function expandStdinFlags(argv: readonly string[], stdin: InputStream, joined = false): Promise<string[]> {
  const hits: Array<{ flag: string; index: number; target: string }> = [];
  argv.forEach((tok, idx) => {
    const m = STDIN_FLAG_RE.exec(tok);
    if (m?.[1]) hits.push({ flag: tok, index: idx, target: m[1] });
  });
  if (hits.length === 0) return [...argv];
  if (hits.length > 1) throw new Error("Choose only one stdin input flag.");

  const { flag, index, target } = hits[0]!;
  const valueFlag = `--${target}`;
  if (argv.includes(valueFlag)) throw new Error(`Choose only one of ${flag} and ${valueFlag}.`);
  if (stdin.isTTY === true) throw new Error(`${flag} requires piped stdin.`);

  const raw = (await readBoundedStream(stdin, STDIN_MAX_BYTES, `${flag} input exceeds 16 KiB.`)).replace(/\r?\n$/u, "");
  if (!raw || /[\r\n]/u.test(raw)) throw new Error(`${flag} requires exactly one non-empty stdin line.`);
  const expanded = joined ? [`${valueFlag}=${raw}`] : [valueFlag, raw];
  return [...argv.slice(0, index), ...expanded, ...argv.slice(index + 1)];
}

async function writeFlushed(stream: Writable, text: string): Promise<void> {
  if (!text) return;
  const line = text.endsWith("\n") ? text : `${text}\n`;
  await new Promise<void>((resolve, reject) => {
    const finish = (err?: Error | null) => {
      stream.off("error", onErr);
      stream.off("close", onClose);
      if (err && !("code" in err && err.code === "EPIPE")) reject(err);
      else resolve();
    };
    const onErr = (e: Error) => finish(e);
    const onClose = () => finish(stream.errored ?? new Error("Plugin CLI output stream closed before flushing"));
    stream.once("error", onErr);
    stream.once("close", onClose);
    if (stream.destroyed) {
      if (stream.closed) process.nextTick(onClose);
      return;
    }
    try {
      stream.write(line, (err) => {
        if (!err) finish();
      });
    } catch (err) {
      stream.off("error", onErr);
      stream.off("close", onClose);
      reject(err);
    }
  });
}

let proxyAgent: Dispatcher | undefined;

export function allowLongRequests(): void {
  setGlobalDispatcher(new Agent({ headersTimeout: PLUGIN_CLI_HEADERS_TIMEOUT_MS }));
}

// Drain or destroy undici pools so the process exits cleanly without Windows UV_HANDLE_CLOSING aborts (#828) or dangling handles (#1815).
export async function exitWhenIdle(code: number, abortRequests = false): Promise<void> {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 5_000).unref();
  const agents = [proxyAgent, getGlobalDispatcher()];
  proxyAgent = undefined;
  if (abortRequests) process.on("unhandledRejection", () => {});
  await Promise.all(
    agents.map((a) => (abortRequests ? a?.destroy() : a?.close())?.catch(() => {})),
  );
}

export async function runPluginCliCommand(
  baseUrl: string,
  pluginId: string,
  argv: string[],
  streams: { stdout: Writable; stderr: Writable } = { stdout: process.stdout, stderr: process.stderr },
  stdin: InputStream = process.stdin,
): Promise<number> {
  let finalArgv: string[];
  try {
    // Tasks answers help itself (rendersHelp), so a help request must not read stdin, as the host's own help never did (#5886).
    // Tasks also gets a piped value as one `--flag=value` token, so a piped "--help" stays a value.
    const tasksHelp = pluginId === "tasks" && argv.some((t) => t === "-h" || t === "--help");
    finalArgv =
      pluginId === "snippets"
        ? await expandSnippetArgs(argv, stdin)
        : tasksHelp
          ? [...argv]
          : await expandStdinFlags(argv, stdin, pluginId === "tasks");
  } catch (err) {
    await writeFlushed(streams.stderr, err instanceof Error ? err.message : String(err));
    return 1;
  }

  proxyAgent ??= new Agent({ headersTimeout: PLUGIN_CLI_HEADERS_TIMEOUT_MS });
  const threadId = resolveContextThreadId();
  const projectId = resolveContextProjectId();
  const url = `${baseUrl}/api/v1/plugins/${encodeURIComponent(pluginId)}/cli`;
  const grant =
    pluginId === "automations" && finalArgv[0] === "report"
      ? loopGrantFor(url)
      : undefined;
  const send = () =>
    cliFetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(grant ? { [LOOP_GRANT_HEADER]: grant } : {}),
      },
      body: JSON.stringify({
        argv: finalArgv,
        cwd: process.cwd(),
        ...(threadId ? { threadId } : {}),
        ...(projectId ? { projectId } : {}),
      }),
      dispatcher: proxyAgent,
    });
  // A read-only command whose answer was lost in transit asks again, like discovery does. Others run once (#3506).
  const readOnly =
    Object.hasOwn(READ_ONLY_SUBCOMMANDS, pluginId) &&
    READ_ONLY_SUBCOMMANDS[pluginId]!.has(finalArgv[0] ?? "");
  let res: Response;
  for (let attempt = 0; ; attempt += 1) {
    const last = !readOnly || attempt === RETRY_PAUSE_MS.length;
    try {
      res = await send();
    } catch (err) {
      if (last || !inspectNetworkError(err).retryable) throw err;
      await pause(RETRY_PAUSE_MS[attempt]!);
      continue;
    }
    const retryIn = last ? null : gatewayRetryPause(res, attempt);
    if (retryIn === null) break;
    await res.body?.cancel().catch(() => {});
    await pause(retryIn);
  }

  const raw = await res.text().catch(() => "");
  let payload: {
    exitCode?: unknown;
    stdout?: unknown;
    stderr?: unknown;
    error?: unknown;
    code?: unknown;
    message?: unknown;
  } | null = null;
  let plain = "";
  try {
    payload = JSON.parse(raw);
  } catch {
    plain = raw.slice(0, 4096).replace(/[\s\p{Cc}]+/gu, " ").trim();
  }

  if (!payload || typeof payload.exitCode !== "number") {
    const codeTag = typeof payload?.code === "string" ? ` ${payload.code}` : "";
    // A 4xx turned the request away before it ran: nothing was created, and a relay's plain text says why.
    const refused = res.status >= 400 && res.status < 500;
    const refusal =
      refused && !plain.startsWith("<")
        ? [...plain].slice(0, 200).join("")
        : "";
    const msg =
      typeof payload?.error === "string"
        ? payload.error
        : typeof payload?.message === "string"
          ? `${payload.message} (HTTP ${res.status}${codeTag})`
          : refusal
            ? `${refusal} (HTTP ${res.status})`
            : `Unexpected response from the plugin CLI endpoint (HTTP ${res.status})`;
    // A wake is created before the plugin answers, so a lost answer may hide a live timer (#3414).
    const lostWake =
      pluginId === "automations" &&
      finalArgv[0] === "wake" &&
      (res.status >= 500 || (!payload && !refused))
        ? `\nThe wake event may already exist. Check room-cli wake list before you send it again.`
        : "";
    await writeFlushed(streams.stderr, msg + lostWake);
    return 1;
  }

  if (typeof payload.stdout === "string" && payload.stdout.length > 0) await writeFlushed(streams.stdout, payload.stdout);
  if (typeof payload.stderr === "string" && payload.stderr.length > 0) await writeFlushed(streams.stderr, payload.stderr);
  return payload.exitCode;
}
