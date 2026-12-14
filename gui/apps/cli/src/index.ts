#!/usr/bin/env node
import { Command, CommanderError } from "commander";
import {
  CORE_COMMAND_GROUPS,
  isCommandHelp,
  isTopLevelHelp,
  pluginProxyCandidate,
  selectCommandGroups,
  suggestCommand,
  type CommandGroupDeps,
} from "./command-groups.js";
import type { CliRuntimeContext } from "./context-env.js";
import { maybeReexecViaRoomCli } from "./room-cli-reexec.js";
import { formatCloudroomVersion, resolveRoomCliVersion } from "./version.js";

if (process.platform === "win32" && process.env.ROOM_CLI_ARGV !== undefined) {
  process.argv = [...process.argv.slice(0, 2), ...(JSON.parse(process.env.ROOM_CLI_ARGV) as string[])];
  delete process.env.ROOM_CLI_ARGV;
}

maybeReexecViaRoomCli();

process.argv = process.argv.map((tok) => tok.replace(/^@thread:(?=thr_[A-Za-z0-9_-]+$)/u, ""));

const cli = new Command()
  .name("room-cli")
  .description("Cloudroom CLI - manage your local and cloud agents")
  .enablePositionalOptions()
  .version(formatCloudroomVersion(resolveRoomCliVersion()));

const CORE_NAMES: ReadonlySet<string> = new Set([...CORE_COMMAND_GROUPS.map((g) => g.name), "help"]);
const discoveredPluginCommands = new Set<string>();

cli.configureOutput({
  outputError: (message, write) => {
    const unknown = /^error: unknown command '([^']+)'/u.exec(message);
    if (!unknown || pluginProxyCandidate(unknown[1], CORE_NAMES) === null) {
      write(message);
      return;
    }
    write(`error: unknown command '${unknown[1]}'\n`);
    const suggestion = suggestCommand(unknown[1], [...CORE_NAMES, ...discoveredPluginCommands]);
    if (suggestion) write(`Did you mean '${suggestion}'?\n`);
  },
});

// Undici requires globalThis.File (Node 20+); guard before lazy-importing it so older Node gets a clear error instead of a minified stack (#1800).
const supportsUndici = typeof globalThis.File === "function";

async function shutdown(code: number): Promise<void> {
  // Set first: a long command can outlive its release folder, and with it this chunk (#3872).
  process.exitCode = code;
  if (!supportsUndici) return;
  const proxy = await import("./plugin-cli-proxy.js").catch(() => undefined);
  await proxy?.exitWhenIdle(code);
}

function buildDeps(envMod: typeof import("./context-env.js")): CommandGroupDeps {
  let cached: CliRuntimeContext | undefined;
  const ctx = () => (cached ??= envMod.createCliRuntimeContext());
  return {
    getUrl: () => envMod.resolveServerUrl(ctx()),
    getContext: () => envMod.resolveContextSnapshot(ctx()),
  };
}

