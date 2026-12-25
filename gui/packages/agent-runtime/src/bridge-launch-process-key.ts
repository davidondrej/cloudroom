import { createHash, type Hash } from "node:crypto";
import type { AgentRuntimeBridgeLaunch } from "./types.js";

function feedCanonicalJson(hash: Hash, value: unknown): void {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    hash.update(JSON.stringify(value));
    return;
  }
  if (Array.isArray(value)) {
    hash.update("[");
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) hash.update(",");
      feedCanonicalJson(hash, value[i]);
    }
    hash.update("]");
    return;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort((a, b) => a.localeCompare(b));
    hash.update("{");
    for (let i = 0; i < keys.length; i += 1) {
      if (i > 0) hash.update(",");
      const key = keys[i]!;
      hash.update(JSON.stringify(key));
      hash.update(":");
      feedCanonicalJson(hash, (value as Record<string, unknown>)[key]);
    }
    hash.update("}");
    return;
  }
  throw new Error(`Cannot fingerprint value of type ${typeof value}.`);
}

type BridgeLaunchFingerprintSource = Pick<
  AgentRuntimeBridgeLaunch,
  "capabilities" | "providerOptions"
> & {
  source: Pick<AgentRuntimeBridgeLaunch["source"], "digest">;
};

export function bridgeLaunchProcessKey(
  launch: BridgeLaunchFingerprintSource,
): string {
  const hasher = createHash("sha256");
  feedCanonicalJson(hasher, {
    capabilities: launch.capabilities,
    providerOptions: launch.providerOptions,
  });
  const configHash = hasher.digest("hex").slice(0, 16);
  const artifactPrefix = launch.source.digest.slice(0, 16);
  return `${artifactPrefix}.${configHash}`;
}
