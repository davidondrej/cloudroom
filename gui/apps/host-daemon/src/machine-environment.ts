import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import { operationEnvironment } from "./operation-environment.js";

function applyEnvValue(
  target: Record<string, string | undefined>,
  key: string,
  nextValue: string | undefined,
): void {
  if (nextValue === undefined) {
    delete target[key];
  } else {
    target[key] = nextValue;
  }
}

export class MachineEnvironment {
  private readonly baselineProcessEnv: NodeJS.ProcessEnv;
  private readonly baselineShellEnv: NodeJS.ProcessEnv;
  private readonly trackedKeys = new Set<string>();
  private contributedValues: NodeJS.ProcessEnv = {};

  constructor(
    private readonly liveProcessEnv: NodeJS.ProcessEnv,
    initialShellEnv: NodeJS.ProcessEnv,
  ) {
    this.baselineProcessEnv = { ...liveProcessEnv };
    this.baselineShellEnv = { ...initialShellEnv };
  }

  replace(entries: readonly HostDaemonContributedEnvEntry[]): void {
    const merged = operationEnvironment(entries, this.baselineProcessEnv);
    const nextValues: NodeJS.ProcessEnv = {};
    for (const entry of entries) {
      this.trackedKeys.add(entry.name);
      nextValues[entry.name] = merged[entry.name];
    }
    this.contributedValues = nextValues;

    for (const key of this.trackedKeys) {
      const effective =
        this.contributedValues[key] ?? this.baselineProcessEnv[key];
      applyEnvValue(this.liveProcessEnv, key, effective);
    }
  }

  shellEnvironment(
    currentShell: Record<string, string>,
  ): Record<string, string> {
    const output: Record<string, string> = { ...currentShell };
    for (const key of this.trackedKeys) {
      const effective =
        this.contributedValues[key] ?? this.baselineShellEnv[key];
      applyEnvValue(output, key, effective);
    }
    return output;
  }
}
