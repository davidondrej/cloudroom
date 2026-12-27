const DEFAULT_LEGACY_KEYS: readonly string[] = ["detail"];

export function toRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function extractErrorMessage(
  value: unknown,
  opts?: { legacyKeys?: readonly string[] },
): string | null {
  const legacyKeys = opts?.legacyKeys ?? DEFAULT_LEGACY_KEYS;
  const pending: unknown[] = [value];
  const visited = new Set<object>();

  // Walk iteratively so deeply nested API errors cannot overflow the call stack.
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current === "string") {
      const normalized = current.replace(/\s+/g, " ").trim();
      if (normalized.length > 0) return normalized;
      continue;
    }
    if (
      current === null ||
      typeof current !== "object" ||
      visited.has(current)
    ) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (let index = current.length - 1; index >= 0; index--) {
        pending.push(current[index]);
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    for (let index = legacyKeys.length - 1; index >= 0; index--) {
      pending.push(record[legacyKeys[index]]);
    }
    if (typeof record.message === "string") {
      pending.push(record.message);
    }
  }
  return null;
}
