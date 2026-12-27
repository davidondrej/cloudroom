import { rmSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface RunningPidRequest {
  pidPath: string;
  serviceName: string;
}

export interface WritePidFileRequest {
  pid: number;
  pidPath: string;
}

const errCode = (err: unknown): string | undefined =>
  err instanceof Error && "code" in err
    ? String((err as NodeJS.ErrnoException).code)
    : undefined;

export async function readRunningPid({
  pidPath,
  serviceName,
}: RunningPidRequest): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(pidPath, "utf8");
  } catch (err) {
    if (errCode(err) === "ENOENT") {
      throw new Error(
        `No running ${serviceName} dev supervisor found at ${pidPath}`,
      );
    }
    throw err;
  }

  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) {
    rmSync(pidPath, { force: true });
    throw new Error(`Invalid PID file for ${serviceName}: ${pidPath}`);
  }

  try {
    process.kill(pid, 0);
  } catch (err) {
    if (errCode(err) === "ESRCH") {
      await rm(pidPath, { force: true });
      throw new Error(`Stale PID file for ${serviceName}: ${pidPath}`);
    }
    throw err;
  }

  return pid;
}

export function removePidFileSync(pidPath: string): void {
  rmSync(pidPath, { force: true });
}

export async function writePidFile({
  pid,
  pidPath,
}: WritePidFileRequest): Promise<void> {
  await mkdir(dirname(pidPath), { recursive: true });
  await writeFile(pidPath, `${pid}\n`, "utf8");
}
