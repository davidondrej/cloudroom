import { StringDecoder } from "node:string_decoder";

export interface LineSplitterOptions {
  maxLineBytes: number;
  onLine: (line: string) => void;
  onOverflow?: (bytes: number) => void;
}

export interface LineSplitter {
  push: (chunk: string | Uint8Array) => void;
  end: () => void;
}

function stripTrailingCr(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function toBuffer(chunk: Uint8Array): Buffer {
  return Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
}

/**
 * Splits streamed UTF-8 text on `\n` with a running byte counter for the
 * unterminated tail, giving O(n) time even for multi-megabyte lines.
 */
export function createLineSplitter(options: LineSplitterOptions): LineSplitter {
  const { maxLineBytes, onLine, onOverflow } = options;
  const decoder = new StringDecoder("utf8");
  const pendingParts: string[] = [];
  let pendingBytes = 0;
  let discarding = false;
  let discardedBytes = 0;

  function appendTail(tail: string): void {
    if (tail.length === 0) return;
    const tailBytes = Buffer.byteLength(tail);
    if (discarding) {
      discardedBytes += tailBytes;
      return;
    }
    pendingBytes += tailBytes;
    if (pendingBytes > maxLineBytes) {
      discarding = true;
      discardedBytes = pendingBytes;
      pendingParts.length = 0;
      pendingBytes = 0;
      return;
    }
    pendingParts.push(tail);
  }

  return {
    push(chunk) {
      const text =
        typeof chunk === "string" ? chunk : decoder.write(toBuffer(chunk));
      let cursor = 0;

      for (;;) {
        const nl = text.indexOf("\n", cursor);
        if (nl === -1) break;

        const segment = text.slice(cursor, nl);
        if (discarding) {
          if (segment.length > 0) {
            discardedBytes += Buffer.byteLength(segment);
          }
          const totalDiscarded = discardedBytes;
          discarding = false;
          discardedBytes = 0;
          onOverflow?.(totalDiscarded);
        } else {
          const lineBytes = pendingBytes + Buffer.byteLength(segment);
          if (lineBytes > maxLineBytes) {
            pendingParts.length = 0;
            pendingBytes = 0;
            onOverflow?.(lineBytes);
          } else {
            let line: string;
            if (pendingParts.length === 0) {
              line = segment;
            } else {
              if (segment.length > 0) pendingParts.push(segment);
              line = pendingParts.join("");
              pendingParts.length = 0;
              pendingBytes = 0;
            }
            onLine(stripTrailingCr(line));
          }
        }

        cursor = nl + 1;
      }

      const tail = cursor === 0 ? text : text.slice(cursor);
      appendTail(tail);
    },

    end() {
      const trailing = decoder.end();
      if (trailing.length > 0) {
        appendTail(trailing);
      }
      if (!discarding && pendingParts.length > 0) {
        const finalLine =
          pendingParts.length === 1 ? pendingParts[0]! : pendingParts.join("");
        pendingParts.length = 0;
        pendingBytes = 0;
        if (finalLine.length > 0) {
          onLine(stripTrailingCr(finalLine));
        }
        return;
      }
      pendingParts.length = 0;
      pendingBytes = 0;
    },
  };
}
