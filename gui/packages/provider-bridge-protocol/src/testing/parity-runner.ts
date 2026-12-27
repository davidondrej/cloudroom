import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ThreadEvent } from "@cloudroom/domain";
import { readBoundedLines } from "../bridge-kit/bounded-line-reader.js";
import type { BridgeRecordingEntry } from "../bridge-kit/bridge-recorder.js";
import {
  countTurns,
  type RecordedCellReplay,
} from "../conformance/recorded.js";
import { THREAD_DELTA_NOTIFICATION_METHOD } from "../thread-delta.js";
import { ThreadEventGrammar } from "../thread-event-grammar.js";
import { PROVIDER_BRIDGE_PROTOCOL_VERSION } from "../version.js";
import {
  assembleRecordedEvents,
  type CreateParityAssembler,
  decodeWireMessage,
  extractReleaseStopThreadId,
  type ParityAssembler,
  type ParityGrammarViolation,
  recordAssembledBatch,
} from "./parity-compare.js";
import {
  type BridgeRecording,
  listRecordedCells,
  type RecordedCell,
  readBridgeRecording,
  withCurrentBridgeLane,
} from "./recording.js";

export interface ProviderBridgeLaunch {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface ResolveProviderBridgeLaunchOptions {
  modulePath: string;
  pluginId: string;
  cwd?: string;
  dataDir?: string;
  bootstrapPath?: string;
  nodeArgs?: string[];
}

export type ReplayDialect = "json-rpc" | "claude-cli" | "pi-rpc";

export interface ReplayProviderProfile {
  dialect: ReplayDialect;
  env(args: {
    replayCommand: string[];
    wrapperPath: string;
    stateDir: string;
  }): Record<string, string>;
  rewriteRuntimeLine?(line: string, args: { replayCommand: string[] }): string;
  prepareState?(args: {
    recording: BridgeRecording;
    stateDir: string;
    workspaceDir: string;
  }): void;
}

export interface ReplayRecordingOptions {
  recordingDir: string;
  providerId: string;
  bridge: ProviderBridgeLaunch;
  profile?: ReplayProviderProfile;
  createAssembler: CreateParityAssembler;
  createPlanAssembler?: CreateParityAssembler;
  planFromCurrentLane?: boolean;
  timeoutMs?: number;
  orderTimeoutMs?: number;
  settleMs?: number;
  drainMs?: number;
  onStderr?: (text: string) => void;
}

export interface ParityRun {
  providerId: string;
  recordingDir: string;
  lines: string[];
  lineTimes: number[];
  lineAfter: Array<{ run: number; seq: number; ts: number } | null>;
  events: ThreadEvent[];
  grammarViolations: ParityGrammarViolation[];
  stalls: string[];
  stderr: string;
  exitCode: number | null;
}

export interface ReplayRecordedCellsOptions {
  recordingsRoot: string;
  servesProvider: (providerId: string) => boolean;
  cells?: readonly string[];
  bridge: (cell: RecordedCell) => {
    launch: ProviderBridgeLaunch;
    profile?: ReplayProviderProfile;
  };
  createAssembler: CreateParityAssembler;
  timeoutMs?: number;
  onStderr?: (text: string) => void;
}

export const PARITY_INITIALIZE_ID = "parity-initialize";

export const DEFAULT_REPLAY_PROFILE: ReplayProviderProfile = {
  dialect: "json-rpc",
  env: () => ({}),
};

const SOURCE_WORKER_ENTRY = fileURLToPath(
  new URL("../bridge-worker-entry.ts", import.meta.url),
);
const BUNDLED_WORKER_ENTRY = fileURLToPath(
  new URL("./provider-bridge-worker-entry.mjs", import.meta.url),
);
const REPLAY_CHILD_FILE = fileURLToPath(
  new URL("./replay-provider-child.mjs", import.meta.url),
);

interface ReplayStep {
  readonly entry: BridgeRecordingEntry;
  readonly frame: Record<string, unknown> | null;
  readonly turnsBefore: { started: number; completed: number };
  readonly eventsBefore: number;
}

interface CursorPos {
  readonly run: number;
  readonly seq: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms);
  });
}

function isRequestFrame(frame: Record<string, unknown> | null): boolean {
  return (
    frame !== null && frame.id !== undefined && typeof frame.method === "string"
  );
}

function isResponseFrame(frame: Record<string, unknown> | null): boolean {
  return frame !== null && frame.id !== undefined && frame.method === undefined;
}

function isTypeScriptPath(filePath: string): boolean {
  return /\.[cm]?tsx?$/u.test(filePath);
}

