export function weakMapGetOrCreate<K extends object, V>(
  registry: WeakMap<K, V>,
  key: K,
  create: () => V,
): V {
  const existing = registry.get(key);
  if (existing !== undefined) {
    return existing;
  }
  const created = create();
  registry.set(key, created);
  return created;
}

export function perDbRegistry<K extends object, T>(
  registry: WeakMap<K, Map<string, T>>,
  db: K,
): Map<string, T> {
  return weakMapGetOrCreate(registry, db, () => new Map<string, T>());
}
