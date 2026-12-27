import { Command } from "commander";
import { createGuideArea } from "@cloudroom/sdk/node";
import { action } from "../action.js";
import { outputJson } from "./helpers.js";

export function registerGuideCommand(program: Command): void {
  program
    .command("guide [chapter]")
    .description("Show the Cloudroom system overview and CLI guide")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (chapter: string | undefined, opts: { json?: boolean }) => {
        const doc = createGuideArea().render({ chapter });
        const payload = chapter ? doc : { overview: doc.content };
        if (outputJson(opts, payload)) return;
        console.log(doc.content);
      }),
    );
}