export function resolveProviderBridgeBootstrapPath(): string {
  for (const candidate of [SOURCE_WORKER_ENTRY, BUNDLED_WORKER_ENTRY]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `provider-bridge bootstrap not found at ${SOURCE_WORKER_ENTRY} or ${BUNDLED_WORKER_ENTRY}`,
  );
}

export function resolveProviderBridgeLaunch(
  options: ResolveProviderBridgeLaunchOptions,
): ProviderBridgeLaunch {
  if (!isAbsolute(options.modulePath)) {
    throw new Error(
      `bridge module path must be absolute: ${options.modulePath}`,
    );
  }
  const bootstrapPath =
    options.bootstrapPath ?? resolveProviderBridgeBootstrapPath();
  const dataDir =
    options.dataDir ?? mkdtempSync(join(tmpdir(), "bb-parity-data-"));
  const nodeArgs =
    options.nodeArgs ??
    (isTypeScriptPath(bootstrapPath)
      ? ["--conditions=source", "--import", import.meta.resolve("tsx")]
      : isTypeScriptPath(options.modulePath)
        ? ["--import", import.meta.resolve("tsx")]
        : []);

  return {
    command: process.execPath,
    args: [
      ...nodeArgs,
      bootstrapPath,
      options.modulePath,
      options.pluginId,
      dataDir,
    ],
    cwd: options.cwd ?? process.cwd(),
    env: {},
  };
}

function createReplaySandbox(
  recordingDir: string,
  profile: ReplayProviderProfile,
) {
  const stateDir = mkdtempSync(join(tmpdir(), "bb-parity-replay-"));
  const workspaceDir = realpathSync(
    mkdtempSync(join(tmpdir(), "bb-parity-ws-")),
  );
  const replayCommand = [
    process.execPath,
    REPLAY_CHILD_FILE,
    "--recording",
    resolve(recordingDir),
    "--dialect",
    profile.dialect,
    "--state",
    stateDir,
  ];
  const wrapperPath = join(stateDir, "replay-provider.mjs");
  const cursorFile = join(stateDir, "cursor");
  const forwardedArgs = JSON.stringify(replayCommand.slice(2)).slice(1, -1);

  writeFileSync(
    wrapperPath,
    `#!/usr/bin/env node\nprocess.argv.splice(2, 0, ${forwardedArgs});\nawait import(${JSON.stringify(pathToFileURL(REPLAY_CHILD_FILE).href)});\n`,
    { mode: 0o755 },
  );

  return {
    stateDir,
    workspaceDir,
    replayCommand,
    wrapperPath,
    writeCursor(target: CursorPos | "end"): void {
      writeFileSync(
        cursorFile,
        target === "end" ? "end" : `${target.run} ${target.seq}`,
      );
    },
    cleanup(): void {
      rmSync(stateDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    },
  };
}

function patchRecordedRuntimeEnv(line: string, workspaceDir: string): string {
  if (!line.includes('"PATH"') && !line.includes('"cwd"')) return line;
  const frame = decodeWireMessage(line);
  const params = frame?.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== "object") return line;

  let dirty = false;
  const opts = params.options as Record<string, unknown> | undefined;
  const envVars = opts?.envVars as Record<string, unknown> | undefined;
  if (envVars && typeof envVars.PATH === "string") {
    envVars.PATH = process.env.PATH ?? envVars.PATH;
    dirty = true;
  }
  if (typeof params.cwd === "string") {
    params.cwd = workspaceDir;
    dirty = true;
  }
  return dirty ? JSON.stringify(frame) : line;
}

function planRuntimeTimeline(
  recording: BridgeRecording,
  assembler: ParityAssembler,
): ReplayStep[] {
  const timeline: ReplayStep[] = [];
  const seenEvents: ThreadEvent[] = [];

  for (const entry of recording.entries) {
    const frame = decodeWireMessage(entry.line);
    if (entry.dir === "bridge→runtime") {
      if (frame?.method === THREAD_DELTA_NOTIFICATION_METHOD) {
        try {
          seenEvents.push(
            ...assembler.assembleMessage(
              frame as { method?: string; params?: unknown },
            ),
          );
        } catch {
          // Ignore malformed/legacy deltas when computing pacing gates.
        }
      }
      continue;
    }
    if (entry.dir === "runtime→bridge") {
      timeline.push({
        entry,
        frame,
        turnsBefore: countTurns(seenEvents),
        eventsBefore: seenEvents.length,
      });
    }
  }
  return timeline;
}

