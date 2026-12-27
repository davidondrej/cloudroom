interface AssetEncodingSlot {
  readonly hash: string;
  readonly byEncoding: Map<string, Promise<Buffer>>;
}

export interface AppAssetCompressionCache {
  getOrCreate(args: {
    assetKey: string;
    compress: () => Promise<Buffer>;
    encoding: string;
    hash: string;
  }): Promise<Buffer>;
}

export function createAppAssetCompressionCache(
  maxEntries: number,
): AppAssetCompressionCache {
  const slots = new Map<string, AssetEncodingSlot>();

  const touchSlot = (assetKey: string, hash: string): AssetEncodingSlot => {
    const existing = slots.get(assetKey);
    const slot: AssetEncodingSlot =
      existing && existing.hash === hash
        ? existing
        : { hash, byEncoding: new Map() };
    slots.delete(assetKey);
    slots.set(assetKey, slot);
    return slot;
  };

  const evictOverflow = (): void => {
    while (slots.size > maxEntries) {
      const oldest = slots.keys().next();
      if (oldest.done) break;
      slots.delete(oldest.value);
    }
  };

  return {
    getOrCreate({ assetKey, compress, encoding, hash }) {
      const slot = touchSlot(assetKey, hash);
      const hit = slot.byEncoding.get(encoding);
      if (hit !== undefined) return hit;

      const task = Promise.resolve()
        .then(() => compress())
        .catch((err: unknown) => {
          if (slot.byEncoding.get(encoding) === task) {
            slot.byEncoding.delete(encoding);
          }
          throw err;
        });

      slot.byEncoding.set(encoding, task);
      evictOverflow();
      return task;
    },
  };
}
