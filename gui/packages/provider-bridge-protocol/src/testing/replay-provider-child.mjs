#!/usr/bin/env node
/**
 * Standalone fake provider child that replays recorded provider lanes.
 *
 *   node replay-provider-child.mjs --recording <dir> --dialect <json-rpc|claude-cli|pi-rpc> --state <dir>
 *
 * Stays self-contained (Node built-ins only) because `@cloudroom/plugin-sdk`
 * copies this file verbatim into `dist/`.
 *
 * Design overview:
 * - Recorded `bridge→provider` entries act as expectations; `provider→bridge`
 *   entries play back onto stdout (or the dialect side channel) as expectations
 *   are satisfied.
 * - Bridge-minted request IDs are remapped onto the live bridge's IDs;
 *   provider-minted IDs replay verbatim so bridge replies match by ID.
 * - Multi-child recordings split into segments at each bridge-originated
 *   initialize request; each spawned child atomically claims the next segment
 *   in `--state`. If a child's first session-opening request disagrees with its
 *   segment (e.g. a maintenance child), it releases the segment and answers
 *   generically.
 * - The harness paces playback via `<state>/cursor` (`"<run> <seq>"` or `"end"`).
 *   Divergence never hangs: unmatched live traffic triggers lookahead after
 *   LOOKAHEAD_MS and generic fallback after STALL_MS.
 */
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
} from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const STALL_MS = 5_000;
// Wait long enough for a bridge to reorder two adjacent requests, yet short
// enough that skipping a request a newer bridge no longer sends stays fast.
const LOOKAHEAD_MS = 750;
const CURSOR_POLL_MS = 5;
// Space out emitted lines so bridge response handlers get an event-loop turn
// between a response and the following notification.
const LINE_GAP_MS = 2;
// Responses trigger async continuations (e.g. emitting a steer ack after
// `await request("turn/steer")`); a wider gap prevents the next notification
// from landing in the same read chunk and overtaking the continuation.
const RESPONSE_GAP_MS = 50;

const SESSION_OP_RE =
  /^(thread|session)\/(start|resume|fork|new|load|archive|unarchive|name\/set)$/;

// ---------------------------------------------------------------------------
// Framing & JSON helpers
// ---------------------------------------------------------------------------

/** Linear-cost `\n`-only reader (strips CR; never splits on U+2028/U+2029). */
function pipeNewlineFrames(stream, handleFrame) {
  const decoder = new StringDecoder("utf8");
  const buffered = [];
  stream.on("data", (raw) => {
    const chunk = typeof raw === "string" ? raw : decoder.write(raw);
    let offset = 0;
    for (;;) {
      const breakAt = chunk.indexOf("\n", offset);
      if (breakAt === -1) {
        if (offset < chunk.length) {
          buffered.push(offset === 0 ? chunk : chunk.slice(offset));
        }
        return;
      }
      const tail = chunk.slice(offset, breakAt);
      const assembled =
        buffered.length === 0
          ? tail
          : (tail.length > 0 && buffered.push(tail), buffered.join(""));
      buffered.length = 0;
      offset = breakAt + 1;
      handleFrame(
        assembled.endsWith("\r") ? assembled.slice(0, -1) : assembled,
      );
    }
  });
}

