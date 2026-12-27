import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGED_BRIDGE_WORKER = "room-provider-bridge-worker.mjs";
const WORKER_SPECIFIER =
  "@cloudroom/provider-bridge-protocol/bridge-worker-entry";

export function resolveBridgeWorkerProcessArgs(args: {
  bridgeBundleDir?: string;
}): string[] {
  if (args.bridgeBundleDir) {
    return [resolve(args.bridgeBundleDir, PACKAGED_BRIDGE_WORKER)];
  }
  const resolvedEntry = fileURLToPath(import.meta.resolve(WORKER_SPECIFIER));
  if (!resolvedEntry.endsWith(".ts")) {
    return [resolvedEntry];
  }
  return [
    "--conditions=source",
    "--import",
    import.meta.resolve("tsx"),
    resolvedEntry,
  ];
}
