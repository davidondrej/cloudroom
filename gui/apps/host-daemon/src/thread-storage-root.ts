import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const THREAD_STORAGE_DIR_NAME = "thread-storage";

export function threadStorageRootPath(dataDir: string): string {
  return join(dataDir, THREAD_STORAGE_DIR_NAME);
}

export async function ensureThreadStorageRoot(
  dataDir: string,
): Promise<string> {
  const dirPath = threadStorageRootPath(dataDir);
  await mkdir(dirPath, { recursive: true });
  return dirPath;
}
