import { Buffer } from "node:buffer";
import { Command } from "commander";
import { TERMINAL_DATA_MAX_BYTES } from "@cloudroom/domain";
import {
  RoomHttpError,
  type RoomSdk,
  type TerminalCreateScope,
  type TerminalListScope,
} from "@cloudroom/sdk";
import { createNodeWebsocketFactory } from "@cloudroom/sdk/node-websocket";
import {
  terminalServerMessageSchema,
  type TerminalSession,
} from "@cloudroom/server-contract";
import { action, CliExitError } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { outputJson } from "./helpers.js";
import { resolveMachineHostId, resolveMachineTargetOption } from "./machine.js";

const DEFAULT_TERMINAL_COLS = 80;
const DEFAULT_TERMINAL_ROWS = 24;
const WAIT_TIMEOUT_EXIT_CODE = 124;

interface ScopeFlags {
  cwd?: string;
  environment?: string;
  host?: string;
  machine?: string;
  thread?: string;
}

interface OutputQueryFlags {
  json?: boolean;
  limitChunks?: string;
  sinceSeq?: string;
  tailBytes?: string;
}

interface WaitFlags extends OutputQueryFlags {
  contains?: string;
  exit?: boolean;
  fromStart?: boolean;
  pollInterval?: string;
  regex?: string;
  timeout?: string;
}

interface SendFlags {
  enter?: boolean;
  json?: boolean;
  stdin?: boolean;
  text?: string;
}

function attachScopeFlags(cmd: Command): Command {
  return cmd
    .option("--thread <id>", "Thread-scoped terminal")
    .option("--environment <id>", "Environment-scoped terminal")
    .option("--machine <id-or-name>", "Machine-scoped terminal")
    .option("--host <id-or-name>", "Alias for --machine")
    .option("--cwd <path>", "Working directory for --machine or --host");
}

function parseIntFlag(
  raw: string,
  flag: string,
  allowZero: boolean,
): number {
  const n = Number.parseInt(raw, 10);
  const min = allowZero ? 0 : 1;
  if (!Number.isFinite(n) || n < min || String(n) !== raw) {
    throw new Error(
      `${flag} must be a ${allowZero ? "non-negative" : "positive"} integer`,
    );
  }
  return n;
}

function parseOptionalPosInt(
  raw: string | undefined,
  fallback: number,
  flag: string,
): number {
  return raw === undefined ? fallback : parseIntFlag(raw, flag, false);
}

function splitBufferChunks(buf: Buffer): Buffer[] {
  const slices: Buffer[] = [];
  for (let i = 0; i < buf.byteLength; i += TERMINAL_DATA_MAX_BYTES) {
    slices.push(
      buf.subarray(i, Math.min(i + TERMINAL_DATA_MAX_BYTES, buf.byteLength)),
    );
  }
  return slices;
}

function buildOutputParams(opts: OutputQueryFlags) {
  return {
    ...(opts.sinceSeq !== undefined
      ? { sinceSeq: parseIntFlag(opts.sinceSeq, "--since-seq", true) }
      : {}),
    ...(opts.tailBytes !== undefined
      ? { tailBytes: parseIntFlag(opts.tailBytes, "--tail-bytes", false) }
      : {}),
    ...(opts.limitChunks !== undefined
      ? { limitChunks: parseIntFlag(opts.limitChunks, "--limit-chunks", false) }
      : {}),
  };
}

async function resolveListScope(
  opts: ScopeFlags,
  serverUrl: string,
): Promise<TerminalListScope> {
  const machine = resolveMachineTargetOption({
    machine: opts.machine,
    host: opts.host,
  });
  const selected = [opts.thread, opts.environment, machine].filter(
    (v) => v !== undefined,
  );
  if (selected.length !== 1) {
    throw new Error(
      "Provide exactly one terminal scope: --thread, --environment, or --machine/--host.",
    );
  }
  if (opts.cwd !== undefined && machine === undefined) {
    throw new Error("--cwd can only be used with --machine or --host.");
  }
  if (opts.thread !== undefined) {
    return { kind: "thread", threadId: opts.thread };
  }
  if (opts.environment !== undefined) {
    return { kind: "environment", environmentId: opts.environment };
  }
  const hostId = await resolveMachineHostId({
    serverUrl,
    target: machine ?? "",
  });
  return {
    kind: "host_path",
    hostId,
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  };
}

