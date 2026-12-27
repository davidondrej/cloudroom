import { createLineSplitter } from "./line-splitter.js";

export const MAX_JSON_RPC_LINE_BYTES = 64 * 1024 * 1024;

export interface BoundedLineReaderArgs {
  input: NodeJS.ReadableStream;
  onLine: (line: string) => void;
  onOverflow: (bytes: number) => void;
  onClose?: () => void;
  maxLineBytes?: number;
}

export function readBoundedLines(args: BoundedLineReaderArgs): void {
  const splitter = createLineSplitter({
    maxLineBytes: args.maxLineBytes ?? MAX_JSON_RPC_LINE_BYTES,
    onLine: args.onLine,
    onOverflow: args.onOverflow,
  });

  args.input.on("data", (chunk: Buffer | string) => {
    splitter.push(chunk);
  });

  args.input.on("end", () => {
    splitter.end();
    args.onClose?.();
  });
}
