#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import { maybeReexecViaRoomCli } from "./room-cli-reexec.js";
import {
  CORE_COMMAND_GROUPS,
  type CommandGroupDeps,
  isCommandHelp,
  isTopLevelHelp,
  pluginProxyCandidate,
  selectCommandGroups,
} from "./command-groups.js";
import { formatCloudroomVersion, resolveRoomCliVersion } from "./version.js";
import type { CliRuntimeContext } from "./context-env.js";

if (process.platform === "win32" && process.env.ROOM_CLI_ARGV !== undefined) {
  process.argv = [
    ...process.argv.slice(0, 2),
    ...(JSON.parse(process.env.ROOM_CLI_ARGV) as string[]),
  ];
  delete process.env.ROOM_CLI_ARGV;
}

maybeReexecViaRoomCli();

process.argv = process.argv.map((arg) =>
  arg.replace(/^@thread:(?=thr_[A-Za-z0-9_-]+$)/u, ""),
);

const program = new Command();

program
  .name("bapx-cli")
  .description("bapX CLI - manage your local and cloud agents")
  .enablePositionalOptions()
  .version(formatCloudroomVersion(resolveRoomCliVersion()));

const KNOWN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  ...CORE_COMMAND_GROUPS.map((group) => group.name),
  "help",
]);

type ContextEnvModule = typeof import("./context-env.js");

function createCommandGroupDeps(
  contextEnv: ContextEnvModule,
): CommandGroupDeps {
  let cliRuntimeContext: CliRuntimeContext | undefined;
  const getCliRuntimeContext = (): CliRuntimeContext =>
    (cliRuntimeContext ??= contextEnv.createCliRuntimeContext());
  return {
    getUrl: () => contextEnv.resolveServerUrl(getCliRuntimeContext()),
    getContext: () => contextEnv.resolveContextSnapshot(getCliRuntimeContext()),
  };
}

// Plugin commands load undici 7, which needs a global File (Node.js 20+). Older Node,
// e.g. `node "$ROOM_CLI"`, threw and printed the minified bundle (#1800).
const hasUndiciRuntime = typeof globalThis.File === "function";

async function exitWhenIdle(code: number): Promise<void> {
  if (!hasUndiciRuntime) {
    process.exitCode = code;
    return;
  }
  await (await import("./plugin-cli-proxy.js")).exitWhenIdle(code);
}

