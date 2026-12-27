import type { Atom } from "jotai/vanilla";

export function atomFamily<Key, Value extends Atom<unknown>>(
  create: (key: Key) => Value,
  equals?: (stored: Key, requested: Key) => boolean,
) {
  type Entry = { key: Key; atom: Value; createdAt: number };
  type Event = { type: "CREATE" | "REMOVE"; param: Key; atom: Value };
  type ShouldRemove = (createdAt: number, key: Key) => boolean;
  const entries = new Map<Key, Entry>();
  const listeners = new Set<(event: Event) => void>();
  let shouldRemove: ShouldRemove | null = null;

  function find(key: Key) {
    if (!equals) return entries.get(key);
    for (const entry of entries.values()) {
      if (equals(entry.key, key)) return entry;
    }
  }

  function notify(type: Event["type"], entry: Entry) {
    for (const listener of listeners) {
      listener({ type, param: entry.key, atom: entry.atom });
    }
  }

  function discard(entry: Entry) {
    entries.delete(entry.key);
    notify("REMOVE", entry);
  }

  function family(key: Key): Value {
    const cached = find(key);
    if (cached) {
      if (!shouldRemove?.(cached.createdAt, key)) return cached.atom;
      family.remove(key);
    }
    const entry = { key, atom: create(key), createdAt: Date.now() };
    entries.set(key, entry);
    notify("CREATE", entry);
    return entry.atom;
  }

  family.getParams = (): Iterable<Key> => entries.keys();
  family.remove = (key: Key) => {
    const entry = find(key);
    if (entry) discard(entry);
  };
  family.setShouldRemove = (predicate: ShouldRemove | null) => {
    shouldRemove = predicate;
    if (!shouldRemove) return;
    for (const entry of entries.values()) {
      if (shouldRemove(entry.createdAt, entry.key)) discard(entry);
    }
  };
  family.unstable_listen = (listener: (event: Event) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return family;
}
