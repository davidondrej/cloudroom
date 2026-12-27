import { join } from "node:path";
import { safePluginSegment } from "@cloudroom/process-utils";
import type { HostDaemonLogger } from "./logger.js";
import { ensureCachedNodeArtifact } from "./node-artifact-cache.js";

const CACHE_SUBDIR = "plugin-host-artifacts";
const CURRENT_BUNDLE_FILE = "host.mjs";
const OBSOLETE_BUNDLE_FILES = ["host.js"] as const;

export type FetchPluginHostArtifact = (request: {
  pluginId: string;
  digest: string;
  expectedByteLength: number;
}) => Promise<Uint8Array>;

export interface EnsureCachedPluginHostArtifactArgs {
  readonly dataDir: string;
  readonly pluginId: string;
  readonly digest: string;
  readonly byteLength: number;
  readonly fetchArtifact: FetchPluginHostArtifact;
  readonly logger: Pick<HostDaemonLogger, "debug" | "warn">;
}

export async function ensureCachedPluginHostArtifact(
  args: EnsureCachedPluginHostArtifactArgs,
): Promise<string> {
  const cacheDir = join(
    args.dataDir,
    CACHE_SUBDIR,
    safePluginSegment(args.pluginId),
  );
  return ensureCachedNodeArtifact({
    cacheDir,
    digest: args.digest,
    byteLength: args.byteLength,
    fileName: CURRENT_BUNDLE_FILE,
    legacyFileNames: OBSOLETE_BUNDLE_FILES,
    fetchArtifact: ({ digest, byteLength }) =>
      args.fetchArtifact({
        pluginId: args.pluginId,
        digest,
        expectedByteLength: byteLength,
      }),
    logger: args.logger,
  });
}
