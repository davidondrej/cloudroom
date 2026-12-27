import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePng, encodePng, extendRgba, resizeRgba } from "./png.mjs";

const ALLOWED_ICON_CHUNKS = new Set(["IHDR", "IDAT", "IEND"]);
const colors = {
  default: "#BFFF00",
  red: "#e5484d",
  orange: "#f76b15",
  yellow: "#ffba18",
  green: "#30a46c",
  teal: "#12a594",
  blue: "#0090ff",
  purple: "#8e4ec6",
  pink: "#d6409f",
};

function parseHex(color) {
  return [1, 3, 5].map((index) =>
    Number.parseInt(color.slice(index, index + 2), 16),
  );
}

async function readExisting(target) {
  return readFile(target).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

// Compare decoded RGBA pixels and require pure IHDR/IDAT/IEND 8-bit RGBA PNGs.
// This keeps --check and build deterministic across Node/zlib versions while
// catching any extra rendering metadata chunks (gAMA, sRGB, iCCP, etc.).
export function isMatchingIconPng(existing, width, height, rgba) {
  try {
    const decoded = decodePng(existing);
    return (
      decoded.width === width &&
      decoded.height === height &&
      decoded.colorType === 6 &&
      decoded.chunks.every((type) => ALLOWED_ICON_CHUNKS.has(type)) &&
      decoded.data.equals(rgba)
    );
  } catch {
    return false;
  }
}

function imagePixels(sourceData, color, monochrome = false) {
  const pixels = Buffer.from(sourceData);
  const rgb = parseHex(color);
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = pixels.subarray(i, i + 3);
    if (monochrome) {
      pixels[i + 3] = Math.round(
        pixels[i + 3] * Math.max(0, 1 - Math.max(r, g, b) / 160),
      );
      pixels.set(rgb, i);
    } else if (g > r && r > b + 60) {
      pixels.set(rgb, i);
    }
  }
  return pixels;
}

export async function syncPwaIcons({ logoPath, publicDir, checkOnly = false }) {
  const source = decodePng(await readFile(logoPath));
  const mismatches = [];

  async function writeOrCheckFile(name, content) {
    const target = join(publicDir, name);
    const existing = await readExisting(target);
    if (existing?.equals(content)) return;
    if (checkOnly) {
      mismatches.push(name);
      return;
    }
    await writeFile(target, content);
  }

  async function writeOrCheckPng(name, width, height, rgba) {
    const target = join(publicDir, name);
    const existing = await readExisting(target);
    if (existing && isMatchingIconPng(existing, width, height, rgba)) return;
    if (checkOnly) {
      mismatches.push(name);
      return;
    }
    await writeFile(target, encodePng(width, height, rgba));
  }

  const baseManifest = JSON.parse(
    await readFile(join(publicDir, "manifest.webmanifest"), "utf8"),
  );
  for (const [color, hex] of Object.entries(colors)) {
    const suffix = color === "default" ? "" : `-${color}`;
    const pixels =
      color === "default" ? source.data : imagePixels(source.data, hex);
    const rgb = parseHex(hex);
    for (const size of [192, 512]) {
      await writeOrCheckPng(
        `icon-${size}${suffix}.png`,
        size,
        size,
        resizeRgba(pixels, source.width, source.height, size, size),
      );
      const inset = Math.round(size * 0.14);
      const inner = size - inset * 2;
      await writeOrCheckPng(
        `icon-${size}-maskable${suffix}.png`,
        size,
        size,
        extendRgba(
          resizeRgba(pixels, source.width, source.height, inner, inner),
          inner,
          inner,
          inset,
          rgb,
        ),
      );
    }
    await writeOrCheckPng(
      `apple-touch-icon${suffix}.png`,
      180,
      180,
      resizeRgba(pixels, source.width, source.height, 180, 180),
    );
    if (suffix) {
      await writeOrCheckFile(
        `manifest${suffix}.webmanifest`,
        Buffer.from(
          `${JSON.stringify(
            {
              ...baseManifest,
              icons: baseManifest.icons.map((icon) =>
                icon.purpose === "monochrome"
                  ? icon
                  : {
                      ...icon,
                      src: icon.src.replace(/\.png(?=\?|$)/u, `${suffix}.png`),
                    },
              ),
            },
            null,
            2,
          )}\n`,
        ),
      );
    }
  }

  for (const size of [192, 512]) {
    await writeOrCheckPng(
      `icon-monochrome-${size}.png`,
      size,
      size,
      resizeRgba(
        imagePixels(source.data, "#ffffff", true),
        source.width,
        source.height,
        size,
        size,
      ),
    );
  }
  for (const [suffix, color] of [
    ["", "#151515"],
    ["-dark", "#f8f4e2"],
    ["-dev", "#626262"],
  ]) {
    for (const size of [16, 32]) {
      await writeOrCheckPng(
        `favicon-${size}x${size}${suffix}.png`,
        size,
        size,
        resizeRgba(
          imagePixels(source.data, color, true),
          source.width,
          source.height,
          size,
          size,
        ),
      );
    }
  }

  return mismatches;
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  const appDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const mismatches = await syncPwaIcons({
    logoPath: join(appDir, "../../assets/room-logo.png"),
    publicDir: join(appDir, "public"),
    checkOnly: process.argv.includes("--check"),
  });
  if (mismatches.length) {
    console.error(
      `Generated Cloudroom icons are out of date:\n${mismatches.join("\n")}\nRun pnpm --filter @cloudroom/app generate:pwa-icons.`,
    );
    process.exitCode = 1;
  }
}
