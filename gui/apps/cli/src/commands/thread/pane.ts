import { Command } from "commander";
import { threadPaneActionSchema } from "@cloudroom/server-contract";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import {
  resolveContextThreadId,
  resolveExplicitIdFlag,
} from "../../context-env.js";
import {
  outputJson,
  printThreadContextLabel,
  type ResolvedId,
} from "../helpers.js";

function resolvePaneTarget(id?: string): ResolvedId {
  const explicit = resolveExplicitIdFlag({
    flagName: "<threadId> argument",
    value: id,
  });
  if (explicit !== undefined) return { id: explicit, source: "arg" };
  const fromEnv = resolveContextThreadId();
  if (fromEnv !== undefined) return { id: fromEnv, source: "env" };
  throw new Error(
    "Missing thread ID. Pass <threadId> or run inside a Cloudroom thread.",
  );
}

export function registerPaneCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("pane")
    .description("Control an open thread pane in connected Cloudroom apps")
    .usage("<maximize|restore|toggle|spotlight|clear-spotlight> [id] [options]")
    .argument(
      "<action>",
      "Pane action: maximize, restore, toggle, spotlight, or clear-spotlight",
    )
    .argument("[id]", "Thread ID. Omit inside a Cloudroom thread.")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          rawAction: string,
          id: string | undefined,
          opts: { json?: boolean },
        ) => {
          const paneAction = threadPaneActionSchema.parse(rawAction);
          const target = resolvePaneTarget(id);
          const res = await createCliRoomSdk(getUrl()).threads.paneAction({
            action: paneAction,
            threadId: target.id,
          });
          const payload = {
            threadId: target.id,
            action: paneAction,
            delivered: res.delivered,
          };
          if (outputJson(opts, payload)) return;
          printThreadContextLabel(target);
          console.log(`Thread: ${target.id}`);
          console.log(`Pane action: ${paneAction}`);
          console.log(`Delivered: ${res.delivered}`);
        },
      ),
    );
}
