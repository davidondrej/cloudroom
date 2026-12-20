import type {
  EnvironmentChangeKind,
  HostChangeKind,
  ProjectChangeKind,
  SystemChangeKind,
} from "@cloudroom/domain";

export interface DeferredNonThreadReplayHandlers {
  onEnvironment: (
    environmentId: string,
    changeKinds: EnvironmentChangeKind[],
  ) => void;
  onHost: (changeKinds: ReadonlySet<HostChangeKind>) => void;
  onProject: (
    projectId: string | undefined,
    changeKinds: ReadonlySet<ProjectChangeKind>,
  ) => void;
  onSystem: (changeKinds: ReadonlySet<SystemChangeKind>) => void;
}

export interface DeferredEntityQueue {
  clear: () => void;
  deferEnvironment: (
    environmentId: string,
    kinds: readonly EnvironmentChangeKind[],
  ) => void;
  deferHost: (kinds: readonly HostChangeKind[]) => void;
  deferProject: (
    projectId: string | undefined,
    kinds: readonly ProjectChangeKind[],
  ) => void;
  deferSystem: (kinds: readonly SystemChangeKind[]) => void;
  drainTo: (handlers: DeferredNonThreadReplayHandlers) => void;
}

function addAllToSet<T>(target: Set<T>, values: readonly T[]): void {
  for (const value of values) {
    target.add(value);
  }
}

function addAllToMapBucket<K, V>(
  map: Map<K, Set<V>>,
  key: K,
  values: readonly V[],
): void {
  let bucket = map.get(key);
  if (!bucket) {
    bucket = new Set<V>();
    map.set(key, bucket);
  }
  addAllToSet(bucket, values);
}

export function createDeferredEntityQueue(): DeferredEntityQueue {
  const environments = new Map<string, Set<EnvironmentChangeKind>>();
  const hosts = new Set<HostChangeKind>();
  const projects = new Map<string | undefined, Set<ProjectChangeKind>>();
  const systems = new Set<SystemChangeKind>();

  const clear = (): void => {
    environments.clear();
    hosts.clear();
    projects.clear();
    systems.clear();
  };

  return {
    clear,
    deferEnvironment(environmentId, kinds) {
      addAllToMapBucket(environments, environmentId, kinds);
    },
    deferHost(kinds) {
      addAllToSet(hosts, kinds);
    },
    deferProject(projectId, kinds) {
      addAllToMapBucket(projects, projectId, kinds);
    },
    deferSystem(kinds) {
      addAllToSet(systems, kinds);
    },
    drainTo(handlers) {
      if (
        environments.size === 0 &&
        hosts.size === 0 &&
        projects.size === 0 &&
        systems.size === 0
      ) {
        return;
      }
      for (const [envId, kinds] of environments) {
        handlers.onEnvironment(envId, Array.from(kinds));
      }
      if (hosts.size > 0) {
        handlers.onHost(hosts);
      }
      for (const [projId, kinds] of projects) {
        handlers.onProject(projId, kinds);
      }
      if (systems.size > 0) {
        handlers.onSystem(systems);
      }
      clear();
    },
  };
}
