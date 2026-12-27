import {
  extractResultText,
  type DeltaItemShape,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";

const SHELL_TOOL_NAMES = new Set(["exec_command", "Bash", "bash"]);
const OUTPUT_MARKER = "Output:";
const METADATA_PREFIXES = [
  "Chunk ID:",
  "Wall time:",
  "Process exited with code ",
  "Original token count:",
] as const;

type CapturedOutput =
  | { readonly kind: "recovered"; readonly output: string }
  | { readonly kind: "empty" };

type ParsedOutput = CapturedOutput | { readonly kind: "unparseable" };

type CommandCloseDelta = Extract<ThreadDelta, { kind: "item.close" }> & {
  item: Extract<DeltaItemShape, { type: "command" }>;
};

interface ThreadOutputBucket {
  readonly shellCallIds: Set<string>;
  readonly capturedByCallId: Map<string, CapturedOutput>;
  readonly pendingCloseByCallId: Map<string, CommandCloseDelta>;
}

function isMetadataHeaderLine(line: string): boolean {
  return METADATA_PREFIXES.some((prefix) => line.startsWith(prefix));
}

function toCaptured(text: string): CapturedOutput {
  return text.length === 0
    ? { kind: "empty" }
    : { kind: "recovered", output: text };
}

function splitNextLine(
  source: string,
  offset: number,
): { line: string; next: number } {
  const nl = source.indexOf("\n", offset);
  if (nl === -1) return { line: source.slice(offset), next: source.length };
  return { line: source.slice(offset, nl), next: nl + 1 };
}

function hasLaterOutputMarker(source: string, offset: number): boolean {
  let pos = offset;
  while (pos <= source.length) {
    const { line, next } = splitNextLine(source, pos);
    if (line === OUTPUT_MARKER) return true;
    if (next >= source.length) return false;
    pos = next;
  }
  return false;
}

function parseShellToolOutput(rawOutput: unknown): ParsedOutput {
  const normalized = extractResultText(rawOutput)
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n");
  if (normalized.length === 0) return { kind: "empty" };

  const first = splitNextLine(normalized, 0);
  if (first.line === OUTPUT_MARKER) {
    return toCaptured(normalized.slice(first.next));
  }
  if (!isMetadataHeaderLine(first.line)) {
    return toCaptured(normalized);
  }

  let cursor = first.next;
  let headerLines = 1;
  while (cursor <= normalized.length) {
    const { line, next } = splitNextLine(normalized, cursor);
    if (line === OUTPUT_MARKER) {
      return toCaptured(normalized.slice(next));
    }
    if (!isMetadataHeaderLine(line)) {
      return hasLaterOutputMarker(normalized, cursor)
        ? { kind: "unparseable" }
        : toCaptured(normalized);
    }
    headerLines += 1;
    if (next >= normalized.length) {
      return headerLines === 1
        ? toCaptured(normalized)
        : { kind: "unparseable" };
    }
    cursor = next;
  }

  return { kind: "unparseable" };
}

function patchCommandCloseDelta(
  delta: CommandCloseDelta,
  captured: CapturedOutput | undefined,
): ThreadDelta {
  if (!captured) return delta;
  if (captured.kind === "recovered") {
    if (delta.item.aggregatedOutput === captured.output) return delta;
    return {
      ...delta,
      item: { ...delta.item, aggregatedOutput: captured.output },
    };
  }
  if (delta.item.aggregatedOutput === undefined) return delta;
  const { aggregatedOutput: _drop, ...rest } = delta.item;
  return { ...delta, item: rest };
}

function isCommandClose(delta: ThreadDelta): delta is CommandCloseDelta {
  return delta.kind === "item.close" && delta.item.type === "command";
}

export class CodexCommandOutputTracker {
  private readonly buckets = new Map<string, ThreadOutputBucket>();
  private readonly onDeferredCommandClose?: (
    providerTurnId: string,
    providerItemId: string,
  ) => void;

  constructor(
    onDeferredCommandClose?: (
      providerTurnId: string,
      providerItemId: string,
    ) => void,
  ) {
    this.onDeferredCommandClose = onDeferredCommandClose;
  }

  clearThread(providerThreadId: string): void {
    this.buckets.delete(providerThreadId);
  }

  recordShellFunctionCall(
    providerThreadId: string,
    toolName: string,
    callId: string,
  ): void {
    if (!SHELL_TOOL_NAMES.has(toolName)) return;
    this.ensureBucket(providerThreadId).shellCallIds.add(callId);
  }

  consumeShellFunctionOutput(
    providerThreadId: string,
    callId: string,
    rawOutput: unknown,
  ): ThreadDelta[] {
    const bucket = this.buckets.get(providerThreadId);
    if (!bucket) return [];
    if (!bucket.shellCallIds.has(callId)) {
      this.pruneIfEmpty(providerThreadId);
      return [];
    }

    const parsed = parseShellToolOutput(rawOutput);
    if (parsed.kind === "unparseable") {
      bucket.shellCallIds.delete(callId);
    } else {
      bucket.capturedByCallId.set(callId, parsed);
    }

    const pendingClose = bucket.pendingCloseByCallId.get(callId);
    if (pendingClose) {
      bucket.pendingCloseByCallId.delete(callId);
      const captured = this.takeCaptured(providerThreadId, callId);
      return [patchCommandCloseDelta(pendingClose, captured)];
    }

    this.pruneIfEmpty(providerThreadId);
    return [];
  }

  applyAndReconcile(
    deltas: readonly ThreadDelta[],
    providerThreadId: string | undefined,
  ): ThreadDelta[] {
    const afterRecovery = this.applyCapturedOutputs(deltas, providerThreadId);
    if (providerThreadId === undefined) return afterRecovery;

    const reconciled: ThreadDelta[] = [];
    for (const delta of afterRecovery) {
      if (delta.kind === "turn.boundary") {
        const bucket = this.buckets.get(providerThreadId);
        if (bucket) {
          reconciled.push(...bucket.pendingCloseByCallId.values());
          this.buckets.delete(providerThreadId);
        }
      }
      reconciled.push(delta);
    }
    return reconciled;
  }

  private applyCapturedOutputs(
    deltas: readonly ThreadDelta[],
    providerThreadId: string | undefined,
  ): ThreadDelta[] {
    const out: ThreadDelta[] = [];
    for (const delta of deltas) {
      if (
        !isCommandClose(delta) ||
        delta.key.providerItemId === undefined ||
        providerThreadId === undefined
      ) {
        out.push(delta);
        continue;
      }

      const callId = delta.key.providerItemId;
      const bucket = this.buckets.get(providerThreadId);
      if (bucket?.capturedByCallId.has(callId)) {
        const captured = this.takeCaptured(providerThreadId, callId);
        out.push(patchCommandCloseDelta(delta, captured));
        continue;
      }

      if (bucket?.shellCallIds.has(callId)) {
        bucket.pendingCloseByCallId.set(callId, delta);
        // Command finished even while waiting for raw output reconciliation (#3718).
        if (delta.providerTurnId && delta.status !== "pending") {
          this.onDeferredCommandClose?.(delta.providerTurnId, callId);
        }
        continue;
      }

      out.push(delta);
    }
    return out;
  }

  private ensureBucket(providerThreadId: string): ThreadOutputBucket {
    let bucket = this.buckets.get(providerThreadId);
    if (!bucket) {
      bucket = {
        shellCallIds: new Set(),
        capturedByCallId: new Map(),
        pendingCloseByCallId: new Map(),
      };
      this.buckets.set(providerThreadId, bucket);
    }
    return bucket;
  }

  private takeCaptured(
    providerThreadId: string,
    callId: string,
  ): CapturedOutput | undefined {
    const bucket = this.buckets.get(providerThreadId);
    if (!bucket) return undefined;
    const captured = bucket.capturedByCallId.get(callId);
    bucket.shellCallIds.delete(callId);
    bucket.capturedByCallId.delete(callId);
    this.pruneIfEmpty(providerThreadId);
    return captured;
  }

  private pruneIfEmpty(providerThreadId: string): void {
    const bucket = this.buckets.get(providerThreadId);
    if (
      bucket &&
      bucket.shellCallIds.size === 0 &&
      bucket.capturedByCallId.size === 0 &&
      bucket.pendingCloseByCallId.size === 0
    ) {
      this.buckets.delete(providerThreadId);
    }
  }
}
