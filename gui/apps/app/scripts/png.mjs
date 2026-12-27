import { crc32, deflateSync, inflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 16384;
const MAX_PIXELS = 16_777_216;
const MAX_INTERMEDIATE_PIXELS = 8_388_608;
const LANCZOS_RADIUS = 3;

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function makeChunk(type, data) {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  data.copy(chunk, 8);
  const checksum = crc32(chunk.subarray(4, 8 + data.length)) >>> 0;
  chunk.writeUInt32BE(checksum, 8 + data.length);
  return chunk;
}

function readChunkType(buf, offset) {
  for (let i = 0; i < 4; i++) {
    const byte = buf[offset + i];
    if (!((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122))) {
      throw new Error("Invalid PNG chunk type");
    }
  }
  return buf.toString("latin1", offset, offset + 4);
}

/**
 * Decode a non-interlaced 8-bit PNG buffer into tightly packed RGBA bytes.
 */
export function decodePng(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("Invalid PNG signature");
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let seenIhdr = false;
  let seenIend = false;
  let idatState = 0; // 0 = before, 1 = inside, 2 = finished
  let palette = null;
  let trns = null;
  const chunks = [];
  const idatChunks = [];

  while (offset < buf.length) {
    if (seenIend) {
      throw new Error("Unexpected trailing bytes after PNG IEND chunk");
    }
    if (offset + 12 > buf.length) {
      throw new Error("Truncated PNG chunk header");
    }
    const length = buf.readUInt32BE(offset);
    if (length > 0x7fffffff || offset + 12 + length > buf.length) {
      throw new Error("Invalid PNG chunk length");
    }
    const type = readChunkType(buf, offset + 4);
    const expectedCrc = buf.readUInt32BE(offset + 8 + length);
    const actualCrc =
      crc32(buf.subarray(offset + 4, offset + 8 + length)) >>> 0;
    if (actualCrc !== expectedCrc) {
      throw new Error(`PNG CRC mismatch in ${type} chunk`);
    }
    const chunk = buf.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;
    chunks.push(type);

    if (!seenIhdr) {
      if (type !== "IHDR" || length !== 13) {
        throw new Error("PNG must start with a 13-byte IHDR chunk");
      }
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      const bitDepth = chunk[8];
      colorType = chunk[9];
      const compression = chunk[10];
      const filterMethod = chunk[11];
      const interlace = chunk[12];
      if (
        width < 1 ||
        height < 1 ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION ||
        width * height > MAX_PIXELS
      ) {
        throw new Error(`Unsupported PNG dimensions: ${width}x${height}`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bit depth: ${bitDepth}`);
      }
      if (
        colorType !== 0 &&
        colorType !== 2 &&
        colorType !== 3 &&
        colorType !== 4 &&
        colorType !== 6
      ) {
        throw new Error(`Unsupported PNG color type: ${colorType}`);
      }
      if (compression !== 0 || filterMethod !== 0 || interlace !== 0) {
        throw new Error(
          `Unsupported PNG format (compression=${compression}, filter=${filterMethod}, interlace=${interlace})`,
        );
      }
      seenIhdr = true;
      continue;
    }

    if (type === "IHDR") {
      throw new Error("Duplicate PNG IHDR chunk");
    }
    if (type === "IDAT") {
      if (idatState === 2) {
        throw new Error("Non-contiguous PNG IDAT chunks");
      }
      idatState = 1;
      idatChunks.push(chunk);
      continue;
    }
    if (idatState === 1) {
      idatState = 2;
    }

    if (type === "PLTE") {
      if (colorType === 0 || colorType === 4) {
        throw new Error("PNG PLTE chunk is not allowed for grayscale images");
      }
      if (idatState !== 0 || palette !== null || trns !== null) {
        throw new Error("Invalid PNG PLTE chunk position");
      }
      if (length === 0 || length > 768 || length % 3 !== 0) {
        throw new Error("Invalid PNG PLTE chunk length");
      }
      palette = chunk;
    } else if (type === "tRNS") {
      if (idatState !== 0 || trns !== null) {
        throw new Error("Invalid PNG tRNS chunk position");
      }
      if (colorType === 0 && length !== 2) {
        throw new Error("Invalid PNG grayscale tRNS chunk length");
      }
      if (colorType === 2 && length !== 6) {
        throw new Error("Invalid PNG RGB tRNS chunk length");
      }
      if (
        colorType === 3 &&
        (palette === null || length > palette.length / 3)
      ) {
        throw new Error("Invalid PNG palette tRNS chunk");
      }
      if (colorType === 4 || colorType === 6) {
        throw new Error("PNG tRNS chunk is not allowed with alpha channel");
      }
      trns = chunk;
    } else if (type === "IEND") {
      if (length !== 0) {
        throw new Error("PNG IEND chunk must be empty");
      }
      seenIend = true;
    } else if ((type.charCodeAt(0) & 0x20) === 0) {
      throw new Error(`Unsupported critical PNG chunk: ${type}`);
    }
  }

  if (!seenIhdr || !seenIend || idatChunks.length === 0) {
    throw new Error("Incomplete PNG file");
  }
  if (colorType === 3 && palette === null) {
    throw new Error("Indexed PNG is missing PLTE chunk");
  }

  const bpp =
    colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = width * bpp;
  const expectedLength = height * (1 + stride);
  const inflated = inflateSync(Buffer.concat(idatChunks), {
    maxOutputLength: expectedLength + 1,
  });
  if (inflated.length !== expectedLength) {
    throw new Error(
      `Unexpected PNG image data length: got ${inflated.length}, expected ${expectedLength}`,
    );
  }

  const rgba = Buffer.allocUnsafe(width * height * 4);
  let prev = Buffer.alloc(stride);
  let curr = Buffer.allocUnsafe(stride);
  const trnsGray = colorType === 0 && trns ? trns.readUInt16BE(0) : -1;
  const trnsR = colorType === 2 && trns ? trns.readUInt16BE(0) : -1;
  const trnsG = colorType === 2 && trns ? trns.readUInt16BE(2) : -1;
  const trnsB = colorType === 2 && trns ? trns.readUInt16BE(4) : -1;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filterType = inflated[rowStart];
    const srcStart = rowStart + 1;

    switch (filterType) {
      case 0:
        inflated.copy(curr, 0, srcStart, srcStart + stride);
        break;
      case 1:
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? curr[x - bpp] : 0;
          curr[x] = (inflated[srcStart + x] + left) & 0xff;
        }
        break;
      case 2:
        for (let x = 0; x < stride; x++) {
          curr[x] = (inflated[srcStart + x] + prev[x]) & 0xff;
        }
        break;
      case 3:
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? curr[x - bpp] : 0;
          curr[x] = (inflated[srcStart + x] + ((left + prev[x]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let x = 0; x < stride; x++) {
          const left = x >= bpp ? curr[x - bpp] : 0;
          const up = prev[x];
          const upLeft = x >= bpp ? prev[x - bpp] : 0;
          curr[x] =
            (inflated[srcStart + x] + paethPredictor(left, up, upLeft)) & 0xff;
        }
        break;
      default:
        throw new Error(`Unsupported PNG scanline filter: ${filterType}`);
    }

    const dstRow = y * width * 4;
    if (colorType === 6) {
      curr.copy(rgba, dstRow);
    } else if (colorType === 2) {
      for (let x = 0; x < width; x++) {
        const s = x * 3;
        const d = dstRow + x * 4;
        const r = curr[s];
        const g = curr[s + 1];
        const b = curr[s + 2];
        rgba[d] = r;
        rgba[d + 1] = g;
        rgba[d + 2] = b;
        rgba[d + 3] = r === trnsR && g === trnsG && b === trnsB ? 0 : 255;
      }
    } else if (colorType === 4) {
      for (let x = 0; x < width; x++) {
        const s = x * 2;
        const d = dstRow + x * 4;
        const g = curr[s];
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = curr[s + 1];
      }
    } else if (colorType === 0) {
      for (let x = 0; x < width; x++) {
        const d = dstRow + x * 4;
        const g = curr[x];
        rgba[d] = g;
        rgba[d + 1] = g;
        rgba[d + 2] = g;
        rgba[d + 3] = g === trnsGray ? 0 : 255;
      }
    } else {
      const paletteEntries = palette.length / 3;
      for (let x = 0; x < width; x++) {
        const idx = curr[x];
        if (idx >= paletteEntries) {
          throw new Error(`PNG palette index out of range: ${idx}`);
        }
        const p = idx * 3;
        const d = dstRow + x * 4;
        rgba[d] = palette[p];
        rgba[d + 1] = palette[p + 1];
        rgba[d + 2] = palette[p + 2];
        rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
      }
    }

    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return { width, height, colorType, chunks, data: rgba };
}

/**
 * Encode tightly packed 8-bit RGBA bytes into a PNG buffer.
 */
export function encodePng(width, height, rgba) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > MAX_DIMENSION ||
    height > MAX_DIMENSION ||
    width * height > MAX_PIXELS
  ) {
    throw new Error(`Invalid PNG dimensions: ${width}x${height}`);
  }
  const stride = width * 4;
  if (rgba.length !== height * stride) {
    throw new Error(
      `Invalid RGBA buffer length: got ${rgba.length}, expected ${height * stride}`,
    );
  }

  const filtered = Buffer.allocUnsafe(height * (1 + stride));
  const candidates = Array.from({ length: 5 }, () =>
    Buffer.allocUnsafe(stride),
  );
  const emptyRow = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    const row = rgba.subarray(rowStart, rowStart + stride);
    const prev = y > 0 ? rgba.subarray(rowStart - stride, rowStart) : emptyRow;

    let bestFilter = 0;
    let bestScore = Infinity;

    for (let f = 0; f < 5; f++) {
      const out = candidates[f];
      let score = 0;
      for (let x = 0; x < stride; x++) {
        const val = row[x];
        let pred = 0;
        if (f === 1) {
          pred = x >= 4 ? row[x - 4] : 0;
        } else if (f === 2) {
          pred = prev[x];
        } else if (f === 3) {
          pred = ((x >= 4 ? row[x - 4] : 0) + prev[x]) >> 1;
        } else if (f === 4) {
          pred = paethPredictor(
            x >= 4 ? row[x - 4] : 0,
            prev[x],
            x >= 4 ? prev[x - 4] : 0,
          );
        }
        const diff = (val - pred) & 0xff;
        out[x] = diff;
        score += diff < 128 ? diff : 256 - diff;
      }
      if (score < bestScore) {
        bestScore = score;
        bestFilter = f;
      }
    }

    const dstStart = y * (1 + stride);
    filtered[dstStart] = bestFilter;
    candidates[bestFilter].copy(filtered, dstStart + 1);
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filter
  ihdr[12] = 0; // non-interlaced

  const idat = deflateSync(filtered, { level: 9 });
  return Buffer.concat([
    PNG_SIGNATURE,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", idat),
    makeChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Pure IEEE-754 arithmetic sin(pi * x) so resized pixels are identical across
// CPU architectures and V8 versions regardless of libm trig implementations.
function sinPi(x) {
  const n = Math.round(x);
  const u = Math.PI * (x - n);
  const u2 = u * u;
  let term = u;
  let sum = u;
  for (let k = 1; k <= 10; k++) {
    term = (-term * u2) / (2 * k * (2 * k + 1));
    sum += term;
  }
  return (n & 1) === 0 ? sum : -sum;
}

function lanczos3(x) {
  const ax = Math.abs(x);
  if (ax === 0) return 1;
  if (ax >= LANCZOS_RADIUS) return 0;
  const px = Math.PI * ax;
  return (
    (sinPi(ax) / px) * (sinPi(ax / LANCZOS_RADIUS) / (px / LANCZOS_RADIUS))
  );
}

function buildWeights(srcSize, dstSize, srcOrigin = 0, srcSpan = srcSize) {
  const scale = srcSpan / dstSize;
  const filterScale = scale > 1 ? scale : 1;
  const support = LANCZOS_RADIUS * filterScale;
  const table = new Array(dstSize);

  for (let dst = 0; dst < dstSize; dst++) {
    const center = srcOrigin + (dst + 0.5) * scale - 0.5;
    const left = Math.max(0, Math.ceil(center - support));
    const right = Math.min(srcSize - 1, Math.floor(center + support));
    const count = right - left + 1;
    const weights = new Float64Array(count);
    let sum = 0;
    for (let i = 0; i < count; i++) {
      const w = lanczos3((left + i - center) / filterScale);
      weights[i] = w;
      sum += w;
    }
    if (sum !== 0) {
      for (let i = 0; i < count; i++) weights[i] /= sum;
    }
    table[dst] = { left, weights };
  }
  return table;
}

function clampByte(value) {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

/**
 * Resize an 8-bit RGBA buffer using separable Lanczos3 in premultiplied alpha
 * space, center-cropping rectangular inputs to match sharp's default cover fit.
 */
export function resizeRgba(src, srcWidth, srcHeight, dstWidth, dstHeight) {
  if (
    !Number.isInteger(srcWidth) ||
    !Number.isInteger(srcHeight) ||
    !Number.isInteger(dstWidth) ||
    !Number.isInteger(dstHeight) ||
    srcWidth < 1 ||
    srcHeight < 1 ||
    dstWidth < 1 ||
    dstHeight < 1 ||
    srcWidth > MAX_DIMENSION ||
    srcHeight > MAX_DIMENSION ||
    dstWidth > MAX_DIMENSION ||
    dstHeight > MAX_DIMENSION ||
    srcWidth * srcHeight > MAX_PIXELS ||
    dstWidth * dstHeight > MAX_PIXELS
  ) {
    throw new Error(
      `Invalid resize dimensions: ${srcWidth}x${srcHeight} -> ${dstWidth}x${dstHeight}`,
    );
  }
  if (src.length !== srcWidth * srcHeight * 4) {
    throw new Error(
      `Invalid RGBA buffer length: got ${src.length}, expected ${srcWidth * srcHeight * 4}`,
    );
  }
  if (srcWidth === dstWidth && srcHeight === dstHeight) {
    return Buffer.from(src);
  }
  if (dstWidth * srcHeight > MAX_INTERMEDIATE_PIXELS) {
    throw new Error(
      `Resize intermediate buffer too large: ${dstWidth}x${srcHeight} exceeds ${MAX_INTERMEDIATE_PIXELS} pixels`,
    );
  }

  let spanX = srcWidth;
  let spanY = srcHeight;
  if (srcWidth * dstHeight > srcHeight * dstWidth) {
    spanX = (srcHeight * dstWidth) / dstHeight;
  } else if (srcWidth * dstHeight < srcHeight * dstWidth) {
    spanY = (srcWidth * dstHeight) / dstWidth;
  }
  const originX = (srcWidth - spanX) / 2;
  const originY = (srcHeight - spanY) / 2;
  const xTable = buildWeights(srcWidth, dstWidth, originX, spanX);
  const yTable = buildWeights(srcHeight, dstHeight, originY, spanY);

  // Horizontal pass into premultiplied float64 buffer (dstWidth x srcHeight x 4).
  const horiz = new Float64Array(dstWidth * srcHeight * 4);
  for (let y = 0; y < srcHeight; y++) {
    const srcRow = y * srcWidth * 4;
    const dstRow = y * dstWidth * 4;
    for (let x = 0; x < dstWidth; x++) {
      const { left, weights } = xTable[x];
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let i = 0; i < weights.length; i++) {
        const w = weights[i];
        const s = srcRow + (left + i) * 4;
        const sa = src[s + 3];
        const wa = (w * sa) / 255;
        r += src[s] * wa;
        g += src[s + 1] * wa;
        b += src[s + 2] * wa;
        a += sa * w;
      }
      const d = dstRow + x * 4;
      horiz[d] = r;
      horiz[d + 1] = g;
      horiz[d + 2] = b;
      horiz[d + 3] = a;
    }
  }

  // Vertical pass and unpremultiplication back into 8-bit RGBA.
  const out = Buffer.allocUnsafe(dstWidth * dstHeight * 4);
  for (let y = 0; y < dstHeight; y++) {
    const { left, weights } = yTable[y];
    const dstRow = y * dstWidth * 4;
    for (let x = 0; x < dstWidth; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let i = 0; i < weights.length; i++) {
        const w = weights[i];
        const s = ((left + i) * dstWidth + x) * 4;
        r += horiz[s] * w;
        g += horiz[s + 1] * w;
        b += horiz[s + 2] * w;
        a += horiz[s + 3] * w;
      }
      const d = dstRow + x * 4;
      const outA = clampByte(a);
      if (outA <= 0) {
        out[d] = 0;
        out[d + 1] = 0;
        out[d + 2] = 0;
        out[d + 3] = 0;
      } else {
        // Divide by unclamped filtered alpha so Lanczos ringing above 255 does
        // not distort constant-color edges when unpremultiplying.
        const invA = 255 / a;
        out[d] = clampByte(r * invA);
        out[d + 1] = clampByte(g * invA);
        out[d + 2] = clampByte(b * invA);
        out[d + 3] = outA;
      }
    }
  }

  return out;
}

/**
 * Pad an 8-bit RGBA image uniformly on all four sides with an opaque RGB border.
 */
export function extendRgba(src, srcWidth, srcHeight, inset, rgb) {
  if (
    !Number.isInteger(srcWidth) ||
    !Number.isInteger(srcHeight) ||
    srcWidth < 1 ||
    srcHeight < 1
  ) {
    throw new Error(`Invalid source dimensions: ${srcWidth}x${srcHeight}`);
  }
  if (!Number.isInteger(inset) || inset < 0) {
    throw new Error(`Invalid extend inset: ${inset}`);
  }
  if (src.length !== srcWidth * srcHeight * 4) {
    throw new Error(
      `Invalid RGBA buffer length: got ${src.length}, expected ${srcWidth * srcHeight * 4}`,
    );
  }
  if (rgb.length !== 3) {
    throw new Error(`Expected 3 RGB channels, got ${rgb.length}`);
  }

  const dstWidth = srcWidth + inset * 2;
  const dstHeight = srcHeight + inset * 2;
  if (
    dstWidth > MAX_DIMENSION ||
    dstHeight > MAX_DIMENSION ||
    dstWidth * dstHeight > MAX_PIXELS
  ) {
    throw new Error(`Invalid extended dimensions: ${dstWidth}x${dstHeight}`);
  }
  const out = Buffer.allocUnsafe(dstWidth * dstHeight * 4);
  const [r, g, b] = rgb;
  for (let i = 0; i < out.length; i += 4) {
    out[i] = r;
    out[i + 1] = g;
    out[i + 2] = b;
    out[i + 3] = 255;
  }
  const srcRowBytes = srcWidth * 4;
  const srcBuf = Buffer.isBuffer(src)
    ? src
    : Buffer.from(src.buffer, src.byteOffset, src.byteLength);
  for (let y = 0; y < srcHeight; y++) {
    const srcStart = y * srcRowBytes;
    const dstStart = ((y + inset) * dstWidth + inset) * 4;
    srcBuf.copy(out, dstStart, srcStart, srcStart + srcRowBytes);
  }
  return out;
}
