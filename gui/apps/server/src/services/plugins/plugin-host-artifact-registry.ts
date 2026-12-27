import type { PluginHostArtifactSnapshot } from "./plugin-service-internal.js";

export class PluginHostArtifactRegistry {
  readonly #snapshots = new Map<string, PluginHostArtifactSnapshot>();

  get(pluginId: string): PluginHostArtifactSnapshot | undefined {
    return this.#snapshots.get(pluginId);
  }

  set(pluginId: string, artifact: PluginHostArtifactSnapshot): void {
    this.#snapshots.set(pluginId, artifact);
  }

  delete(pluginId: string): void {
    this.#snapshots.delete(pluginId);
  }

  entries(): IterableIterator<[string, PluginHostArtifactSnapshot]> {
    return this.#snapshots.entries();
  }
}
