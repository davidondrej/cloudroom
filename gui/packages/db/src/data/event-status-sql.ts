import type Database from "better-sqlite3";
import { sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

const ITEM_STATUS_PREFIX_MIN_DATA_BYTES = 8_192;
const ITEM_STATUS_PREFIX_MAX_CHARS = 2_048;
const MAX_JSON_NESTING_DEPTH = 32;

function isHexDigit(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  );
}

function isJsonDelimiter(code: number): boolean {
  return (
    code === 44 ||
    code === 125 ||
    code === 93 ||
    code === 32 ||
    code === 9 ||
    code === 10 ||
    code === 13
  );
}

function skipJsonWhitespace(text: string, index: number, len: number): number {
  let i = index;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9 || code === 10 || code === 13) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function skipJsonString(text: string, index: number, len: number): number {
  if (index >= len || text.charCodeAt(index) !== 34) {
    return -1;
  }
  let i = index + 1;
  while (i < len) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      return i + 1;
    }
    if (code === 92) {
      i += 1;
      if (i >= len) {
        return -1;
      }
      const esc = text.charCodeAt(i);
      if (
        esc === 34 ||
        esc === 92 ||
        esc === 47 ||
        esc === 98 ||
        esc === 102 ||
        esc === 110 ||
        esc === 114 ||
        esc === 116
      ) {
        i += 1;
        continue;
      }
      if (esc === 117) {
        if (
          i + 4 >= len ||
          !isHexDigit(text.charCodeAt(i + 1)) ||
          !isHexDigit(text.charCodeAt(i + 2)) ||
          !isHexDigit(text.charCodeAt(i + 3)) ||
          !isHexDigit(text.charCodeAt(i + 4))
        ) {
          return -1;
        }
        i += 5;
        continue;
      }
      return -1;
    }
    if (code < 0x20) {
      return -1;
    }
    i += 1;
  }
  return -1;
}

function findUnescapedJsonStringEnd(
  text: string,
  index: number,
  len: number,
): number {
  if (index >= len || text.charCodeAt(index) !== 34) {
    return -1;
  }
  for (let i = index + 1; i < len; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 34) {
      return i;
    }
    if (code === 92 || code < 0x20) {
      return -1;
    }
  }
  return -1;
}

function skipJsonNumber(text: string, index: number, len: number): number {
  let i = index;
  if (i < len && text.charCodeAt(i) === 45) {
    i += 1;
  }
  if (i >= len) {
    return -1;
  }
  const first = text.charCodeAt(i);
  if (first === 48) {
    i += 1;
  } else if (first >= 49 && first <= 57) {
    i += 1;
    while (i < len) {
      const d = text.charCodeAt(i);
      if (d >= 48 && d <= 57) i += 1;
      else break;
    }
  } else {
    return -1;
  }
  if (i < len && text.charCodeAt(i) === 46) {
    i += 1;
    if (i >= len || text.charCodeAt(i) < 48 || text.charCodeAt(i) > 57) {
      return -1;
    }
    while (i < len) {
      const d = text.charCodeAt(i);
      if (d >= 48 && d <= 57) i += 1;
      else break;
    }
  }
  if (i < len) {
    const exp = text.charCodeAt(i);
    if (exp === 101 || exp === 69) {
      i += 1;
      if (i < len) {
        const sign = text.charCodeAt(i);
        if (sign === 43 || sign === 45) i += 1;
      }
      if (i >= len || text.charCodeAt(i) < 48 || text.charCodeAt(i) > 57) {
        return -1;
      }
      while (i < len) {
        const d = text.charCodeAt(i);
        if (d >= 48 && d <= 57) i += 1;
        else break;
      }
    }
  }
  return i < len && isJsonDelimiter(text.charCodeAt(i)) ? i : -1;
}

function skipJsonValue(
  text: string,
  index: number,
  len: number,
  depth: number,
): number {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    return -1;
  }
  let i = skipJsonWhitespace(text, index, len);
  if (i >= len) {
    return -1;
  }
  const code = text.charCodeAt(i);
  if (code === 34) {
    return skipJsonString(text, i, len);
  }
  if (code === 123) {
    i = skipJsonWhitespace(text, i + 1, len);
    if (i < len && text.charCodeAt(i) === 125) {
      return i + 1;
    }
    while (true) {
      i = skipJsonString(text, i, len);
      if (i === -1) return -1;
      i = skipJsonWhitespace(text, i, len);
      if (i >= len || text.charCodeAt(i) !== 58) return -1;
      i = skipJsonValue(text, i + 1, len, depth + 1);
      if (i === -1) return -1;
      i = skipJsonWhitespace(text, i, len);
      if (i >= len) return -1;
      const sep = text.charCodeAt(i);
      if (sep === 44) {
        i = skipJsonWhitespace(text, i + 1, len);
        continue;
      }
      return sep === 125 ? i + 1 : -1;
    }
  }
  if (code === 91) {
    i = skipJsonWhitespace(text, i + 1, len);
    if (i < len && text.charCodeAt(i) === 93) {
      return i + 1;
    }
    while (true) {
      i = skipJsonValue(text, i, len, depth + 1);
      if (i === -1) return -1;
      i = skipJsonWhitespace(text, i, len);
      if (i >= len) return -1;
      const sep = text.charCodeAt(i);
      if (sep === 44) {
        i += 1;
        continue;
      }
      return sep === 93 ? i + 1 : -1;
    }
  }
  if (code === 116) {
    return text.startsWith("true", i) &&
      i + 4 < len &&
      isJsonDelimiter(text.charCodeAt(i + 4))
      ? i + 4
      : -1;
  }
  if (code === 102) {
    return text.startsWith("false", i) &&
      i + 5 < len &&
      isJsonDelimiter(text.charCodeAt(i + 5))
      ? i + 5
      : -1;
  }
  if (code === 110) {
    return text.startsWith("null", i) &&
      i + 4 < len &&
      isJsonDelimiter(text.charCodeAt(i + 4))
      ? i + 4
      : -1;
  }
  if (code === 45 || (code >= 48 && code <= 57)) {
    return skipJsonNumber(text, i, len);
  }
  return -1;
}

