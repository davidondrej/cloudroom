import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = fileURLToPath(
  new URL("../../../../", import.meta.url),
).replace(/[\\/]$/, "");

export function runMainIfEntrypoint(
  moduleUrl: string,
  entry: () => Promise<void>,
): void {
  const invoked = process.argv[1];
  if (!invoked || resolve(invoked) !== fileURLToPath(moduleUrl)) return;

  entry().catch((err) => {
    process.stderr.write(
      `${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exitCode = 1;
  });
}
