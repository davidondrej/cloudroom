import {
  createDebouncedCallbackScheduler,
  type EnvironmentChangeKind,
} from "@cloudroom/domain";

export interface BufferedEnvironmentChange {
  changeKinds: EnvironmentChangeKind[];
  environmentId: string;
}

interface BufferedEnvironmentInvalidatorConfig {
  debounceMs: number;
  flushChangedEnvironmentIds: (
    changedEnvironments: BufferedEnvironmentChange[],
  ) => void;
  maxWaitMs: number;
}

class EnvironmentInvalidationAccumulator {
  private readonly byEnvironment = new Map<
    string,
    Set<EnvironmentChangeKind>
  >();
  private readonly scheduler: ReturnType<
    typeof createDebouncedCallbackScheduler
  >;

  constructor(private readonly config: BufferedEnvironmentInvalidatorConfig) {
    this.scheduler = createDebouncedCallbackScheduler({
      debounceMs: config.debounceMs,
      maxWaitMs: config.maxWaitMs,
      onFlush: () => this.flush(),
    });
  }

  markChanged(
    environmentId: string,
    changeKinds: readonly EnvironmentChangeKind[],
  ): void {
    const existing = this.byEnvironment.get(environmentId);
    const target = existing ?? new Set<EnvironmentChangeKind>();
    if (!existing) {
      this.byEnvironment.set(environmentId, target);
    }
    for (const kind of changeKinds) {
      target.add(kind);
    }
    this.scheduler.schedule();
  }

  dispose(): void {
    this.scheduler.dispose();
    this.byEnvironment.clear();
  }

  private flush(): void {
    if (this.byEnvironment.size === 0) {
      return;
    }
    const payload = Array.from(this.byEnvironment, ([id, kinds]) => ({
      changeKinds: Array.from(kinds),
      environmentId: id,
    }));
    this.byEnvironment.clear();
    this.config.flushChangedEnvironmentIds(payload);
  }
}

export function createBufferedEnvironmentInvalidator(
  config: BufferedEnvironmentInvalidatorConfig,
): {
  dispose: () => void;
  markChanged: (
    environmentId: string,
    changeKinds: readonly EnvironmentChangeKind[],
  ) => void;
} {
  const accumulator = new EnvironmentInvalidationAccumulator(config);
  return {
    dispose: () => accumulator.dispose(),
    markChanged: (environmentId, changeKinds) =>
      accumulator.markChanged(environmentId, changeKinds),
  };
}
