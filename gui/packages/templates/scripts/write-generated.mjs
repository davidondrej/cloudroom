import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

export async function writeGeneratedFile(targetPath, content) {
  let prev = null;
  try {
    prev = await readFile(targetPath, "utf8");
  } catch (err) {
    if (!err || typeof err !== "object" || err.code !== "ENOENT") throw err;
  }
  if (prev === content) return false;

  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const stage = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    await writeFile(stage, content, "utf8");
    await rename(stage, targetPath);
    return true;
  } catch (err) {
    await unlink(stage).catch((e) => {
      if (!e || e.code !== "ENOENT") throw e;
    });
    throw err;
  }
}
