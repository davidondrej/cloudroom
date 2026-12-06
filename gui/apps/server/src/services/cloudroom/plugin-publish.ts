import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { ApiError } from "../../errors.js";
import { runInstallCommand } from "../plugins/install-sources.js";

/** A plugin folder as an npm package tarball for `room-cli plugin publish` (docs/scopes/plugins.md): the files npm would
 *  pack, so the author's .gitignore or .npmignore still keeps secrets out, plus the built dist/, which a scaffolded
 *  plugin gitignores but an install needs. Same folder, same bytes: no timestamps. */
export async function packPlugin(rootDir: string): Promise<Buffer> {
  const listed = JSON.parse(await runInstallCommand("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", rootDir], { maxStdoutBytes: 8 * 1024 * 1024 })) as { files: { path: string }[] }[];
  const dist = await readdir(join(rootDir, "dist"), { recursive: true, withFileTypes: true }).catch(() => []);
  const built = dist.filter(entry => entry.isFile()).map(entry => relative(rootDir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  const blocks: Buffer[] = [];
  for (const path of [...new Set([...(listed[0]?.files ?? []).map(file => file.path), ...built])].sort()) {
    // A tar header holds 100 bytes of name, with up to 155 more before a "/" in its prefix field.
    const full = `package/${path}`, cut = Buffer.byteLength(full) > 100 ? full.indexOf("/", full.length - 101) : -1;
    const name = full.slice(cut + 1), prefix = full.slice(0, Math.max(cut, 0));
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) throw new ApiError(400, "cloud_plugins", `This file's path is too long to publish: ${path}`);
    const data = await readFile(join(rootDir, path)), header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(`0000644\0${"0000000\0".repeat(2)}${data.length.toString(8).padStart(11, "0")}\0${"0".repeat(11)}\0${" ".repeat(8)}0`, 100);
    header.write("ustar\x0000", 257);
    header.write(prefix, 345);
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
