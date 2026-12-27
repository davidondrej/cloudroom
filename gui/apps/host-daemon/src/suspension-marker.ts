import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const MACHINE_SUSPENSION_MARKER = "machine-suspended";

function markerFilePath(dataDir: string): string {
  return join(dataDir, MACHINE_SUSPENSION_MARKER);
}

export async function hasMachineSuspensionMarker(
  dataDir: string,
): Promise<boolean> {
  try {
    await access(markerFilePath(dataDir));
    return true;
  } catch {
    return false;
  }
}

export async function writeMachineSuspensionMarker(
  dataDir: string,
): Promise<void> {
  await writeFile(markerFilePath(dataDir), "", { mode: 0o600 });
}