function collectRecordedBridgeReplies(
  recording: BridgeRecording,
  steps: readonly ReplayStep[],
): Map<string, Record<string, unknown>[]> {
  const methodByRunAndId = new Map<string, string>();
  for (const entry of recording.entries) {
    if (entry.dir !== "bridge→runtime") continue;
    const frame = decodeWireMessage(entry.line);
    if (isRequestFrame(frame)) {
      const key = `${entry.run}:${String(frame!.id)}`;
      if (!methodByRunAndId.has(key)) {
        methodByRunAndId.set(key, String(frame!.method));
      }
    }
  }

  const queues = new Map<string, Record<string, unknown>[]>();
  for (const step of steps) {
    if (!isResponseFrame(step.frame)) continue;
    const method =
      methodByRunAndId.get(`${step.entry.run}:${String(step.frame!.id)}`) ??
      "?";
    const list = queues.get(method);
    if (list) list.push(step.frame!);
    else queues.set(method, [step.frame!]);
  }
  return queues;
}

function detectRecordedCwd(recording: BridgeRecording): string | null {
  for (const entry of recording.entries) {
    if (entry.dir !== "runtime→bridge") continue;
    const frame = decodeWireMessage(entry.line);
    const params = frame?.params;
    if (!params || typeof params !== "object") continue;
    const cwd = Reflect.get(params, "cwd");
    if (typeof cwd === "string" && cwd.length > 0) return cwd;
  }
  return null;
}

class LiveBridgeDriver {
  readonly lines: string[] = [];
  readonly lineTimes: number[] = [];
  readonly lineAfter: ParityRun["lineAfter"] = [];
  readonly events: ThreadEvent[] = [];
  readonly grammarViolations: ParityGrammarViolation[] = [];
  readonly stalls: string[] = [];
  stderr = "";

  readonly #child: ChildProcess;
  readonly #exitPromise: Promise<number | null>;
  readonly #grammar = new ThreadEventGrammar();
  readonly #assembler: ParityAssembler;
  readonly #answers: Map<string, Record<string, unknown>[]>;
  readonly #answered = new Set<string>();
  readonly #startedAt = Date.now();
  readonly #restoreCwd: (raw: string) => string;
  #lastActivityAt = this.#startedAt;
  #anchor: { run: number; seq: number; ts: number } | null = null;

  constructor(args: {
    child: ChildProcess;
    assembler: ParityAssembler;
    answers: Map<string, Record<string, unknown>[]>;
    recordedCwd: string | null;
    workspaceDir: string;
    onStderr?: (text: string) => void;
  }) {
    this.#child = args.child;
    this.#assembler = args.assembler;
    this.#answers = args.answers;
    this.#restoreCwd =
      args.recordedCwd === null || args.recordedCwd === args.workspaceDir
        ? (raw) => raw
        : (raw) => raw.split(args.workspaceDir).join(args.recordedCwd!);

    this.#exitPromise = new Promise<number | null>((resolveExit) => {
      this.#child.on("exit", (code) => resolveExit(code));
    });
    this.#child.stderr?.setEncoding("utf8").on("data", (text: string) => {
      this.stderr += text;
      args.onStderr?.(text);
    });

    readBoundedLines({
      input: this.#child.stdout!,
      onLine: (raw) => this.#onStdoutLine(raw),
      onOverflow: (bytes) => {
        this.stalls.push(`oversized bridge line (${bytes} bytes)`);
      },
    });
  }

  get exited(): boolean {
    return this.#child.exitCode !== null;
  }

  get quietDurationMs(): number {
    return Date.now() - this.#lastActivityAt;
  }

  hasAnswered(id: string): boolean {
    return this.#answered.has(id);
  }

  clearGrammarThread(threadId: string): void {
    this.#grammar.clearThread(threadId);
  }

  send(line: string, anchor?: { run: number; seq: number; ts: number }): void {
    if (anchor !== undefined) this.#anchor = anchor;
    if (this.#child.stdin?.writable) {
      this.#child.stdin.write(`${line}\n`);
    }
  }

  async waitUntil(
    description: string,
    predicate: () => boolean,
    limitMs: number,
    recordTimeout = true,
  ): Promise<void> {
    const deadline = Date.now() + limitMs;
    while (!predicate()) {
      if (this.exited) {
        this.stalls.push(`bridge exited while waiting for ${description}`);
        return;
      }
      if (Date.now() > deadline) {
        if (recordTimeout) {
          this.stalls.push(`timed out waiting for ${description}`);
        }
        return;
      }
      await sleep(10);
    }
  }

  async shutdown(timeoutMs: number): Promise<number | null> {
    this.#child.stdin?.end();
    return Promise.race([
      this.#exitPromise,
      sleep(timeoutMs).then(() => {
        this.stalls.push("bridge did not exit after stdin closed; killed");
        this.#child.kill("SIGKILL");
        return null;
      }),
    ]);
  }

  #onStdoutLine(rawLine: string): void {
    const line = this.#restoreCwd(rawLine);
    this.#lastActivityAt = Date.now();
    this.lines.push(line);
    this.lineTimes.push(this.#lastActivityAt - this.#startedAt);
    this.lineAfter.push(this.#anchor);

    const frame = decodeWireMessage(line);
    if (frame === null) return;

    if (isResponseFrame(frame)) {
      this.#answered.add(String(frame.id));
      return;
    }
    if (isRequestFrame(frame)) {
      this.#answerBridgeRequest(frame);
      return;
    }
    if (frame.method !== THREAD_DELTA_NOTIFICATION_METHOD) return;

    try {
      const batch = this.#assembler.assembleMessage(
        frame as { method?: string; params?: unknown },
      );
      recordAssembledBatch(
        batch,
        this.#grammar,
        this.events,
        this.grammarViolations,
      );
    } catch (caught) {
      const msg = caught instanceof Error ? caught.message : String(caught);
      this.stalls.push(`invalid thread/delta: ${msg}`);
    }
  }

  #answerBridgeRequest(frame: Record<string, unknown>): void {
    const method = String(frame.method ?? "?");
    const queued = this.#answers.get(method)?.shift();
    if (!queued) {
      this.stalls.push(
        `no recorded answer for bridge request ${method} (${String(frame.id)})`,
      );
      this.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: frame.id,
          error: { code: -32000, message: "parity replay: no recorded answer" },
        }),
      );
      return;
    }
    this.send(JSON.stringify({ ...queued, id: frame.id }));
  }
}