// Returns the exit code once the plugin path handled the command.
async function tryPluginCommandProxy(
  candidate: string,
  getUrl: () => string,
): Promise<number | undefined> {
  const proxy = await import("./plugin-cli-proxy.js");
  const discover = async (once: boolean) => {
    const result = await proxy.fetchPluginCliContributions(
      getUrl(),
      undefined,
      { once },
    );
    if (result.outcome === "unreachable") {
      console.error(
        proxy.describeUnreachableServer(
          getUrl(),
          result.cause,
          result.lastTimeoutMs,
          result.attempts,
        ),
      );
    } else if (result.outcome === "invalid") {
      // Not "unknown command": the command may exist, but discovery failed (#1494).
      console.error(
        `Cannot run bapx-cli ${candidate}: Cloudroom at ${getUrl()} ${result.detail}`,
      );
    }
    return result.outcome === "ok" ? result.contributions : undefined;
  };
  const contributions = await discover(false);
  if (contributions === undefined) return 1;
  let match = proxy.findPluginCliCommand(contributions, candidate);
  for (let attempt = 0; match === undefined; attempt += 1) {
    const plugin = await proxy.findPluginStatusForCommand(getUrl(), candidate);
    if (plugin === null) return;
    if (plugin.status === "running") {
      // Discovery raced the plugin finishing startup or a reload (#1930): read it once more.
      if (attempt > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
      const again = await discover(true);
      if (again === undefined) return 1;
      match = proxy.findPluginCliCommand(again, candidate);
      continue;
    }
    if (plugin.status === "disabled") {
      console.error(
        `bapx-cli ${candidate} is provided by the "${plugin.id}" plugin, which is disabled — ` +
          `run \`bapx-cli plugin enable ${plugin.id}\` or enable it in Plugins.`,
      );
    } else {
      // Not "unknown command": a starting or failed plugin contributes no command (#1930).
      console.error(
        `Cannot run bapx-cli ${candidate}: the "${plugin.id}" plugin that provides it is not running ` +
          `(status: ${plugin.status}${plugin.detail ? ` — ${plugin.detail}` : ""}). Your command did not run; ` +
          (plugin.status === "starting"
            ? "re-run it in a few seconds."
            : "check the plugin in Plugins."),
      );
    }
    return 1;
  }
  const argv = process.argv.slice(3);
  // `bapx-cli PLUGIN --help` always prints help: the plugin's own, or one built from its commands.
  const snippet = match.pluginId === "snippets" ? proxy.snippetArguments(argv) : undefined;
  if (match.rendersHelp !== true && (snippet ? snippet.help && !snippet.command : isCommandHelp(argv))) {
    const help = await import("./plugin-cli-help.js");
    process.exit(await help.printPluginCommandHelp(getUrl(), match));
  }
  const command = match.commands.find((entry) => entry.name === (snippet?.command ?? argv[0]));
  if (
    command !== undefined &&
    match.rendersHelp !== true &&
    (snippet?.help ?? argv.slice(1).some((arg) => arg === "--help" || arg === "-h"))
  ) {
    const { bapxCliUsage } = await import("@cloudroom/domain/plugin-cli");
    console.log(bapxCliUsage(command.usage));
    return 0;
  }
  return proxy.runPluginCliCommand(getUrl(), match.pluginId, argv);
}

async function main(): Promise<void> {
  // `bapx-cli help loop` is `bapx-cli loop --help`: commander only knows the core commands.
  const helpTarget = process.argv[2] === "help" ? process.argv[3] : undefined;
  if (helpTarget !== undefined && !KNOWN_COMMAND_NAMES.has(helpTarget)) {
    process.argv.splice(2, 2, helpTarget, "--help");
  }
  // `bapx-cli wake` is the Loops plugin's `bapx-cli loop wake`: a plugin has one top-level command.
  if (process.argv[2] === "wake") process.argv.splice(2, 1, "loop", "wake");
  const firstArg = process.argv[2];
  const groups = selectCommandGroups(firstArg);
  if (groups.length === 0) {
    await program.parseAsync(process.argv);
    return;
  }

  const [contextEnv, ...registrars] = await Promise.all([
    import("./context-env.js"),
    ...groups.map((group) => group.load()),
  ]);
  const deps = createCommandGroupDeps(contextEnv);

  // Set when the plugin commands could not be added to the top-level help.
  let pluginCommandsNote = "";
  program.addHelpText("after", () => {
    const context = deps.getContext();
    const project = context.projectId ?? "<unset>";
    const thread = context.threadId ?? "<unset>";

    return `${pluginCommandsNote}

Current context:
  ROOM_PROJECT_ID: ${project}
  ROOM_THREAD_ID: ${thread}
  ROOM_SERVER_URL: ${context.serverUrl}

Quick start:
  bapx-cli status
  bapx-cli project list
  bapx-cli thread show <id>
  bapx-cli thread spawn --project <id> --provider codex --prompt "..."
`;
  });

  for (const register of registrars) {
    register(program, deps);
  }

  // Top-level help lists the plugin commands too (loop, secret, gpu, ...).
  if (isTopLevelHelp(process.argv.slice(2))) {
    const help = await import("./plugin-cli-help.js");
    pluginCommandsNote = await help.addPluginCommandsToHelp(
      program,
      deps.getUrl(),
    );
  }

  const candidate = pluginProxyCandidate(firstArg, KNOWN_COMMAND_NAMES);
  if (candidate !== null) {
    const exitCode = await tryPluginCommandProxy(candidate, deps.getUrl);
    if (exitCode !== undefined) return exitWhenIdle(exitCode);
    // Commander rejects the unknown command: throw instead of process.exit() (#684).
    program.exitOverride();
  }
  await program.parseAsync(process.argv).catch((error: unknown) => {
    if (!(error instanceof CommanderError)) throw error;
    return exitWhenIdle(error.exitCode);
  });
}

main().catch(async (err) => {
  console.error(
    !hasUndiciRuntime &&
      err instanceof ReferenceError &&
      /\bFile is not defined\b/u.test(err.message)
      ? `bapx-cli: this command needs Node.js 22 or newer, but this is Node.js ${process.version}. Run bapx-cli itself, not with node, so it uses Cloudroom's own runtime.`
      : err.message,
  );
  await exitWhenIdle(1);
});
