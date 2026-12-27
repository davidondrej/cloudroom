import type { AppDeps } from "../../types.js";
import { resolveHostEnvironment } from "./host-environment.js";

type EnvSyncDeps = Pick<AppDeps, "db" | "hub"> & {
  config: Pick<AppDeps["config"], "dataDir">;
  logger: Pick<AppDeps["logger"], "warn">;
};

export class HostEnvironmentSync {
  private counter = 0;
  private readonly activeTokenByHost = new Map<string, symbol>();

  constructor(private readonly deps: EnvSyncDeps) {
    this.deps.hub.onChangedMessage((msg) => {
      for (const hostId of this.targetsForEvent(msg)) {
        void this.pushHostSnapshot(hostId);
      }
    });
  }

  async snapshot(hostId: string) {
    const revision = ++this.counter;
    const entries = await resolveHostEnvironment(this.deps, {
      hostId,
      projectId: null,
    });
    return { entries, revision };
  }

  private targetsForEvent(msg: {
    changes: readonly string[];
    entity: string;
    id?: string | undefined;
  }): string[] {
    if (msg.entity === "system" && msg.changes.includes("config-changed")) {
      return this.deps.hub.listConnectedHostIds();
    }
    if (
      msg.entity === "host" &&
      msg.id !== undefined &&
      msg.changes.includes("host-connected")
    ) {
      return [msg.id];
    }
    return [];
  }

  private async pushHostSnapshot(hostId: string): Promise<void> {
    const token = Symbol(hostId);
    this.activeTokenByHost.set(hostId, token);
    try {
      const environment = await this.snapshot(hostId);
      if (this.activeTokenByHost.get(hostId) !== token) {
        return;
      }
      this.activeTokenByHost.delete(hostId);
      this.deps.hub.sendDaemonMessage(hostId, {
        type: "machine-environment.replace",
        environment,
      });
    } catch {
      if (this.activeTokenByHost.get(hostId) === token) {
        this.activeTokenByHost.delete(hostId);
      }
      this.deps.logger.warn(
        { hostId },
        "Failed to synchronize machine environment",
      );
    }
  }
}
