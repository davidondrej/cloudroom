import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  isMatchingIconPng,
  syncPwaIcons,
} from "../../scripts/generate-pwa-icons.mjs";
import {
  decodePng,
  encodePng,
  extendRgba,
  resizeRgba,
} from "../../scripts/png.mjs";

const appDir = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

function makeChunkRaw(typeBytes: Uint8Array, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  Buffer.from(
    typeBytes.buffer,
    typeBytes.byteOffset,
    typeBytes.byteLength,
  ).copy(out, 4);
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(
    crc32(out.subarray(4, 8 + data.length)) >>> 0,
    8 + data.length,
  );
  return out;
}

function makeChunk(type: string, data: Uint8Array): Buffer {
  return makeChunkRaw(Buffer.from(type, "latin1"), data);
}

function buildCustomPng(
  width: number,
  height: number,
  colorType: number,
  scanlines: Uint8Array[],
  extraChunks: Array<[string | Uint8Array, Uint8Array]> = [],
  {
    bitDepth = 8,
    interlace = 0,
    zlibLevel = 9,
  }: { bitDepth?: number; interlace?: number; zlibLevel?: number } = {},
): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const idat = deflateSync(Buffer.concat(scanlines), { level: zlibLevel });
  return Buffer.concat([
    sig,
    makeChunk("IHDR", ihdr),
    ...extraChunks.map(([type, data]) =>
      typeof type === "string"
        ? makeChunk(type, data)
        : makeChunkRaw(type, data),
    ),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

function injectChunkBeforeIdat(
  png: Buffer,
  type: string,
  data: Uint8Array,
): Buffer {
  let offset = 8;
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const chunkType = png.toString("latin1", offset + 4, offset + 8);
    if (chunkType === "IDAT") {
      return Buffer.concat([
        png.subarray(0, offset),
        makeChunk(type, data),
        png.subarray(offset),
      ]);
    }
    offset += 12 + length;
  }
  throw new Error("IDAT chunk not found");
}

function hasCanonicalIconChunks(chunks: string[]): boolean {
  return (
    chunks.length >= 3 &&
    chunks[0] === "IHDR" &&
    chunks.at(-1) === "IEND" &&
    chunks.slice(1, -1).every((type) => type === "IDAT")
  );
}

function splitIdatChunks(png: Buffer): Buffer {
  const ihdrLen = png.readUInt32BE(8);
  const idatOffset = 8 + 12 + ihdrLen;
  const idatLen = png.readUInt32BE(idatOffset);
  const idatData = png.subarray(idatOffset + 8, idatOffset + 8 + idatLen);
  const mid = Math.max(1, Math.floor(idatLen / 2));
  return Buffer.concat([
    png.subarray(0, idatOffset),
    makeChunk("IDAT", idatData.subarray(0, mid)),
    makeChunk("IDAT", idatData.subarray(mid)),
    png.subarray(idatOffset + 12 + idatLen),
  ]);
}

describe("PWA icon PNG codec and resizer", () => {
  it("round-trips RGBA images across gradients, transparency, and all filter heuristics", () => {
    const width = 23;
    const height = 19;
    const rgba = Buffer.alloc(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        rgba[i] = (x * 11 + y * 5) & 0xff;
        rgba[i + 1] = (y * 13) & 0xff;
        rgba[i + 2] = ((x ^ y) * 17) & 0xff;
        rgba[i + 3] = (x + y) % 5 === 0 ? 0 : (x * 9 + 40) & 0xff;
      }
    }

    const encoded = encodePng(width, height, rgba);
    const decoded = decodePng(encoded);
    expect(decoded.width).toBe(width);
    expect(decoded.height).toBe(height);
    expect(decoded.colorType).toBe(6);
    expect(decoded.chunks).toEqual(["IHDR", "IDAT", "IEND"]);
    expect(decoded.data.equals(rgba)).toBe(true);
  });

  it("decodes grayscale, RGB, grayscale+alpha, indexed PLTE+tRNS, ancillary chunks, and all 5 filters", () => {
    // Color type 0 (grayscale) + tRNS + ancillary tEXt chunk, exercising filters 0..4
    const grayRows = Array.from({ length: 5 }, (_, y) =>
      Buffer.from([y, 10, 20, 30, 40]),
    );
    const grayPng = buildCustomPng(4, 5, 0, grayRows, [
      ["tEXt", Buffer.from("Author\0Cloudroom")],
      ["tRNS", Buffer.from([0, 10])],
    ]);
    const gray = decodePng(grayPng);
    expect(gray.width).toBe(4);
    expect(gray.height).toBe(5);
    // Row 0 (filter None): pixel 0 has value 10 -> matches tRNS so alpha = 0
    expect([...gray.data.subarray(0, 8)]).toEqual([
      10, 10, 10, 0, 20, 20, 20, 255,
    ]);
    // Row 1 (filter Sub): [10, 10+20=30, 30+30=60, 60+40=100]
    expect([...gray.data.subarray(16, 32)]).toEqual([
      10, 10, 10, 0, 30, 30, 30, 255, 60, 60, 60, 255, 100, 100, 100, 255,
    ]);

    // Color type 2 (RGB) + tRNS
    const rgbPng = buildCustomPng(
      2,
      1,
      2,
      [Buffer.from([0, 1, 2, 3, 4, 5, 6])],
      [["tRNS", Buffer.from([0, 1, 0, 2, 0, 3])]],
    );
    expect([...decodePng(rgbPng).data]).toEqual([1, 2, 3, 0, 4, 5, 6, 255]);

    // Color type 3 (Indexed) + PLTE + tRNS
    const indexedPng = buildCustomPng(
      3,
      1,
      3,
      [Buffer.from([0, 0, 1, 2])],
      [
        ["PLTE", Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255])],
        ["tRNS", Buffer.from([0, 128])],
      ],
    );
    expect([...decodePng(indexedPng).data]).toEqual([
      255, 0, 0, 0, 0, 255, 0, 128, 0, 0, 255, 255,
    ]);

    // Color type 4 (Grayscale + Alpha)
    const gaPng = buildCustomPng(2, 1, 4, [Buffer.from([0, 50, 200, 150, 0])]);
    expect([...decodePng(gaPng).data]).toEqual([
      50, 50, 50, 200, 150, 150, 150, 0,
    ]);
  });

  it("rejects malformed, corrupt, unsupported, out-of-order, high-bit, and decompression-bomb PNGs", () => {
    const valid = encodePng(2, 2, Buffer.alloc(16, 255));
    const badCrc = Buffer.from(valid);
    badCrc[20] ^= 1;

    const hugeDims = Buffer.from(valid);
    hugeDims.writeUInt32BE(50_000, 16);
    hugeDims.writeUInt32BE(50_000, 20);
    hugeDims.writeUInt32BE(crc32(hugeDims.subarray(12, 29)) >>> 0, 29);

    const cases: Array<[string, Uint8Array]> = [
      ["empty", Buffer.alloc(0)],
      ["bad signature", Buffer.from("not a png header at all 0123456789")],
      ["truncated", valid.subarray(0, 24)],
      ["bad CRC", badCrc],
      ["trailing bytes", Buffer.concat([valid, Buffer.from([0])])],
      ["huge dimensions", hugeDims],
      [
        "16-bit depth",
        buildCustomPng(1, 1, 6, [Buffer.alloc(9)], [], { bitDepth: 16 }),
      ],
      [
        "interlaced",
        buildCustomPng(1, 1, 6, [Buffer.alloc(5)], [], { interlace: 1 }),
      ],
      [
        "unknown critical chunk",
        buildCustomPng(1, 1, 6, [Buffer.alloc(5)], [["ABCD", Buffer.alloc(0)]]),
      ],
      [
        "non-ASCII chunk type",
        buildCustomPng(
          1,
          1,
          6,
          [Buffer.alloc(5)],
          [[Buffer.from([0, 1, 2, 3]), Buffer.alloc(0)]],
        ),
      ],
      [
        "high-bit ancillary chunk name ('t'|0x80 + EXt)",
        buildCustomPng(
          1,
          1,
          6,
          [Buffer.alloc(5)],
          [[Buffer.from([0xf4, 0x45, 0x58, 0x74]), Buffer.from("k\0v")]],
        ),
      ],
      [
        "high-bit IHDR chunk name ('I'|0x80 + HDR)",
        (() => {
          const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(1, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          return Buffer.concat([
            sig,
            makeChunkRaw(Buffer.from([0xc9, 0x48, 0x44, 0x52]), ihdr),
            makeChunk("IDAT", deflateSync(Buffer.alloc(5))),
            makeChunk("IEND", Buffer.alloc(0)),
          ]);
        })(),
      ],
      [
        "PLTE after tRNS on RGB image",
        buildCustomPng(
          1,
          1,
          2,
          [Buffer.alloc(4)],
          [
            ["tRNS", Buffer.from([0, 1, 0, 2, 0, 3])],
            ["PLTE", Buffer.from([1, 2, 3])],
          ],
        ),
      ],
      [
        "duplicate IHDR",
        (() => {
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(1, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          return buildCustomPng(1, 1, 6, [Buffer.alloc(5)], [["IHDR", ihdr]]);
        })(),
      ],
      [
        "non-contiguous IDAT",
        (() => {
          const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
          const ihdr = Buffer.alloc(13);
          ihdr.writeUInt32BE(1, 0);
          ihdr.writeUInt32BE(1, 4);
          ihdr[8] = 8;
          ihdr[9] = 6;
          const compressed = deflateSync(Buffer.alloc(5));
          return Buffer.concat([
            sig,
            makeChunk("IHDR", ihdr),
            makeChunk("IDAT", compressed.subarray(0, 2)),
            makeChunk("tEXt", Buffer.from("k\0v")),
            makeChunk("IDAT", compressed.subarray(2)),
            makeChunk("IEND", Buffer.alloc(0)),
          ]);
        })(),
      ],
      [
        "missing PLTE for indexed PNG",
        buildCustomPng(1, 1, 3, [Buffer.from([0, 0])]),
      ],
      [
        "PLTE on grayscale",
        buildCustomPng(
          1,
          1,
          0,
          [Buffer.alloc(2)],
          [["PLTE", Buffer.from([1, 2, 3])]],
        ),
      ],
      [
        "tRNS on RGBA",
        buildCustomPng(
          1,
          1,
          6,
          [Buffer.alloc(5)],
          [["tRNS", Buffer.from([0])]],
        ),
      ],
      [
        "invalid scanline filter",
        buildCustomPng(1, 1, 6, [Buffer.from([9, 0, 0, 0, 0])]),
      ],
      [
        "palette index out of range",
        buildCustomPng(
          1,
          1,
          3,
          [Buffer.from([0, 2])],
          [["PLTE", Buffer.from([1, 2, 3])]],
        ),
      ],
      [
        "decompression bomb",
        buildCustomPng(1, 1, 6, [Buffer.alloc(1024 * 1024)]),
      ],
    ];

    for (const [label, bytes] of cases) {
      expect(() => decodePng(bytes), label).toThrow();
    }
  });

  it("resizes with premultiplied alpha, center-crops rectangular sources, and bounds intermediate memory", () => {
    // 8x8 image: left half opaque green (0, 200, 0, 255), right half transparent red (255, 0, 0, 0)
    const src = Buffer.alloc(8 * 8 * 4);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const i = (y * 8 + x) * 4;
        if (x < 4) {
          src[i] = 0;
          src[i + 1] = 200;
          src[i + 2] = 0;
          src[i + 3] = 255;
        } else {
          src[i] = 255;
          src[i + 1] = 0;
          src[i + 2] = 0;
          src[i + 3] = 0;
        }
      }
    }

    const resized = resizeRgba(src, 8, 8, 4, 4);
    for (let i = 0; i < resized.length; i += 4) {
      // Transparent red must never leak into any pixel's red channel.
      expect(resized[i]).toBe(0);
      if (resized[i + 3] === 0) {
        expect([...resized.subarray(i, i + 4)]).toEqual([0, 0, 0, 0]);
      } else {
        expect(resized[i + 1]).toBe(200);
      }
    }

    // Identity resize returns a copy with identical pixels.
    const same = resizeRgba(src, 8, 8, 8, 8);
    expect(same.equals(src)).toBe(true);
    expect(same).not.toBe(src);

    // Odd-sized symmetric 3x2 [red, green, red] rectangular logo must stay
    // horizontally symmetric when cover-resized to square (fractional center crop).
    const oddRect = Buffer.alloc(3 * 2 * 4);
    for (let y = 0; y < 2; y++) {
      for (let x = 0; x < 3; x++) {
        const i = (y * 3 + x) * 4;
        if (x === 1) {
          oddRect[i] = 0;
          oddRect[i + 1] = 200;
          oddRect[i + 2] = 0;
          oddRect[i + 3] = 255;
        } else {
          oddRect[i] = 220;
          oddRect[i + 1] = 0;
          oddRect[i + 2] = 0;
          oddRect[i + 3] = 255;
        }
      }
    }
    const oddSquare = resizeRgba(oddRect, 3, 2, 16, 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) {
        const left = (y * 16 + x) * 4;
        const right = (y * 16 + (15 - x)) * 4;
        expect([...oddSquare.subarray(left, left + 4)]).toEqual([
          ...oddSquare.subarray(right, right + 4),
        ]);
      }
    }
    // Left and right edges have red > green; center has green > red.
    expect(oddSquare[0]).toBeGreaterThan(oddSquare[1]);
    expect(oddSquare[15 * 4]).toBeGreaterThan(oddSquare[15 * 4 + 1]);
    expect(oddSquare[8 * 4 + 1]).toBeGreaterThan(oddSquare[8 * 4]);

    // Reject extreme aspect-flip resizes whose intermediate buffer exceeds the cap.
    expect(() =>
      resizeRgba(Buffer.alloc(1 * 16384 * 4), 1, 16384, 16384, 1),
    ).toThrow(/intermediate buffer too large/i);
    expect(() =>
      resizeRgba(Buffer.alloc(1 * 4096 * 4), 1, 4096, 4096, 1),
    ).toThrow(/intermediate buffer too large/i);
  });

  it("extends RGBA images uniformly with an opaque border", () => {
    const inner = Buffer.from([
      1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 255, 10, 11, 12, 255,
    ]);
    const padded = extendRgba(inner, 2, 2, 1, [191, 255, 0]);
    expect(padded.length).toBe(4 * 4 * 4);
    // Top-left corner is border color
    expect([...padded.subarray(0, 4)]).toEqual([191, 255, 0, 255]);
    // Interior (1, 1) is pixel (0, 0) of inner
    expect([...padded.subarray((1 * 4 + 1) * 4, (1 * 4 + 2) * 4)]).toEqual([
      1, 2, 3, 255,
    ]);
    // Interior (2, 1) preserves inner's partial alpha
    expect([...padded.subarray((1 * 4 + 2) * 4, (1 * 4 + 3) * 4)]).toEqual([
      4, 5, 6, 128,
    ]);
  });

  it("rejects icons with extra rendering metadata chunks while tolerating zlib differences", async () => {
    const rgba = Buffer.from([191, 255, 0, 255, 10, 20, 30, 255]);
    const canonical = encodePng(2, 1, rgba);
    expect(isMatchingIconPng(canonical, 2, 1, rgba)).toBe(true);

    // Same pixels and IHDR/IDAT/IEND chunks with a different zlib level still match.
    const fastCompressed = buildCustomPng(
      2,
      1,
      6,
      [Buffer.concat([Buffer.from([0]), rgba])],
      [],
      { zlibLevel: 1 },
    );
    expect(fastCompressed.equals(canonical)).toBe(false);
    expect(isMatchingIconPng(fastCompressed, 2, 1, rgba)).toBe(true);

    // Extra rendering metadata chunks must fail freshness checks even if raw pixels match.
    const gammaChunk = Buffer.alloc(4);
    gammaChunk.writeUInt32BE(22000, 0);
    expect(
      isMatchingIconPng(
        injectChunkBeforeIdat(canonical, "gAMA", gammaChunk),
        2,
        1,
        rgba,
      ),
    ).toBe(false);
    expect(
      isMatchingIconPng(
        injectChunkBeforeIdat(canonical, "sRGB", Buffer.from([0])),
        2,
        1,
        rgba,
      ),
    ).toBe(false);
    expect(
      isMatchingIconPng(
        injectChunkBeforeIdat(canonical, "pHYs", Buffer.alloc(9)),
        2,
        1,
        rgba,
      ),
    ).toBe(false);

    // End-to-end syncPwaIcons check: injecting gAMA fails --check and regenerating fixes it.
    const dir = await mkdtemp(join(tmpdir(), "cloudroom-pwa-icons-"));
    try {
      const logoPixels = Buffer.alloc(8 * 8 * 4);
      for (let i = 0; i < logoPixels.length; i += 4) {
        logoPixels[i] = 191;
        logoPixels[i + 1] = 255;
        logoPixels[i + 2] = 0;
        logoPixels[i + 3] = 255;
      }
      const logoPath = join(dir, "logo.png");
      await writeFile(logoPath, encodePng(8, 8, logoPixels));
      await writeFile(
        join(dir, "manifest.webmanifest"),
        await readFile(join(appDir, "public/manifest.webmanifest")),
      );

      await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: false });
      expect(
        await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: true }),
      ).toEqual([]);

      const iconPath = join(dir, "icon-192.png");
      const withGamma = injectChunkBeforeIdat(
        await readFile(iconPath),
        "gAMA",
        gammaChunk,
      );
      await writeFile(iconPath, withGamma);
      expect(
        await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: true }),
      ).toEqual(["icon-192.png"]);

      // Regenerating rewrites the icon without the gAMA chunk.
      await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: false });
      expect(
        await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: true }),
      ).toEqual([]);
      expect(decodePng(await readFile(iconPath)).chunks).toEqual([
        "IHDR",
        "IDAT",
        "IEND",
      ]);

      // Splitting compressed data across consecutive IDAT chunks stays valid and fresh.
      const multiIdat = splitIdatChunks(await readFile(iconPath));
      const multiDecoded = decodePng(multiIdat);
      expect(multiDecoded.chunks).toEqual(["IHDR", "IDAT", "IDAT", "IEND"]);
      expect(hasCanonicalIconChunks(multiDecoded.chunks)).toBe(true);
      await writeFile(iconPath, multiIdat);
      expect(
        await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: true }),
      ).toEqual([]);
      await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: false });
      expect((await readFile(iconPath)).equals(multiIdat)).toBe(true);

      // Recompressing with a different zlib level (pure IHDR/IDAT/IEND) stays fresh and untouched.
      const decoded192 = decodePng(await readFile(iconPath));
      const scanlines = Array.from({ length: 192 }, (_, y) =>
        Buffer.concat([
          Buffer.from([0]),
          decoded192.data.subarray(y * 192 * 4, (y + 1) * 192 * 4),
        ]),
      );
      const altZlib = buildCustomPng(192, 192, 6, scanlines, [], {
        zlibLevel: 1,
      });
      await writeFile(iconPath, altZlib);
      expect(
        await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: true }),
      ).toEqual([]);
      await syncPwaIcons({ logoPath, publicDir: dir, checkOnly: false });
      expect((await readFile(iconPath)).equals(altZlib)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decodes room-logo.png and representative generated PWA icons cleanly", async () => {
    const logo = decodePng(
      await readFile(join(appDir, "../../assets/room-logo.png")),
    );
    expect(logo.width).toBe(512);
    expect(logo.height).toBe(512);

    for (const [name, size] of [
      ["icon-192.png", 192],
      ["icon-512.png", 512],
      ["icon-512-maskable.png", 512],
      ["apple-touch-icon.png", 180],
      ["icon-monochrome-192.png", 192],
      ["favicon-16x16.png", 16],
      ["favicon-32x32-dark.png", 32],
    ] as const) {
      const icon = decodePng(await readFile(join(appDir, "public", name)));
      expect(icon.width, name).toBe(size);
      expect(icon.height, name).toBe(size);
      expect(hasCanonicalIconChunks(icon.chunks), name).toBe(true);
    }
  });
});
