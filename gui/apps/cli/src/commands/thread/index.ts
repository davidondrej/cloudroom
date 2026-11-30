import { Command } from "commander";
import { registerActionsCommands } from "./actions.js";
import { registerChatCommand } from "./chat.js";
import { registerContextCommand } from "./context.js";
import { registerCountCommand } from "./count.js";
import { registerForkCommand } from "./fork.js";
import { registerInteractionCommands } from "./interactions.js";
import { registerListCommand } from "./list.js";
import { registerOpenCommand } from "./open.js";
import { registerOrganizationCommands } from "./organization.js";
import { registerPaneCommand } from "./pane.js";
import { registerShowCommand } from "./show.js";
import { registerSpawnCommand } from "./spawn.js";
import { registerWaitCommand } from "./wait.js";
import { registerWorktreeCommand } from "./worktree.js";

const CLOUD_HELP_NOTE =
  "\nCloud messages queue automatically. Check `room-cli cloud status --json` for core/harness support for steering, attachments, compaction, message editing, and queue changes. Forks, child launches, and scheduling are not enabled. Verify actual output; idle alone does not prove queued work completed.";

export function registerThreadCommands(
  program: Command,
  getUrl: () => string,
): void {
  const cmd = program
    .command("thread")
    .description("Manage Local and Cloud threads")
    .addHelpText("after", CLOUD_HELP_NOTE);

  const registrars = [
    registerWaitCommand,
    registerSpawnCommand,
    registerForkCommand,
    registerWorktreeCommand,
    registerListCommand,
    registerCountCommand,
    registerContextCommand,
    registerShowCommand,
    registerOpenCommand,
    registerPaneCommand,
    registerOrganizationCommands,
    registerActionsCommands,
    registerChatCommand,
    registerInteractionCommands,
  ];
  for (const register of registrars) {
    register(cmd, getUrl);
  }
}
