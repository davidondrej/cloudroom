import type {
  ExperimentalFileLocation,
  ExperimentalFileOpenOptions,
  ExperimentalLiveFileTarget,
} from "../app-contract.js";

const MAX_PATH_CHARS = 32_768;
const WIN_DRIVE_PREFIX = /^[A-Za-z]:[\\/]/u;
const WIN_UNC_PREFIX = /^\\\\/u;

function asPlainRecord(input: unknown): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return null;
  }
  return input as Record<string, unknown>;
}

function keysMatchExactly(
  record: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const ownKeys = Object.keys(record);
  if (ownKeys.length !== expected.length) {
    return false;
  }
  for (const key of expected) {
    if (!Object.hasOwn(record, key)) {
      return false;
    }
  }
  return true;
}

function isTrimmedToken(input: unknown): input is string {
  return (
    typeof input === "string" &&
    input.length > 0 &&
    input.length <= MAX_PATH_CHARS &&
    input.trim() === input
  );
}

function containsControlOrLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit < 0x20) {
      return true;
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(i + 1);
      if (!(low >= 0xdc00 && low <= 0xdfff)) {
        return true;
      }
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function areSegmentsClean(
  segments: readonly string[],
  minimumCount = 1,
): boolean {
  if (segments.length < minimumCount) {
    return false;
  }
  for (const part of segments) {
    if (part.length === 0 || part === "." || part === "..") {
      return false;
    }
  }
  return true;
}

function isPositiveInteger(input: unknown): input is number {
  return typeof input === "number" && Number.isSafeInteger(input) && input > 0;
}

function checkRelativePath(input: unknown): input is string {
  if (!isTrimmedToken(input)) {
    return false;
  }
  if (input.includes("\\") || containsControlOrLoneSurrogate(input)) {
    return false;
  }
  return areSegmentsClean(input.split("/"));
}

function checkAbsoluteHostPath(input: unknown): input is string {
  if (!isTrimmedToken(input) || containsControlOrLoneSurrogate(input)) {
    return false;
  }
  if (input.startsWith("/") && !input.startsWith("//")) {
    return areSegmentsClean(input.slice(1).split("/"));
  }
  if (WIN_DRIVE_PREFIX.test(input)) {
    return areSegmentsClean(input.slice(3).split(/[\\/]/u));
  }
  if (WIN_UNC_PREFIX.test(input)) {
    return areSegmentsClean(input.slice(2).split(/[\\/]/u), 3);
  }
  return false;
}

export function normalizeExperimentalLiveFileTarget(
  value: unknown,
): ExperimentalLiveFileTarget | null {
  const record = asPlainRecord(value);
  if (record === null || typeof record.kind !== "string") {
    return null;
  }

  if (record.kind === "workspace") {
    if (
      !keysMatchExactly(record, ["kind", "environmentId", "path"]) ||
      !isTrimmedToken(record.environmentId) ||
      !checkRelativePath(record.path)
    ) {
      return null;
    }
    return {
      kind: "workspace",
      environmentId: record.environmentId,
      path: record.path,
    };
  }

  if (record.kind === "host") {
    if (
      !keysMatchExactly(record, ["kind", "hostId", "path"]) ||
      !isTrimmedToken(record.hostId) ||
      !checkAbsoluteHostPath(record.path)
    ) {
      return null;
    }
    return {
      kind: "host",
      hostId: record.hostId,
      path: record.path,
    };
  }

  if (record.kind === "thread-storage") {
    if (
      !keysMatchExactly(record, ["kind", "threadId", "path"]) ||
      !isTrimmedToken(record.threadId) ||
      !checkRelativePath(record.path)
    ) {
      return null;
    }
    return {
      kind: "thread-storage",
      threadId: record.threadId,
      path: record.path,
    };
  }

  return null;
}

export function normalizeExperimentalFileLocation(
  value: unknown,
): ExperimentalFileLocation | null | undefined {
  if (value === null) {
    return null;
  }
  const record = asPlainRecord(value);
  if (record === null || typeof record.kind !== "string") {
    return undefined;
  }

  if (record.kind === "line") {
    if (
      !keysMatchExactly(record, ["kind", "line", "column"]) ||
      !isPositiveInteger(record.line) ||
      (record.column !== null && !isPositiveInteger(record.column))
    ) {
      return undefined;
    }
    return {
      kind: "line",
      line: record.line,
      column: record.column,
    };
  }

  if (record.kind === "range") {
    if (
      !keysMatchExactly(record, ["kind", "startLine", "endLine"]) ||
      !isPositiveInteger(record.startLine) ||
      !isPositiveInteger(record.endLine) ||
      record.endLine < record.startLine
    ) {
      return undefined;
    }
    return {
      kind: "range",
      startLine: record.startLine,
      endLine: record.endLine,
    };
  }

  return undefined;
}

export function normalizeExperimentalFileOpenOptions(
  value: unknown,
): ExperimentalFileOpenOptions | null {
  const record = asPlainRecord(value);
  if (record === null || !keysMatchExactly(record, ["target", "location"])) {
    return null;
  }
  const target = normalizeExperimentalLiveFileTarget(record.target);
  if (target === null) {
    return null;
  }
  const location = normalizeExperimentalFileLocation(record.location);
  if (location === undefined) {
    return null;
  }
  return { target, location };
}
