import type { Command } from "commander";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { confirmDestructiveAction, outputJson } from "./helpers.js";

interface HostRootOpts {
  host?: string;
  json?: boolean;
  root?: string;
}

interface ListOpts extends HostRootOpts {
  directories?: boolean;
  exclude?: string[];
  files?: boolean;
  hidden?: boolean;
  limit?: string;
  query?: string;
}

async function consumeStdinUtf8(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const piece of process.stdin) {
    parts.push(Buffer.isBuffer(piece) ? piece : Buffer.from(piece));
  }
  return Buffer.concat(parts).toString("utf8");
}

function parsePositiveLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error("--limit must be a positive integer.");
  return n;
}

function hostRootFields(opts: HostRootOpts) {
  return {
    ...(opts.host ? { hostId: opts.host } : {}),
    ...(opts.root ? { rootPath: opts.root } : {}),
  };
}

function listFilters(opts: ListOpts) {
  return {
    ...(opts.hidden === false ? { includeHidden: false } : {}),
    ...(opts.exclude !== undefined ? { excludeNames: opts.exclude } : {}),
    ...(opts.host ? { hostId: opts.host } : {}),
    ...(opts.query ? { query: opts.query } : {}),
    ...(parsePositiveLimit(opts.limit) ? { limit: parsePositiveLimit(opts.limit) } : {}),
  };
}

export function registerFileCommands(program: Command, getUrl: () => string): void {
  const file = program.command("file").description("Read and manage files on Cloudroom machines");

  file
    .command("read <path>")
    .description("Read a file")
    .option("--host <id>", "Machine ID")
    .option("--root <path>", "Confining root path")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: HostRootOpts) => {
        const res = await createCliRoomSdk(getUrl()).files.read({ path: target, ...hostRootFields(opts) });
        if (outputJson(opts, res)) return;
        process.stdout.write(res.contentEncoding === "utf8" ? res.content : `${res.content}\n`);
      }),
    );

  file
    .command("write <path>")
    .description("Write a UTF-8 file")
    .option("--content <text>", "File content")
    .option("--stdin", "Read file content from stdin")
    .option("--host <id>", "Machine ID")
    .option("--root <path>", "Confining root path")
    .option("--create-parents", "Create missing parent directories")
    .option("--expected-sha256 <hash>", "Only write when the current hash matches")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: HostRootOpts & { content?: string; createParents?: boolean; expectedSha256?: string; stdin?: boolean }) => {
        if ((opts.content === undefined) === (opts.stdin !== true)) {
          throw new Error("Provide exactly one of --content or --stdin.");
        }
        const content = opts.stdin ? await consumeStdinUtf8() : (opts.content ?? "");
        const res = await createCliRoomSdk(getUrl()).files.write({
          path: target,
          content,
          ...hostRootFields(opts),
          ...(opts.createParents ? { createParents: true } : {}),
          ...(opts.expectedSha256 ? { expectedSha256: opts.expectedSha256 } : {}),
        });
        if (!outputJson(opts, res)) {
          console.log(res.outcome === "written" ? `Wrote ${target}` : `Write conflict for ${target}`);
        }
      }),
    );

  file
    .command("list <path>")
    .description("Recursively list files")
    .option("--query <query>", "Fuzzy path query")
    .option("--limit <count>", "Maximum entries")
    .option("--no-hidden", "Skip dot-prefixed files and directories")
    .option("--exclude <names...>", "Entry names or root-relative paths (using /) to skip instead of the default set")
    .option("--host <id>", "Machine ID")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: ListOpts) => {
        const res = await createCliRoomSdk(getUrl()).files.list({ path: target, ...listFilters(opts) });
        if (outputJson(opts, res)) return;
        for (const row of res.files) console.log(row.path);
      }),
    );

  file
    .command("paths <path>")
    .description("List matching files and directories")
    .option("--query <query>", "Fuzzy path query")
    .option("--limit <count>", "Maximum entries")
    .option("--files", "Include files")
    .option("--directories", "Include directories")
    .option("--no-hidden", "Skip dot-prefixed files and directories")
    .option("--exclude <names...>", "Entry names or root-relative paths (using /) to skip instead of the default set")
    .option("--host <id>", "Machine ID")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: ListOpts) => {
        const res = await createCliRoomSdk(getUrl()).files.listPaths({
          path: target,
          includeFiles: Boolean(opts.files || !opts.directories),
          includeDirectories: Boolean(opts.directories || !opts.files),
          ...listFilters(opts),
        });
        if (outputJson(opts, res)) return;
        for (const row of res.paths) console.log(`${row.kind}\t${row.path}`);
      }),
    );

  file
    .command("mkdir <path>")
    .description("Create a directory")
    .option("--recursive", "Create missing parent directories")
    .option("--host <id>", "Machine ID")
    .option("--root <path>", "Confining root path")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: HostRootOpts & { recursive?: boolean }) => {
        const res = await createCliRoomSdk(getUrl()).files.mkdir({
          path: target,
          ...hostRootFields(opts),
          recursive: opts.recursive,
        });
        if (!outputJson(opts, res)) console.log(`Created directory ${target}`);
      }),
    );

  file
    .command("move <source> <destination>")
    .description("Move a file or directory")
    .option("--host <id>", "Machine ID")
    .option("--root <path>", "Confining root path")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (src: string, dst: string, opts: HostRootOpts) => {
        const res = await createCliRoomSdk(getUrl()).files.move({
          sourcePath: src,
          destinationPath: dst,
          ...hostRootFields(opts),
        });
        if (!outputJson(opts, res)) console.log(`Moved ${src} to ${dst}`);
      }),
    );

  file
    .command("remove <path>")
    .description("Remove a file or directory")
    .option("--recursive", "Remove a directory recursively")
    .option("--yes", "Skip the confirmation prompt")
    .option("--host <id>", "Machine ID")
    .option("--root <path>", "Confining root path")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: HostRootOpts & { recursive?: boolean; yes?: boolean }) => {
        if (!opts.yes && !(await confirmDestructiveAction(`Remove ${target}?`))) return;
        const res = await createCliRoomSdk(getUrl()).files.remove({
          path: target,
          ...hostRootFields(opts),
          recursive: opts.recursive,
        });
        if (!outputJson(opts, res)) console.log(`Removed ${target}`);
      }),
    );
}

// Mirror Cloud's `files wait` command as an immediate no-op locally since files are already on disk (#684).
export function registerFilesCommand(program: Command): void {
  program
    .command("files")
    .description("Project files (same as Cloud threads)")
    .command("wait")
    .description("Wait for the project's files; Local threads always have them")
    .action(() => console.log(`Project files are ready in ${process.cwd()}.`));
}