async function dispatchPluginCli(name: string, getUrl: () => string): Promise<number | undefined> {
  const proxy = await import("./plugin-cli-proxy.js");
  const loadList = async (once: boolean) => {
    const res = await proxy.fetchPluginCliContributions(getUrl(), undefined, { once });
    if (res.outcome === "unreachable") {
      console.error(proxy.describeUnreachableServer(getUrl(), res.cause, res.lastTimeoutMs, res.attempts));
      return undefined;
    }
    if (res.outcome === "invalid") {
      console.error(`Cannot run room-cli ${name}: Cloudroom at ${getUrl()} ${res.detail}\nYour command was not sent.`);
      return undefined;
    }
    return res.contributions;
  };

  const initial = await loadList(false);
  // Stop on discovery failure instead of falling through to Commander's misleading "unknown command" (#1494).
  if (initial === undefined) return 1;
  for (const contribution of initial) discoveredPluginCommands.add(contribution.name);

  let hit = proxy.findPluginCliCommand(initial, name);
  // If a known plugin is still starting/reloading, retry once or surface its status instead of "unknown command" (#1930).
  for (let retry = 0; !hit; retry += 1) {
    const info = await proxy.findPluginStatusForCommand(getUrl(), name);
    if (!info) return undefined;
    if (info.status === "running") {
      if (retry > 0) return undefined;
      await new Promise((r) => setTimeout(r, 500));
      const refreshed = await loadList(true);
      if (refreshed === undefined) return 1;
      hit = proxy.findPluginCliCommand(refreshed, name);
      continue;
    }
    if (info.status === "disabled") {
      console.error(
        `room-cli ${name} is provided by the "${info.id}" plugin, which is disabled — ` +
          `run \`room-cli plugin enable ${info.id}\` or enable it in Plugins.`,
      );
    } else {
      console.error(
        `Cannot run room-cli ${name}: the "${info.id}" plugin that provides it is not running ` +
          `(status: ${info.status}${info.detail ? ` — ${info.detail}` : ""}). Your command did not run; ` +
          (info.status === "starting" ? "re-run it in a few seconds." : "check the plugin in Plugins."),
      );
    }
    return 1;
  }

  const tail = process.argv.slice(3);
  const snip = hit.pluginId === "snippets" ? proxy.snippetArguments(tail) : undefined;
  if (hit.rendersHelp !== true && (snip ? snip.help && !snip.command : isCommandHelp(tail))) {
    const helpMod = await import("./plugin-cli-help.js");
    process.exit(await helpMod.printPluginCommandHelp(getUrl(), hit));
  }

  const sub = hit.commands.find((c) => c.name === (snip?.command ?? tail[0]));
  if (sub && hit.rendersHelp !== true && (snip?.help ?? tail.slice(1).some((a) => a === "--help" || a === "-h"))) {
    console.log(sub.usage.replace(/^(bb|room|cloudroom) /, "room-cli "));
    return 0;
  }
  return proxy.runPluginCliCommand(getUrl(), hit.pluginId, tail);
}

async function run(): Promise<void> {
  const helpArg = process.argv[2] === "help" ? process.argv[3] : undefined;
  if (helpArg !== undefined && !CORE_NAMES.has(helpArg)) {
    process.argv.splice(2, 2, helpArg, "--help");
  }
  if (process.argv[2] === "wake") process.argv.splice(2, 1, "loop", "wake");

  const lead = process.argv[2];
  const selected = selectCommandGroups(lead);
  if (selected.length === 0) {
    await cli.parseAsync(process.argv);
    return;
  }

  const [envMod, ...registrars] = await Promise.all([
    import("./context-env.js"),
    ...selected.map((g) => g.load()),
  ]);
  const deps = buildDeps(envMod);

  let pluginHelpNote = "";
  cli.addHelpText("after", () => {
    const snap = deps.getContext();
    return `${pluginHelpNote}

Current context:
  ROOM_PROJECT_ID: ${snap.projectId ?? "<unset>"}
  ROOM_THREAD_ID: ${snap.threadId ?? "<unset>"}
  ROOM_SERVER_URL: ${snap.serverUrl}

Quick start:
  room-cli status
  room-cli project list
  room-cli thread show <id>
  room-cli thread spawn --project <id> --provider codex --prompt "..."
`;
  });

  for (const reg of registrars) reg(cli, deps);

  if (isTopLevelHelp(process.argv.slice(2))) {
    const helpMod = await import("./plugin-cli-help.js");
    pluginHelpNote = await helpMod.addPluginCommandsToHelp(cli, deps.getUrl());
  }

  const candidate = pluginProxyCandidate(lead, CORE_NAMES);
  if (candidate !== null) {
    const code = await dispatchPluginCli(candidate, deps.getUrl);
    if (code !== undefined) return shutdown(code);
    // Throw CommanderError on unknown commands so shutdown() drains sockets instead of Commander calling process.exit() directly (#684, #828).
    cli.exitOverride();
  }

  await cli.parseAsync(process.argv).catch((err: unknown) => {
    if (!(err instanceof CommanderError)) throw err;
    return shutdown(err.exitCode);
  });
}

run().catch(async (err) => {
  const needsNewerNode =
    !supportsUndici && err instanceof ReferenceError && /\bFile is not defined\b/u.test(err.message);
  console.error(
    needsNewerNode
      ? `room-cli: this command needs Node.js 22 or newer, but this is Node.js ${process.version}. Run room-cli itself, not with node, so it uses Cloudroom's own runtime.`
      : err instanceof Error
        ? err.message
        : String(err),
  );
  await shutdown(1);
});
