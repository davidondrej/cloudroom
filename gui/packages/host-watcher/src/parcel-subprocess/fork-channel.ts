import { type ChildProcess, fork } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeModeExecPath } from "@cloudroom/process-utils";
import type { ChildToParentMessage, ParentToChildMessage } from "./messages.js";
import type { ChildChannel } from "./parcel-watcher-proxy.js";

function resolveChildEntry(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    "room-parcel-watcher-child.mjs",
    "parcel-child-entry.js",
    "parcel-child-entry.ts",
  ];
  for (const candidate of candidates) {
    const candidatePath = join(moduleDir, candidate);
    if (existsSync(candidatePath)) {
      return candidatePath;
    }
  }
  throw new Error(
    `Watcher child entry not found in ${moduleDir} (looked for ${candidates.join(", ")})`,
  );
}

export function createChildChannel(child: ChildProcess): ChildChannel {
  const exitListeners = new Set<(error?: Error) => void>();
  let gone = false;

  function markGone(error?: Error): void {
    if (gone) {
      return;
    }
    gone = true;
    for (const listener of exitListeners) {
      listener(error);
    }
  }

  function abandon(): void {
    if (gone) {
      return;
    }
    child.kill("SIGKILL");
    markGone();
  }

  child.on("error", (error) => markGone(error));
  child.on("exit", () => markGone());

  return {
    send(message: ParentToChildMessage) {
      if (gone || !child.connected) {
        return;
      }
      try {
        child.send(message, (error) => {
          if (error) {
            abandon();
          }
        });
      } catch {
        abandon();
      }
    },
    onMessage(listener) {
      child.on("message", (message) => {
        listener(message as ChildToParentMessage);
      });
    },
    onExit(listener) {
      exitListeners.add(listener);
    },
    kill() {
      child.kill("SIGKILL");
    },
  };
}

export function createForkChannel(): ChildChannel {
  return createChildChannel(
    fork(resolveChildEntry(), [], {
      execPath: nodeModeExecPath(),
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    }),
  );
}
