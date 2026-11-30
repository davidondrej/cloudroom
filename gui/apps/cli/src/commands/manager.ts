import { Command } from "commander";
import { action, CliExitError } from "../action.js";

const RETIRED_NOTICE =
  "Manager threads were replaced by parent threads. Use `room-cli thread spawn --parent-thread <id>` to delegate work, `room-cli thread list --parent-thread <id>` to list child threads, and `room-cli thread show <id>` to inspect a thread.";

const LEGACY_SUBCOMMANDS = [
  "hire [projectId]",
  "list [projectId]",
  "status <id>",
  "delete <id>",
] as const;

const failRemoved = action(async () => {
  throw new CliExitError(RETIRED_NOTICE, 1);
});

export function registerManagerCommands(program: Command): void {
  const manager = program
    .command("manager")
    .description("Compatibility notice for removed manager commands")
    .action(failRemoved);

  for (const spec of LEGACY_SUBCOMMANDS) {
    manager
      .command(spec)
      .description("Managers were replaced by parent threads")
      .option("--json", "Print machine-readable JSON output")
      .action(failRemoved);
  }
}
