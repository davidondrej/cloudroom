const DEBOUNCE_WINDOW_MS = 300;
const SKIP_SEGMENTS = new Set(["dist", "node_modules"]);

export function isIgnoredPluginDevPath(relPath: string): boolean {
  return relPath
    .split(/[\\/]/)
    .some(
      (seg) => SKIP_SEGMENTS.has(seg) || (seg.startsWith(".") && seg !== "."),
    );
}

export interface PluginDevLoopTargets {
  hasApp: boolean;
  hasHost: boolean;
}

const msgOf = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

export function createPluginDevLoop(deps: {
  pluginId: string;
  targets: () => Promise<PluginDevLoopTargets>;
  buildApp: () => Promise<void>;
  buildHost: () => Promise<void>;
  reloadPlugin: () => Promise<void>;
  log: (line: string) => void;
}) {
  const dirty = new Set<string>();
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let chain = Promise.resolve();

  const runBuild = async (files: readonly string[]) => {
    if (closed) return;
    const notes = [
      `${files.length} file${files.length === 1 ? "" : "s"} changed`,
    ];

    let targets: PluginDevLoopTargets;
    try {
      targets = await deps.targets();
    } catch (err) {
      deps.log(
        `${notes[0]} · manifest read failed: ${msgOf(err)} — fix and save to retry`,
      );
      return;
    }

    const steps: Array<[boolean, string, string, () => Promise<void>]> = [
      [targets.hasApp, "rebuilt app", "build failed", deps.buildApp],
      [targets.hasHost, "rebuilt host", "host build failed", deps.buildHost],
    ];

    for (const [enabled, okVerb, errLabel, fn] of steps) {
      if (!enabled) continue;
      const t0 = Date.now();
      try {
        await fn();
        notes.push(
          `${okVerb} in ${Math.max(0, Math.round(Date.now() - t0))}ms`,
        );
      } catch (err) {
        notes.push(`${errLabel}: ${msgOf(err)}`);
        deps.log(`${notes.join(" · ")} — fix and save to retry`);
        return;
      }
    }

    try {
      await deps.reloadPlugin();
      notes.push(`reloaded ${deps.pluginId}`);
    } catch (err) {
      notes.push(`reload failed: ${msgOf(err)}`);
    }
    deps.log(notes.join(" · "));
  };

  const trigger = () => {
    debounce = null;
    if (dirty.size === 0) return;
    const batch = [...dirty];
    dirty.clear();
    chain = chain.then(() => runBuild(batch));
  };

  return {
    handleChange(relPath: string) {
      if (closed || isIgnoredPluginDevPath(relPath)) return;
      dirty.add(relPath);
      if (debounce !== null) clearTimeout(debounce);
      debounce = setTimeout(trigger, DEBOUNCE_WINDOW_MS);
    },
    settled: () => chain,
    dispose() {
      closed = true;
      if (debounce !== null) clearTimeout(debounce);
      debounce = null;
      dirty.clear();
    },
  };
}
