import { readFile, stat } from "node:fs/promises";
import { basename, relative, resolve } from "node:path";
import type { Command } from "commander";
import { collectFiles, type LocalFile } from "@cloudroom/config/site-files";
import { action } from "../action.js";
import { callAccount } from "./hosting.js";

// `room-cli decide` for Local threads and loops (docs/scopes/decide.md). The website picks the model and words each row.
// core/src/decide.rs is the same command for Cloud: keep their limits and output alike.
const MAX_FILES = 1_000, MAX_BYTES = 3 * 1024 * 1024, BATCH = 20, PARALLEL = 4;

/** Prints rows as they come, so answers already paid for survive a later failure. A file that failed is a row too, not an
 *  exit code: one bad file must not fail a loop's script. */
const print = (rows: string[]) => console.log(rows.join("\n"));

export function registerDecideCommand(program: Command, getUrl: () => string): void {
  program.command("decide <paths...>")
    .description("Ask questions about many files without reading them. Prints each file's answers, how sure they are, and its path")
    .requiredOption("--ask <question>", 'Say what counts as yes: "Is a signature missing? Yes if any signature line is empty." End with a list to sort files instead: "What is it? [travel, meals, other]". Repeat to ask more', (ask: string, all: string[] = []) => [...all, ask])
    .action(action(async (paths: string[], { ask }: { ask: string[] }) => {
      const cwd = process.cwd(), files: LocalFile[] = [];
      for (const path of paths) {
        const full = resolve(path), info = await stat(full);
        if (info.isDirectory()) await collectFiles(cwd, full, files);
        else if (!/^\.env(\.|$)/.test(basename(full))) files.push({ rel: relative(cwd, full), full, size: info.size, changedAt: info.mtimeMs, contentType: "" });
      }
      // Outside this folder, show the full path: a Local loop runs in the app's own folder, where "../../x" says nothing.
      for (const file of files) if (file.rel.startsWith("..")) file.rel = file.full;
      if (files.length > MAX_FILES) throw new Error(`That is ${files.length} files. Pass up to ${MAX_FILES} at a time.`);
      const batches: LocalFile[][] = [];
      let bytes = Infinity;
      for (const file of files) {
        if (file.size > MAX_BYTES) { print([`failed: over 3 MB\t${file.rel}`]); continue; }
        if (bytes + file.size > MAX_BYTES || batches.at(-1)?.length === BATCH) { batches.push([]); bytes = 0; }
        batches.at(-1)!.push(file);
        bytes += file.size;
      }
      await Promise.all(Array.from({ length: PARALLEL }, async () => {
        for (let batch = batches.shift(); batch; batch = batches.shift()) {
          const sent = await Promise.all(batch.map(async (file) => ({ name: file.rel, data: await readFile(file.full, "base64") })));
          print((await callAccount<{ rows: string[] }>(getUrl(), "decide", { ask, files: sent })).rows);
        }
      }));
    }));
}
