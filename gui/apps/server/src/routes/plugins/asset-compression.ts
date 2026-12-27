import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { rankAcceptedAssetEncodings } from "../../asset-content-encoding.js";
import {
  createAppAssetCompressionCache,
  type AppAssetCompressionCache,
} from "../../services/plugins/app-asset-compression-cache.js";

const brotliCompressAsync = promisify(brotliCompress);
const gzipCompressAsync = promisify(gzip);

const COMPRESS_THRESHOLD_BYTES = 1_024;
const COMPRESSION_SLOT_CAPACITY = 64;

type SupportedEncoding = "br" | "gzip";

const CODEC_REGISTRY: ReadonlyMap<
  SupportedEncoding,
  (raw: Buffer) => Promise<Buffer>
> = new Map<SupportedEncoding, (raw: Buffer) => Promise<Buffer>>([
  [
    "br",
    (raw) =>
      brotliCompressAsync(raw, {
        params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
      }),
  ],
  ["gzip", (raw) => gzipCompressAsync(raw)],
]);

const RANKABLE_CODECS = Array.from(CODEC_REGISTRY.keys(), (encoding) => ({
  encoding,
}));

export interface NegotiatedAssetPayload {
  body: Uint8Array<ArrayBuffer>;
  headers: Record<string, string>;
}

function selectPreferredEncoding(
  acceptEncoding: string | undefined,
  byteLength: number,
): { encoding: SupportedEncoding | null; vary: boolean } {
  if (byteLength < COMPRESS_THRESHOLD_BYTES) {
    return { encoding: null, vary: false };
  }
  const top = rankAcceptedAssetEncodings(acceptEncoding, RANKABLE_CODECS)[0];
  return { encoding: top?.encoding ?? null, vary: true };
}

export class PluginBundleEncoder {
  private readonly cache: AppAssetCompressionCache =
    createAppAssetCompressionCache(COMPRESSION_SLOT_CAPACITY);

  async encode(args: {
    acceptEncoding: string | undefined;
    assetKey: string;
    cacheControl: string;
    contentHash: string;
    contentType: string;
    raw: Buffer;
  }): Promise<NegotiatedAssetPayload> {
    const decision = selectPreferredEncoding(
      args.acceptEncoding,
      args.raw.length,
    );
    const headers: Record<string, string> = {
      "cache-control": args.cacheControl,
      "content-type": args.contentType,
      ...(decision.vary ? { vary: "Accept-Encoding" } : {}),
    };

    const compressFn = decision.encoding
      ? CODEC_REGISTRY.get(decision.encoding)
      : undefined;
    if (!decision.encoding || !compressFn) {
      headers["content-length"] = String(args.raw.length);
      return { body: new Uint8Array(args.raw), headers };
    }

    const encoded = await this.cache.getOrCreate({
      assetKey: args.assetKey,
      compress: () => compressFn(args.raw),
      encoding: decision.encoding,
      hash: args.contentHash,
    });
    headers["content-encoding"] = decision.encoding;
    headers["content-length"] = String(encoded.length);
    return { body: new Uint8Array(encoded), headers };
  }
}
