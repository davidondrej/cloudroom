import { z } from "zod";
import { nonEmpty, positive } from "./shapes.js";

export const TERMINAL_COLS_MAX = 500;
export const TERMINAL_ROWS_MAX = 200;
export const TERMINAL_DATA_MAX_BYTES = 64 * 1024;
export const TERMINAL_DATA_MAX_BASE64_LENGTH =
  Math.ceil(TERMINAL_DATA_MAX_BYTES / 3) * 4;

export const terminalSessionStatusSchema = z.enum([
  "starting",
  "running",
  "disconnected",
  "exited",
]);
export type TerminalSessionStatus = z.infer<typeof terminalSessionStatusSchema>;

export const terminalSessionCloseReasonSchema = z.enum([
  "user",
  "process-exit",
  "daemon-disconnect",
  "environment-destroyed",
  "thread-archived",
  "thread-deleted",
  "open-timeout",
]);
export type TerminalSessionCloseReason = z.infer<
  typeof terminalSessionCloseReasonSchema
>;

export const terminalColsSchema = positive.max(TERMINAL_COLS_MAX);
export const terminalRowsSchema = positive.max(TERMINAL_ROWS_MAX);

export function isActiveTerminalSessionStatus(
  status: TerminalSessionStatus,
): boolean {
  return status === "starting" || status === "running";
}

export function getTerminalBase64DecodedByteLength(base64: string): number {
  const padding = Number(base64.endsWith("=")) + Number(base64.endsWith("=="));
  return (base64.length * 3) / 4 - padding;
}

export const terminalDataBase64Schema = nonEmpty
  .max(TERMINAL_DATA_MAX_BASE64_LENGTH)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u)
  .refine(
    (base64) =>
      getTerminalBase64DecodedByteLength(base64) <= TERMINAL_DATA_MAX_BYTES,
    `Terminal data must decode to ${TERMINAL_DATA_MAX_BYTES} bytes or less`,
  );

/** A bare \r redraws the line, so only the text after it counts. A \r at the end may still become \r\n. */
function dropRedrawnText(line: string): string {
  return line.slice(line.lastIndexOf("\r", line.length - 2) + 1);
}

/** Turns terminal chunks into lines: `push` returns the lines a chunk completed, `flush` the unfinished one. */
export function createTerminalOutputLineReader() {
  let unfinished = "";

  function push(text: string): string[] {
    const lines = (unfinished + text).split("\n").map(dropRedrawnText);
    unfinished = lines.pop() ?? "";
    return lines
      .map((line) => line.replace(/\r$/, ""))
      .filter((line) => line.trim());
  }

  // A closing newline completes the unfinished line.
  return { flush: () => push("\n"), push };
}

export function readTerminalOutputLines(output: string): string[] {
  return createTerminalOutputLineReader().push(`${output}\n`);
}