function nextRequestPosition(
  steps: readonly ReplayStep[],
  fromIndex: number,
): CursorPos | "end" {
  for (let i = fromIndex; i < steps.length; i += 1) {
    const step = steps[i]!;
    if (isRequestFrame(step.frame)) {
      return { run: step.entry.run, seq: step.entry.seq };
    }
  }
  return "end";
}

export async function replayRecording(
  options: ReplayRecordingOptions,
): Promise<ParityRun> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const orderTimeoutMs = options.orderTimeoutMs ?? 5_000;
  const settleMs = options.settleMs ?? 750;
  const drainMs = options.drainMs ?? 300;
  const profile = options.profile ?? DEFAULT_REPLAY_PROFILE;
  const recording = readBridgeRecording(options.recordingDir);

  const sandbox = createReplaySandbox(options.recordingDir, profile);
  profile.prepareState?.({
    recording,
    stateDir: sandbox.stateDir,
    workspaceDir: sandbox.workspaceDir,
  });

  const planFactory = options.createPlanAssembler ?? options.createAssembler;
  const exactPlan = options.planFromCurrentLane === true;
  const planSource = exactPlan ? withCurrentBridgeLane(recording) : recording;
  const steps = planRuntimeTimeline(
    planSource,
    planFactory(options.providerId),
  );
  const plannedTotal = exactPlan
    ? assembleRecordedEvents(planSource, planFactory, options.providerId).events
        .length
    : null;

  const child = spawn(options.bridge.command, options.bridge.args, {
    cwd: options.bridge.cwd,
    env: {
      ...process.env,
      ...options.bridge.env,
      ...profile.env({
        replayCommand: sandbox.replayCommand,
        wrapperPath: sandbox.wrapperPath,
        stateDir: sandbox.stateDir,
      }),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const driver = new LiveBridgeDriver({
    child,
    assembler: options.createAssembler(options.providerId),
    answers: collectRecordedBridgeReplies(recording, steps),
    recordedCwd: detectRecordedCwd(recording),
    workspaceDir: sandbox.workspaceDir,
    ...(options.onStderr ? { onStderr: options.onStderr } : {}),
  });

  try {
    sandbox.writeCursor(nextRequestPosition(steps, 0));
    driver.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: PARITY_INITIALIZE_ID,
        method: "initialize",
        params: {
          protocolVersion: PROVIDER_BRIDGE_PROTOCOL_VERSION,
          client: { name: "bb-parity", version: "0" },
        },
      }),
    );
    await driver.waitUntil(
      "initialize response",
      () => driver.hasAnswered(PARITY_INITIALIZE_ID),
      timeoutMs,
    );

    const dispatchedIds: string[] = [];
    for (let idx = 0; idx < steps.length; idx += 1) {
      const step = steps[idx]!;
      const anchor = {
        run: step.entry.run,
        seq: step.entry.seq,
        ts: step.entry.ts,
      };

      if (!isRequestFrame(step.frame)) {
        if (step.frame !== null && !isResponseFrame(step.frame)) {
          driver.send(step.entry.line, anchor);
        }
        continue;
      }

      const method = String(step.frame!.method);
      await driver.waitUntil(
        `earlier requests before ${method}`,
        () => dispatchedIds.every((id) => driver.hasAnswered(id)),
        timeoutMs,
      );
      await driver.waitUntil(
        `${step.turnsBefore.started} turn/started and ${step.turnsBefore.completed} turn/completed before ${method}`,
        () => {
          const live = countTurns(driver.events);
          return (
            live.started >= step.turnsBefore.started &&
            live.completed >= step.turnsBefore.completed
          );
        },
        timeoutMs,
      );
      await driver.waitUntil(
        `${step.eventsBefore} events before ${method}`,
        () =>
          driver.events.length >= step.eventsBefore ||
          (!exactPlan && driver.quietDurationMs >= orderTimeoutMs),
        timeoutMs,
        exactPlan,
      );
      await driver.waitUntil(
        `the stream to drain before ${method}`,
        () => driver.quietDurationMs >= drainMs,
        timeoutMs,
        false,
      );
      if (driver.exited) break;

      const releasedThread = extractReleaseStopThreadId(step.frame!);
      if (releasedThread !== null) driver.clearGrammarThread(releasedThread);

      const patched = patchRecordedRuntimeEnv(
        step.entry.line,
        sandbox.workspaceDir,
      );
      const outbound = profile.rewriteRuntimeLine
        ? profile.rewriteRuntimeLine(patched, {
            replayCommand: sandbox.replayCommand,
          })
        : patched;
      driver.send(outbound, anchor);
      dispatchedIds.push(String(step.frame!.id));
      sandbox.writeCursor(nextRequestPosition(steps, idx + 1));
    }

    sandbox.writeCursor("end");
    await driver.waitUntil(
      "the last responses",
      () => dispatchedIds.every((id) => driver.hasAnswered(id)),
      timeoutMs,
    );
    if (plannedTotal !== null) {
      await driver.waitUntil(
        `all ${plannedTotal} planned events before closing the bridge`,
        () => driver.events.length >= plannedTotal,
        timeoutMs,
      );
    }
    await driver.waitUntil(
      "the stream to settle",
      () => driver.quietDurationMs >= settleMs,
      timeoutMs,
    );

    const exitCode = await driver.shutdown(timeoutMs);
    return {
      providerId: options.providerId,
      recordingDir: options.recordingDir,
      lines: driver.lines,
      lineTimes: driver.lineTimes,
      lineAfter: driver.lineAfter,
      events: driver.events,
      grammarViolations: driver.grammarViolations,
      stalls: driver.stalls,
      stderr: driver.stderr,
      exitCode,
    };
  } finally {
    sandbox.cleanup();
  }
}