/**
 * Scans a prefix of a stored event JSON payload for `$.item.status` without
 * parsing trailing large fields (such as tool results). Returns `0` when proven
 * `"completed"`, `1` when proven another unescaped string, or `null` whenever
 * SQLite must fall back to full `json_extract`.
 */
function itemStatusNotCompletedFromPrefixForSql(
  prefix: unknown,
): number | null {
  if (typeof prefix !== "string") {
    return null;
  }
  const len = prefix.length;
  let i = skipJsonWhitespace(prefix, 0, len);
  if (i >= len || prefix.charCodeAt(i) !== 123) {
    return null;
  }
  i += 1;

  // Depth 1: locate the first `"item"` object key (matching SQLite json_extract).
  while (true) {
    i = skipJsonWhitespace(prefix, i, len);
    if (i >= len || prefix.charCodeAt(i) === 125) {
      return null;
    }
    const keyEnd = findUnescapedJsonStringEnd(prefix, i, len);
    if (keyEnd === -1) {
      return null;
    }
    const isItem = keyEnd - (i + 1) === 4 && prefix.startsWith("item", i + 1);
    i = skipJsonWhitespace(prefix, keyEnd + 1, len);
    if (i >= len || prefix.charCodeAt(i) !== 58) {
      return null;
    }
    i = skipJsonWhitespace(prefix, i + 1, len);
    if (isItem) {
      if (i >= len || prefix.charCodeAt(i) !== 123) {
        return null;
      }
      i += 1;
      break;
    }
    i = skipJsonValue(prefix, i, len, 1);
    if (i === -1) {
      return null;
    }
    i = skipJsonWhitespace(prefix, i, len);
    if (i >= len || prefix.charCodeAt(i) !== 44) {
      return null;
    }
    i += 1;
  }

  // Depth 2: locate the first `"status"` string key inside `$.item`.
  while (true) {
    i = skipJsonWhitespace(prefix, i, len);
    if (i >= len || prefix.charCodeAt(i) === 125) {
      return null;
    }
    const keyEnd = findUnescapedJsonStringEnd(prefix, i, len);
    if (keyEnd === -1) {
      return null;
    }
    const isStatus =
      keyEnd - (i + 1) === 6 && prefix.startsWith("status", i + 1);
    i = skipJsonWhitespace(prefix, keyEnd + 1, len);
    if (i >= len || prefix.charCodeAt(i) !== 58) {
      return null;
    }
    i = skipJsonWhitespace(prefix, i + 1, len);
    if (isStatus) {
      const valueEnd = findUnescapedJsonStringEnd(prefix, i, len);
      if (valueEnd === -1) {
        return null;
      }
      const after = skipJsonWhitespace(prefix, valueEnd + 1, len);
      if (after >= len) {
        return null;
      }
      const next = prefix.charCodeAt(after);
      if (next !== 44 && next !== 125) {
        return null;
      }
      const isCompleted =
        valueEnd - (i + 1) === 9 && prefix.startsWith("completed", i + 1);
      return isCompleted ? 0 : 1;
    }
    i = skipJsonValue(prefix, i, len, 1);
    if (i === -1) {
      return null;
    }
    i = skipJsonWhitespace(prefix, i, len);
    if (i >= len || prefix.charCodeAt(i) !== 44) {
      return null;
    }
    i += 1;
  }
}

export function registerEventStatusSqlFunctions(
  sqlite: Database.Database,
): void {
  sqlite.function(
    "room_item_status_not_completed_prefix",
    { deterministic: true },
    itemStatusNotCompletedFromPrefixForSql,
  );
}

export function storedEventItemStatusNotCompletedSql(
  dataColumn: SQLiteColumn,
): SQL {
  return sql`CASE
    WHEN octet_length(${dataColumn}) > ${sql.raw(String(ITEM_STATUS_PREFIX_MIN_DATA_BYTES))} THEN coalesce(
      room_item_status_not_completed_prefix(substr(${dataColumn}, 1, ${sql.raw(String(ITEM_STATUS_PREFIX_MAX_CHARS))})),
      json_extract(${dataColumn}, '$.item.status') <> 'completed'
    )
    ELSE json_extract(${dataColumn}, '$.item.status') <> 'completed'
  END`;
}
