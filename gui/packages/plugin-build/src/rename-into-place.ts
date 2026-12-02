import { rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WIN_RETRIES = 200;
const WIN_RETRY_MS = 10;
const WIN_LOCK_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

export async function renameIntoPlace(src: string, dst: string): Promise<void> {
  for (let tries = 1; ; tries += 1) {
    try {
      await rename(src, dst);
      return;
    } catch (err) {
      const code =
        err instanceof Error && "code" in err && typeof err.code === "string"
          ? err.code
          : null;
      if (
        process.platform !== "win32" ||
        tries >= MAX_WIN_RETRIES ||
        !code ||
        !WIN_LOCK_CODES.has(code)
      ) {
        throw err;
      }
      await sleep(WIN_RETRY_MS);
    }
  }
}