export async function replayRecordedCells(
  options: ReplayRecordedCellsOptions,
): Promise<RecordedCellReplay[]> {
  const candidates = listRecordedCells(options.recordingsRoot).filter(
    (cell) => {
      if (!options.servesProvider(cell.provider)) return false;
      if (options.cells !== undefined && !options.cells.includes(cell.cell)) {
        return false;
      }
      return readBridgeRecording(cell.dir).manifest?.scope !== "process";
    },
  );

  return Promise.all(
    candidates.map(async (cell): Promise<RecordedCellReplay> => {
      const recorded = assembleRecordedEvents(
        withCurrentBridgeLane(readBridgeRecording(cell.dir)),
        options.createAssembler,
        cell.provider,
      );
      const spec = options.bridge(cell);
      const replayOpts: ReplayRecordingOptions = {
        recordingDir: cell.dir,
        providerId: cell.provider,
        bridge: spec.launch,
        createAssembler: options.createAssembler,
        planFromCurrentLane: true,
        ...(spec.profile ? { profile: spec.profile } : {}),
        ...(options.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
        ...(options.onStderr ? { onStderr: options.onStderr } : {}),
      };
      const outcome = await replayRecording(replayOpts);
      return {
        provider: cell.provider,
        cell: cell.cell,
        events: outcome.events,
        recordedEvents: recorded.events,
        stalls: outcome.stalls,
      };
    }),
  );
}