async function resolveCreateScope(
  opts: ScopeFlags,
  serverUrl: string,
): Promise<TerminalCreateScope> {
  const scope = await resolveListScope(opts, serverUrl);
  return scope.kind === "host_path"
    ? { ...scope, cwd: scope.cwd ?? null }
    : scope;
}

function resolveStartSpec(
  commandFlag: string | undefined,
  positional: readonly string[],
):
  | { mode: "shell" }
  | { mode: "command"; command: string }
  | { mode: "argv"; argv: string[] } {
  if (commandFlag !== undefined && positional.length > 0) {
    throw new Error(
      "Provide either --command or positional command args, not both",
    );
  }
  if (commandFlag !== undefined) {
    const trimmed = commandFlag.trim();
    if (!trimmed) throw new Error("--command must not be empty");
    return { mode: "command", command: trimmed };
  }
  if (positional.length > 0) {
    return { mode: "argv", argv: [...positional] };
  }
  return { mode: "shell" };
}

export async function resolveSendData(
  opts: SendFlags,
  stdin: NodeJS.ReadableStream = process.stdin,
): Promise<Buffer> {
  if (opts.text !== undefined && opts.stdin) {
    throw new Error("Provide only one of --text or --stdin");
  }
  if (opts.text === undefined && !opts.stdin) {
    throw new Error("Provide one of --text or --stdin");
  }
  const payload =
    opts.text !== undefined
      ? Buffer.from(opts.text, "utf8")
      : await new Promise<Buffer>((resolve, reject) => {
          const parts: Buffer[] = [];
          stdin.on("data", (part: Buffer) => parts.push(part));
          stdin.on("error", reject);
          stdin.on("end", () => resolve(Buffer.concat(parts)));
        });
  if (!opts.enter) return payload;
  const eol = process.platform === "win32" ? "\r" : "\n";
  return Buffer.concat([payload, Buffer.from(eol, "utf8")]);
}

function buildWsEndpoint(baseUrl: string, terminalId: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const prefix = url.pathname.replace(/\/+$/u, "");
  url.pathname = `${prefix}/ws/terminals/${encodeURIComponent(terminalId)}`;
  url.search = "";
  url.hash = "";
  return url.href;
}

async function attachInteractive(
  baseUrl: string,
  terminalId: string,
): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Attach requires an interactive terminal");
  }

  const ws = createNodeWebsocketFactory()(buildWsEndpoint(baseUrl, terminalId));
  const wasRaw = process.stdin.isRaw;
  let awaitingDetachKey = false;

  const pushInput = (data: Buffer) => {
    for (const part of splitBufferChunks(data)) {
      ws.send(
        JSON.stringify({ type: "input", dataBase64: part.toString("base64") }),
      );
    }
  };

  const handleStdin = (chunk: Buffer) => {
    if (chunk.length === 1 && chunk[0] === 0x02) {
      awaitingDetachKey = true;
      return;
    }
    if (awaitingDetachKey) {
      awaitingDetachKey = false;
      if (chunk.length === 1 && chunk[0] === 0x64) {
        ws.close();
        return;
      }
      pushInput(Buffer.from([0x02]));
    }
    pushInput(chunk);
  };

  const handleResize = () => {
    ws.send(
      JSON.stringify({
        type: "resize",
        cols: process.stdout.columns || DEFAULT_TERMINAL_COLS,
        rows: process.stdout.rows || DEFAULT_TERMINAL_ROWS,
      }),
    );
  };

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      handleResize();
    };
    ws.onerror = () => reject(new Error("Terminal websocket failed"));
    ws.onclose = () => resolve();
    ws.onmessage = (event) => {
      const msg = terminalServerMessageSchema.parse(
        JSON.parse(String(event.data)),
      );
      if (msg.type === "output") {
        process.stdout.write(Buffer.from(msg.chunk.dataBase64, "base64"));
      } else if (msg.type === "exited") {
        ws.close();
      } else if (msg.type === "error") {
        reject(new Error(msg.message));
      }
    };
    process.stdin.on("data", handleStdin);
    process.stdout.on("resize", handleResize);
  }).finally(() => {
    process.stdin.off("data", handleStdin);
    process.stdout.off("resize", handleResize);
    process.stdin.setRawMode(wasRaw);
    process.stdin.pause();
    // Always close the socket so a failed attach does not keep the event loop alive (#1815).
    ws.close();
  });
}