function decodeJsonObject(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Dialect adapters
// ---------------------------------------------------------------------------

function makeJsonRpcDialect() {
  return {
    channel: null,
    inspect(msg) {
      const id =
        typeof msg.id === "string" || typeof msg.id === "number"
          ? msg.id
          : undefined;
      if (id !== undefined && typeof msg.method === "string") {
        return { kind: "request", id, key: msg.method };
      }
      if (id !== undefined) {
        return { kind: "response", id, key: "response" };
      }
      return {
        kind: "notification",
        key: typeof msg.method === "string" ? msg.method : "?",
      };
    },
    startsSegment(info) {
      return info.kind === "request" && info.key === "initialize";
    },
    withResponseId(msg, liveId) {
      return { ...msg, id: liveId };
    },
    genericReply(id) {
      return { jsonrpc: "2.0", id, result: {} };
    },
  };
}

function makeClaudeCliDialect() {
  return {
    channel: null,
    inspect(msg) {
      switch (msg.type) {
        case "control_request":
          return {
            kind: "request",
            id: msg.request_id,
            key: `control_request:${msg.request?.subtype ?? "?"}`,
          };
        case "control_response":
          return {
            kind: "response",
            id: msg.response?.request_id,
            key: "control_response",
          };
        default: {
          const base = msg.type ?? "?";
          return {
            kind: "notification",
            key: msg.subtype ? `${base}:${msg.subtype}` : base,
          };
        }
      }
    },
    startsSegment(info) {
      return (
        info.kind === "request" && info.key === "control_request:initialize"
      );
    },
    withResponseId(msg, liveId) {
      return { ...msg, response: { ...msg.response, request_id: liveId } };
    },
    genericReply(id) {
      return {
        type: "control_response",
        response: { subtype: "success", request_id: id, response: {} },
      };
    },
  };
}

function makePiRpcDialect() {
  // Pi's extension side channel (fd 3 child→bridge, fd 4 bridge→child) is
  // recorded on the same lanes wrapped under `{ bbChannel: <payload> }`.
  return {
    channel: { wrapperKey: "bbChannel", outFd: 3, inFd: 4 },
    inspect(msg) {
      const inner = msg.bbChannel;
      if (inner && typeof inner === "object") {
        // Extension mints tool-call IDs; bridge mints `cr-N` request IDs.
        if (inner.kind === "tool-call" || inner.kind === "request") {
          return {
            kind: "request",
            id: inner.id,
            key: `channel:${inner.kind}${inner.method ? `:${inner.method}` : ""}`,
            channel: true,
          };
        }
        if (inner.kind === "tool-result" || inner.kind === "reply") {
          return {
            kind: "response",
            id: inner.id,
            key: "channel:response",
            channel: true,
          };
        }
        return {
          kind: "notification",
          key: `channel:${inner.kind ?? "?"}`,
          channel: true,
        };
      }
      if (msg.type === "response") {
        return { kind: "response", id: msg.id, key: "response" };
      }
      if (typeof msg.type === "string" && typeof msg.id === "string") {
        return { kind: "request", id: msg.id, key: msg.type };
      }
      return { kind: "notification", key: `event:${msg.type ?? "?"}` };
    },
    startsSegment(info) {
      // Every spawned Pi child begins with `get_state` id `bb-1`; later
      // `get_state` probes carry higher IDs and stay within the same segment.
      return (
        info.kind === "request" &&
        info.key === "get_state" &&
        info.id === "bb-1"
      );
    },
    withResponseId(msg, liveId) {
      if (msg.bbChannel && typeof msg.bbChannel === "object") {
        return { ...msg, bbChannel: { ...msg.bbChannel, id: liveId } };
      }
      return { ...msg, id: liveId };
    },
    genericReply(id, info) {
      if (info?.channel) {
        return { bbChannel: { kind: "reply", id, result: {} } };
      }
      return { id, type: "response", command: "?", success: true, data: {} };
    },
  };
}

const DIALECTS = new Map([
  ["json-rpc", makeJsonRpcDialect()],
  ["claude-cli", makeClaudeCliDialect()],
  ["pi-rpc", makePiRpcDialect()],
]);

// ---------------------------------------------------------------------------
// State directory coordination (segment claiming + harness pacing cursor)
// ---------------------------------------------------------------------------

class StateCoordinator {
  constructor(stateDir) {
    this.dir = stateDir;
  }

  claimSegment() {
    mkdirSync(this.dir, { recursive: true });
    for (let index = 0; index < 10_000; index += 1) {
      try {
        mkdirSync(join(this.dir, `segment-${index}`));
        return index;
      } catch (err) {
        if (err?.code === "EEXIST") continue;
        throw err;
      }
    }
    throw new Error("too many replay children");
  }

  releaseSegment(index) {
    try {
      rmdirSync(join(this.dir, `segment-${index}`));
    } catch {
      // Already released or cleaned up.
    }
  }

  allowsEntry(entry) {
    let raw;
    try {
      raw = readFileSync(join(this.dir, "cursor"), "utf8").trim();
    } catch {
      return true;
    }
    if (!raw || raw === "end") return true;
    const [runStr, seqStr] = raw.split(" ");
    const limitRun = Number(runStr);
    const limitSeq = Number(seqStr);
    return (
      entry.run < limitRun || (entry.run === limitRun && entry.seq < limitSeq)
    );
  }
}

// ---------------------------------------------------------------------------
// Recording loader & Claude hook-callback alignment
// ---------------------------------------------------------------------------

function readCombinedProviderScript(recordingDir, dialect) {
  const combined = [];
  for (const lane of ["provider→bridge", "bridge→provider"]) {
    const file = join(recordingDir, `${lane}.ndjson`);
    if (!existsSync(file)) continue;
    for (const rawLine of readFileSync(file, "utf8").split("\n")) {
      if (!rawLine) continue;
      const item = JSON.parse(rawLine);
      combined.push({
        ...item,
        run: typeof item.run === "number" ? item.run : 0,
      });
    }
  }
  combined.sort((a, b) => a.run - b.run || a.seq - b.seq);

  const segments = [];
  let bucket = null;
  for (const entry of combined) {
    const message = decodeJsonObject(entry.line);
    const info = message
      ? dialect.inspect(message)
      : { kind: "raw", key: "raw" };
    const isSplitPoint =
      entry.dir === "bridge→provider" &&
      message !== null &&
      dialect.startsSegment(info);
    if (!bucket || isSplitPoint) {
      bucket = [];
      segments.push(bucket);
    }
    bucket.push({ ...entry, message, info });
  }
  return segments;
}

function alignClaudeHookCallbacks(recordedInit, liveInit) {
  const mapping = new Map();
  const recHooks = recordedInit?.request?.hooks ?? {};
  const liveHooks = liveInit?.request?.hooks ?? {};
  for (const [eventName, recMatchers] of Object.entries(recHooks)) {
    const liveMatchers = liveHooks[eventName] ?? [];
    for (let i = 0; i < recMatchers.length; i += 1) {
      const recIds = recMatchers[i]?.hookCallbackIds ?? [];
      const liveIds = liveMatchers[i]?.hookCallbackIds ?? [];
      for (let j = 0; j < recIds.length; j += 1) {
        if (liveIds[j] !== undefined) mapping.set(recIds[j], liveIds[j]);
      }
    }
  }
  return mapping;
}

function isMatchingFrame(expectedInfo, liveInfo) {
  if (expectedInfo.kind !== liveInfo.kind) return false;
  return expectedInfo.kind === "response"
    ? String(expectedInfo.id) === String(liveInfo.id)
    : expectedInfo.key === liveInfo.key;
}

// ---------------------------------------------------------------------------
// Replay engine
// ---------------------------------------------------------------------------

class ReplayPlayer {
  constructor({ dialectName, dialect, coordinator, segmentIndex, steps }) {
    this.dialectName = dialectName;
    this.dialect = dialect;
    this.coordinator = coordinator;
    this.segmentIndex = segmentIndex;
    this.steps = steps;
    this.cursor = 0;
    this.expectedSessionOp = this.#findFirstSessionOp(steps);
    this.checkedSessionOp = false;

    this.inbox = [];
    this.idTranslation = new Map();
    this.omittedRequestIds = new Set();
    this.claudeHookIds = new Map();

    this.timers = {
      emit: null,
      cursor: null,
      stall: null,
      lookahead: null,
    };

    this.channelOut = dialect.channel
      ? createWriteStream(null, { fd: dialect.channel.outFd })
      : null;

    if (this.steps.length === 0) {
      this.#log("empty segment; answering all live traffic generically");
    }
  }

  start() {
    this.#pump();
  }

  receive(message) {
    const live = { message, info: this.dialect.inspect(message) };

    if (
      !this.checkedSessionOp &&
      live.info.kind === "request" &&
      SESSION_OP_RE.test(live.info.key)
    ) {
      this.checkedSessionOp = true;
      if (
        this.expectedSessionOp !== null &&
        live.info.key !== this.expectedSessionOp
      ) {
        this.#releaseMismatchSegment(live.info.key);
      }
    }

    if (this.cursor >= this.steps.length) {
      this.#sendGeneric(live, "past end of segment");
      return;
    }

    this.inbox.push(live);
    this.#pump();
    this.#resetWatchdogs();
  }

  #findFirstSessionOp(steps) {
    const hit = steps.find(
      (s) =>
        s.dir === "bridge→provider" &&
        s.info.kind === "request" &&
        SESSION_OP_RE.test(s.info.key),
    );
    return hit ? hit.info.key : null;
  }

  #log(text) {
    process.stderr.write(`[replay-child #${this.segmentIndex}] ${text}\n`);
  }

  #sendObject(payload) {
    const spec = this.dialect.channel;
    if (
      spec &&
      payload[spec.wrapperKey] &&
      typeof payload[spec.wrapperKey] === "object"
    ) {
      this.channelOut.write(`${JSON.stringify(payload[spec.wrapperKey])}\n`);
      return;
    }
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  #emitRecordedStep(step) {
    if (step.message === null) {
      process.stdout.write(`${step.line}\n`);
      return;
    }

    const { message, info } = step;
    if (info.kind === "response") {
      const mapped = this.idTranslation.get(String(info.id));
      const targetId = mapped !== undefined ? mapped : info.id;
      this.#sendObject(this.dialect.withResponseId(message, targetId));
      return;
    }

    if (
      info.kind === "request" &&
      info.key === "control_request:hook_callback" &&
      message.request &&
      this.claudeHookIds.has(message.request.callback_id)
    ) {
      this.#sendObject({
        ...message,
        request: {
          ...message.request,
          callback_id: this.claudeHookIds.get(message.request.callback_id),
        },
      });
      return;
    }

    this.#sendObject(message);
  }

  #sendGeneric(live, context) {
    if (live.info.kind === "request") {
      this.#log(
        `${context}: answering ${live.info.key} (${String(live.info.id)}) generically`,
      );
      this.#sendObject(this.dialect.genericReply(live.info.id, live.info));
    } else {
      this.#log(
        `${context}: dropping unmatched ${live.info.kind} ${live.info.key}`,
      );
    }
  }

  #scheduleNextPump(delayMs) {
    if (this.timers.emit !== null) return;
    this.timers.emit = setTimeout(() => {
      this.timers.emit = null;
      this.#pump();
    }, delayMs);
  }

  #waitForCursor() {
    if (this.timers.cursor !== null) return;
    this.timers.cursor = setTimeout(() => {
      this.timers.cursor = null;
      this.#pump();
    }, CURSOR_POLL_MS);
  }

  #pump() {
    if (this.timers.emit !== null) return;

    while (this.cursor < this.steps.length) {
      const step = this.steps[this.cursor];

      if (step.dir === "provider→bridge") {
        // Only spontaneous lines wait on the harness pacing cursor; responses
        // answer requests the live bridge already sent, and holding them would
        // deadlock a later-segment child such as Codex's maintenance child.
        if (
          step.info.kind !== "response" &&
          !this.coordinator.allowsEntry(step)
        ) {
          this.#waitForCursor();
          return;
        }

        if (step.message !== null && step.info.kind === "response") {
          const recKey = String(step.info.id);
          if (this.omittedRequestIds.has(recKey)) {
            this.cursor += 1;
            continue;
          }
          if (!this.idTranslation.has(recKey)) return;
        }

        this.#emitRecordedStep(step);
        this.cursor += 1;
        this.#scheduleNextPump(
          step.info.kind === "response" ? RESPONSE_GAP_MS : LINE_GAP_MS,
        );
        return;
      }

      const matchIdx = this.inbox.findIndex((live) =>
        isMatchingFrame(step.info, live.info),
      );
      if (matchIdx === -1) return;

      const [matched] = this.inbox.splice(matchIdx, 1);
      if (step.info.kind === "request") {
        this.idTranslation.set(String(step.info.id), matched.info.id);
        if (
          this.dialectName === "claude-cli" &&
          this.dialect.startsSegment(step.info)
        ) {
          this.claudeHookIds = alignClaudeHookCallbacks(
            step.message,
            matched.message,
          );
        }
      }
      this.cursor += 1;
    }
  }

  #attemptLookahead = () => {
    this.timers.lookahead = null;
    for (const live of this.inbox) {
      const targetIdx = this.steps.findIndex(
        (candidate, idx) =>
          idx > this.cursor &&
          candidate.dir === "bridge→provider" &&
          isMatchingFrame(candidate.info, live.info),
      );
      if (targetIdx === -1) continue;

      const skipped = [];
      for (let i = this.cursor; i < targetIdx; i += 1) {
        const between = this.steps[i];
        if (between.dir === "bridge→provider") {
          if (between.info.kind === "request") {
            this.omittedRequestIds.add(String(between.info.id));
          }
          skipped.push(between.info.key);
        } else if (
          between.message === null ||
          between.info.kind !== "response" ||
          this.idTranslation.has(String(between.info.id))
        ) {
          this.#emitRecordedStep(between);
        }
      }

      this.#log(
        `bridge skipped recorded ${skipped.join(", ")}; resuming at ${live.info.key}`,
      );
      this.cursor = targetIdx;
      this.#pump();
      this.#resetWatchdogs();
      return;
    }
  };

  #onStall = () => {
    this.timers.stall = null;
    if (this.inbox.length === 0) return;
    const expected = this.steps[this.cursor];
    const hint = expected
      ? ` (expecting ${expected.dir} ${expected.info.key})`
      : "";
    this.#log(
      `stalled for ${STALL_MS}ms at step ${this.cursor}/${this.steps.length}${hint}`,
    );
    for (const pending of this.inbox.splice(0)) {
      this.#sendGeneric(pending, "stall");
    }
    this.#pump();
  };

  #resetWatchdogs() {
    if (this.timers.stall !== null) clearTimeout(this.timers.stall);
    if (this.timers.lookahead !== null) clearTimeout(this.timers.lookahead);
    if (this.inbox.length === 0) {
      this.timers.stall = null;
      this.timers.lookahead = null;
      return;
    }
    this.timers.stall = setTimeout(this.#onStall, STALL_MS);
    this.timers.lookahead = setTimeout(this.#attemptLookahead, LOOKAHEAD_MS);
  }

  #releaseMismatchSegment(actualKey) {
    this.#log(
      `first session request ${actualKey} does not match the segment's ${this.expectedSessionOp}; releasing segment ${this.segmentIndex}`,
    );
    this.coordinator.releaseSegment(this.segmentIndex);
    this.steps = [];
    this.cursor = 0;
    for (const pending of this.inbox.splice(0)) {
      this.#sendGeneric(pending, "released segment");
    }
  }
}

