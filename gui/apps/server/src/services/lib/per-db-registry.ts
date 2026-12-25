export function perDbRegistry<T>(
  registry: WeakMap<object, Map<string, T>>,
  db: object,
): Map<string, T> {
  const existing = registry.get(db);
  if (existing !== undefined) {
    return existing;
  }
  const created = new Map<string, T>();
  registry.set(db, created);
  return created;
}
