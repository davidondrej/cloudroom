/** Listeners grouped by key. They may unsubscribe while being called. */
export function createKeyedListeners<Key>() {
  const listeners = new Map<Key, Set<() => void>>();
  const notify = (key: Key): void => {
    for (const listener of [...(listeners.get(key) ?? [])]) listener();
  };
  return {
    notify,
    notifyAll(): void {
      for (const key of listeners.keys()) notify(key);
    },
    subscribe(key: Key, listener: () => void): () => void {
      const group = listeners.get(key) ?? new Set();
      listeners.set(key, group.add(listener));
      return () => {
        group.delete(listener);
        if (group.size === 0 && listeners.get(key) === group) {
          listeners.delete(key);
        }
      };
    },
  };
}
