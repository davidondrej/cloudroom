import { Command } from "commander";
import { action } from "../../action.js";
import { createCliRoomSdk } from "../../client.js";
import { outputJson, requireThreadIdOrSelf } from "../helpers.js";

function formatTokens(n: number): string {
  return n.toLocaleString("en-US");
}

export function registerContextCommand(
  parent: Command,
  getUrl: () => string,
): void {
  parent
    .command("context [id]")
    .description(
      "Show the latest recorded context window usage and available breakdown",
    )
    .option("--self", "Use the current thread")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          id: string | undefined,
          opts: { json?: boolean; self?: boolean },
        ) => {
          const threadId = requireThreadIdOrSelf(id, opts);
          const data = await createCliRoomSdk(getUrl()).threads.context({
            threadId,
          });
          if (outputJson(opts, data)) return;
          if (!data.usage) {
            console.log("Context usage is not available yet.");
            return;
          }
          const { estimated, usedTokens, modelContextWindow, snapshot } =
            data.usage;
          const label = estimated ? "Estimated context" : "Context window";
          console.log(
            `${label}: ${formatTokens(usedTokens)} / ${formatTokens(modelContextWindow)} tokens`,
          );
          if (!snapshot) return;
          console.log(`Captured: ${snapshot.capturedAt}`);
          for (const cat of snapshot.categories) {
            const tag = cat.kind === "used" ? "" : ` (${cat.kind})`;
            console.log(`${cat.label}${tag}: ${formatTokens(cat.tokens)}`);
            for (const entry of cat.entries) {
              console.log(`  ${entry.label}: ${formatTokens(entry.tokens)}`);
            }
          }
        },
      ),
    );
}
