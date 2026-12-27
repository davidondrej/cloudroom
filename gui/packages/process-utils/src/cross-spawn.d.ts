declare module "cross-spawn" {
  import type * as childProcess from "node:child_process";

  function spawn(
    command: string,
    options: childProcess.SpawnOptions,
  ): childProcess.ChildProcess;
  function spawn(
    command: string,
    args?: readonly string[],
    options?: childProcess.SpawnOptions,
  ): childProcess.ChildProcess;

  namespace spawn {
    const spawn: typeof childProcess.spawn;
    const sync: typeof childProcess.spawnSync;
  }

  export = spawn;
}

declare module "cross-spawn/lib/parse.js" {
  import type { SpawnOptions } from "node:child_process";

  export default function parse(
    command: string,
    args: string[],
    options: SpawnOptions,
  ): {
    command: string;
    args: string[];
    options: SpawnOptions;
    file?: string;
  };
}
