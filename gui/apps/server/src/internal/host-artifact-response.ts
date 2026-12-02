import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";

export async function hostArtifactFileResponse(args: {
  path: string;
  byteLength: number;
  digest: string;
  bytes?: Uint8Array<ArrayBuffer> | undefined;
}): Promise<Response | null> {
  let body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;
  if (args.bytes !== undefined) {
    body = args.bytes;
  } else {
    const stats = await stat(args.path).catch(() => null);
    if (stats === null || !stats.isFile() || stats.size !== args.byteLength) {
      return null;
    }
    body = Readable.toWeb(
      createReadStream(args.path),
    ) as ReadableStream<Uint8Array>;
  }
  return new Response(body, {
    status: 200,
    headers: {
      "cache-control": "private, immutable, max-age=31536000",
      "content-length": String(args.byteLength),
      "content-type": "text/javascript; charset=utf-8",
      etag: `"${args.digest}"`,
    },
  });
}
