import { sql, type SQL } from "drizzle-orm";
import { RETAINED_EVENT_OUTPUT_TARGETS } from "../retained-event-output.js";
import { events } from "../schema.js";

const SENTINEL_JSON_PATH = "$.__room_timeline_truncation_noop__";

const OUTPUT_FIELD_JSON_PATHS: readonly string[] = [
  ...new Set(
    RETAINED_EVENT_OUTPUT_TARGETS.map((entry) => `$.item.${entry.outputPath}`),
  ),
];

function buildTruncatedPreviewSql(fieldExpr: SQL, limitChars: number): SQL {
  const lenExpr = sql`length(${fieldExpr})`;
  return sql`substr(${fieldExpr}, 1, ${limitChars}) || char(10) || '…[' || printf('%,d', ${lenExpr} - ${limitChars}) || ' more characters truncated]'`;
}

export function truncatedEventDataColumn(
  maxInlineOutputChars: number,
): SQL<string> {
  const replacementArgs: SQL[] = [];
  for (const jsonPath of OUTPUT_FIELD_JSON_PATHS) {
    const extracted = sql`json_extract(${events.data}, ${jsonPath})`;
    const needsTrim = sql`json_type(${events.data}, ${jsonPath}) = 'text' AND length(${extracted}) > ${maxInlineOutputChars}`;
    replacementArgs.push(
      sql`CASE WHEN ${needsTrim} THEN ${jsonPath} ELSE ${SENTINEL_JSON_PATH} END`,
      buildTruncatedPreviewSql(extracted, maxInlineOutputChars),
    );
  }

  return sql<string>`CASE
    WHEN length(${events.data}) <= ${maxInlineOutputChars} THEN ${events.data}
    ELSE json_replace(${events.data}, ${sql.join(replacementArgs, sql`, `)})
  END`;
}