function makeExitedBeforeMatchError(terminalId: string): CliExitError {
  return new CliExitError(
    `Terminal ${terminalId} exited before the requested output matched`,
    WAIT_TIMEOUT_EXIT_CODE,
  );
}

async function fetchOutputForWait(
  sdk: RoomSdk,
  terminalId: string,
  query: ReturnType<typeof buildOutputParams>,
) {
  try {
    return await sdk.terminals.output({ terminalId, ...query });
  } catch (err: unknown) {
    if (
      err instanceof RoomHttpError &&
      err.status === 409 &&
      err.code === "terminal_output_unavailable"
    ) {
      throw makeExitedBeforeMatchError(terminalId);
    }
    throw err;
  }
}

async function pollTerminalWait(
  baseUrl: string,
  terminalId: string,
  opts: WaitFlags,
): Promise<{ matched: string; nextSeq: number; terminalId: string }> {
  const modes = [
    opts.contains !== undefined,
    opts.regex !== undefined,
    opts.exit === true,
  ].filter(Boolean).length;
  if (modes !== 1) {
    throw new Error("Provide exactly one of --contains, --regex, or --exit");
  }

  const sdk = createCliRoomSdk(baseUrl);
  const timeoutMs = parseOptionalPosInt(opts.timeout, 30, "--timeout") * 1000;
  const pollMs = parseOptionalPosInt(opts.pollInterval, 500, "--poll-interval");
  const pattern = opts.regex !== undefined ? new RegExp(opts.regex, "u") : null;
  const deadline = Date.now() + timeoutMs;

  let cursor: number | undefined = opts.fromStart ? 0 : undefined;
  if (!opts.exit && cursor === undefined) {
    const initial = await fetchOutputForWait(sdk, terminalId, {
      limitChunks: 1,
      tailBytes: 1,
    });
    cursor = initial.exitCode === undefined ? initial.nextSeq : 0;
  }

  while (Date.now() <= deadline) {
    if (opts.exit) {
      const session = await sdk.terminals.get({ terminalId });
      if (session.status === "exited") {
        return { matched: "exit", nextSeq: cursor ?? 0, terminalId };
      }
      await new Promise((r) => setTimeout(r, pollMs));
      continue;
    }

    const out = await fetchOutputForWait(sdk, terminalId, {
      ...buildOutputParams(opts),
      ...(cursor !== undefined ? { sinceSeq: cursor } : {}),
    });
    cursor = out.nextSeq;

    const text = out.chunks
      .map((c) => Buffer.from(c.dataBase64, "base64").toString("utf8"))
      .join("");
    if (opts.contains !== undefined && text.includes(opts.contains)) {
      return { matched: opts.contains, nextSeq: cursor, terminalId };
    }
    if (pattern?.test(text)) {
      return { matched: opts.regex ?? "", nextSeq: cursor, terminalId };
    }
    if (out.exitCode !== undefined) {
      throw makeExitedBeforeMatchError(terminalId);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  throw new CliExitError(
    `Timed out waiting for terminal ${terminalId}`,
    WAIT_TIMEOUT_EXIT_CODE,
  );
}

function renderSessionsTable(sessions: TerminalSession[]): void {
  if (sessions.length === 0) {
    console.log("No terminal sessions found");
    return;
  }
  const rows = sessions.map((s) => [
    s.id,
    s.title,
    s.status,
    `${s.cols}x${s.rows}`,
  ]);
  printBorderlessTable(
    {
      head: ["ID", "Title", "Status", "Size"],
      colWidths: columnWidths(rows, [12, 24, 14, 10]),
    },
    rows,
  );
}

export function registerTerminalCommands(
  program: Command,
  getUrl: () => string,
): void {
  const terminal = program
    .command("terminal")
    .description(
      "Manage terminal sessions across threads, environments, and machines",
    );

  attachScopeFlags(
    terminal
      .command("list")
      .description("List terminal sessions in exactly one scope")
      .option("--json", "Print machine-readable JSON output"),
  ).action(
    action(async (opts: ScopeFlags & { json?: boolean }) => {
      const url = getUrl();
      const res = await createCliRoomSdk(url).terminals.list({
        scope: await resolveListScope(opts, url),
      });
      if (outputJson(opts, res)) return;
      renderSessionsTable(res.sessions);
    }),
  );

  attachScopeFlags(
    terminal
      .command("create [command...]")
      .alias("start")
      .description("Create a terminal session in exactly one scope")
      .option("--title <title>", "Terminal title")
      .option(
        "--command <command>",
        "Command to run instead of an interactive shell",
      )
      .option("--cols <n>", "Initial terminal columns")
      .option("--rows <n>", "Initial terminal rows")
      .option("--attach", "Attach after creating")
      .option("--json", "Print machine-readable JSON output"),
  ).action(
    action(
      async (
        commandParts: string[],
        opts: ScopeFlags & {
          attach?: boolean;
          cols?: string;
          command?: string;
          json?: boolean;
          rows?: string;
          title?: string;
        },
      ) => {
        const url = getUrl();
        const start = resolveStartSpec(opts.command, commandParts);
        const session = await createCliRoomSdk(url).terminals.create({
          cols: parseOptionalPosInt(opts.cols, DEFAULT_TERMINAL_COLS, "--cols"),
          rows: parseOptionalPosInt(opts.rows, DEFAULT_TERMINAL_ROWS, "--rows"),
          scope: await resolveCreateScope(opts, url),
          title: opts.title,
          start,
        });
        if (outputJson(opts, session)) return;
        console.log(`Created terminal ${session.id} (${session.title})`);
        if (opts.attach) {
          await attachInteractive(url, session.id);
        }
      },
    ),
  );

  terminal
    .command("show <terminalId>")
    .description("Show a terminal session")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: { json?: boolean }) => {
        const session = await createCliRoomSdk(getUrl()).terminals.get({
          terminalId,
        });
        if (outputJson(opts, session)) return;
        console.log(JSON.stringify(session, null, 2));
      }),
    );

  terminal
    .command("attach <terminalId>")
    .description("Attach to a running terminal session")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: { json?: boolean }) => {
        const url = getUrl();
        if (opts.json) {
          const session = await createCliRoomSdk(url).terminals.get({
            terminalId,
          });
          outputJson(opts, session);
          return;
        }
        await attachInteractive(url, terminalId);
      }),
    );

  terminal
    .command("send <terminalId>")
    .description("Send input to a terminal session")
    .option("--text <text>", "Text to send")
    .option("--stdin", "Read bytes from stdin")
    .option("--enter", "Append a newline")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: SendFlags) => {
        const data = await resolveSendData(opts);
        const chunks = splitBufferChunks(data);
        if (chunks.length === 0) {
          throw new CliExitError("Terminal input cannot be empty", 1);
        }
        const sdk = createCliRoomSdk(getUrl());
        let latest: TerminalSession | undefined;
        for (const chunk of chunks) {
          latest = await sdk.terminals.input({
            terminalId,
            dataBase64: chunk.toString("base64"),
          });
        }
        if (outputJson(opts, latest)) return;
        console.log(`Sent input to terminal ${terminalId}`);
      }),
    );

  terminal
    .command("resize <terminalId>")
    .description("Resize a terminal session")
    .requiredOption("--cols <n>", "Terminal columns")
    .requiredOption("--rows <n>", "Terminal rows")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          terminalId: string,
          opts: { cols: string; json?: boolean; rows: string },
        ) => {
          const session = await createCliRoomSdk(getUrl()).terminals.resize({
            terminalId,
            cols: parseIntFlag(opts.cols, "--cols", false),
            rows: parseIntFlag(opts.rows, "--rows", false),
          });
          if (outputJson(opts, session)) return;
          console.log(
            `Resized terminal ${terminalId} to ${session.cols}x${session.rows}`,
          );
        },
      ),
    );

  terminal
    .command("output <terminalId>")
    .description("Print terminal output from daemon scrollback")
    .option("--since-seq <n>", "Only output chunks from this sequence")
    .option("--tail-bytes <n>", "Bound output to the latest N bytes")
    .option("--limit-chunks <n>", "Bound output to the latest N chunks")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: OutputQueryFlags) => {
        const out = await createCliRoomSdk(getUrl()).terminals.output({
          terminalId,
          ...buildOutputParams(opts),
        });
        if (outputJson(opts, out)) return;
        for (const c of out.chunks) {
          process.stdout.write(Buffer.from(c.dataBase64, "base64"));
        }
      }),
    );

  terminal
    .command("wait <terminalId>")
    .description("Wait for terminal output or exit")
    .option("--contains <text>", "Wait until output contains text")
    .option(
      "--regex <pattern>",
      "Wait until output matches a regular expression",
    )
    .option("--exit", "Wait until the terminal exits")
    .option("--from-start", "Include existing scrollback from sequence 0")
    .option("--timeout <seconds>", "Timeout in seconds", "30")
    .option("--poll-interval <ms>", "Polling interval in milliseconds", "500")
    .option("--tail-bytes <n>", "Bound each output poll to N bytes")
    .option("--limit-chunks <n>", "Bound each output poll to N chunks")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: WaitFlags) => {
        const res = await pollTerminalWait(getUrl(), terminalId, opts);
        if (outputJson(opts, res)) return;
        console.log(`Terminal ${terminalId} matched ${res.matched}`);
      }),
    );

  terminal
    .command("rename <terminalId> <title>")
    .description("Rename a terminal session")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          terminalId: string,
          title: string,
          opts: { json?: boolean },
        ) => {
          const session = await createCliRoomSdk(getUrl()).terminals.rename({
            terminalId,
            title,
          });
          if (outputJson(opts, session)) return;
          console.log(`Renamed terminal ${terminalId} to ${session.title}`);
        },
      ),
    );

  terminal
    .command("restart <terminalId>")
    .description("Replace a terminal with a shell in the same scope")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (terminalId: string, opts: { json?: boolean }) => {
        const session = await createCliRoomSdk(getUrl()).terminals.restart({
          terminalId,
        });
        if (outputJson(opts, session)) return;
        console.log(`Restarted terminal ${terminalId} as ${session.id}`);
      }),
    );

  terminal
    .command("close <terminalId>")
    .alias("stop")
    .description("Close a terminal session")
    .option("--if-clean", "Only close if no user input was sent")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          terminalId: string,
          opts: { ifClean?: boolean; json?: boolean },
        ) => {
          const session = await createCliRoomSdk(getUrl()).terminals.close({
            terminalId,
            mode: opts.ifClean ? "if-clean" : "force",
          });
          if (outputJson(opts, session)) return;
          console.log(`Closed terminal ${terminalId}`);
        },
      ),
    );
}
