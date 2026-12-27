import { ApiError } from "../errors.js";

const FORBIDDEN_RAW_CHARS = /[\0\\]/u;
const FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set(["", ".", ".."]);

function isSafePosixRelativePath(candidate: string): boolean {
  if (
    candidate.length === 0 ||
    candidate.startsWith("/") ||
    FORBIDDEN_RAW_CHARS.test(candidate)
  ) {
    return false;
  }
  return candidate
    .split("/")
    .every((segment) => !FORBIDDEN_SEGMENTS.has(segment));
}

export function parseSafeRelativeRoutePath(input: string): {
  relativePath: string;
} {
  if (!isSafePosixRelativePath(input)) {
    throw new ApiError(400, "invalid_path", "Invalid file path");
  }
  return { relativePath: input };
}