// ---------------------------------------------------------------------------
// Entrypoint
// ---------------------------------------------------------------------------

function parseCliFlags(argv) {
  // Ignore unrelated CLI flags (e.g. Claude SDK's `--output-format stream-json`).
  const found = new Map();
  const known = new Set(["--recording", "--dialect", "--state"]);
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (known.has(flag)) {
      found.set(flag.slice(2), argv[i + 1]);
      i += 1;
    }
  }
  const recording = found.get("recording");
  const dialect = found.get("dialect");
  const state = found.get("state");
  if (!recording || !dialect || !state) {
    throw new Error(
      "usage: --recording <dir> --dialect <json-rpc|claude-cli|pi-rpc> --state <dir>",
    );
  }
  return { recording, dialect, state };
}

function main() {
  // Bridge install probes may invoke `<cli> --version`; answer directly so no
  // replay segment is consumed.
  if (process.argv.includes("--version")) {
    process.stdout.write("0.0.0-replay\n");
    return;
  }

  const options = parseCliFlags(process.argv.slice(2));
  const dialect = DIALECTS.get(options.dialect);
  if (!dialect) {
    throw new Error(`unknown dialect ${options.dialect}`);
  }

  const segments = readCombinedProviderScript(options.recording, dialect);
  const coordinator = new StateCoordinator(options.state);
  const segmentIndex = coordinator.claimSegment();
  const player = new ReplayPlayer({
    dialectName: options.dialect,
    dialect,
    coordinator,
    segmentIndex,
    steps: segments[segmentIndex] ?? [],
  });

  // Newline-only framing matches the bridges' readers so U+2028/U+2029 inside
  // JSON strings never split a line.
  pipeNewlineFrames(process.stdin, (line) => {
    const parsed = decodeJsonObject(line);
    if (parsed !== null) player.receive(parsed);
  });
  process.stdin.on("end", () => process.exit(0));

  if (dialect.channel) {
    // Wrap extension side-channel writes like the recorder did; Socket reads
    // the pipe non-blockingly, matching the real Pi extension.
    const { inFd, wrapperKey } = dialect.channel;
    const pipe = new Socket({ fd: inFd, readable: true, writable: false });
    pipe.on("error", () => {});
    pipe.unref();
    pipeNewlineFrames(pipe, (line) => {
      const parsed = decodeJsonObject(line);
      if (parsed !== null) player.receive({ [wrapperKey]: parsed });
    });
  }

  process.on("SIGTERM", () => process.exit(0));
  player.start();
}

main();
