import type { MachineEnvironmentList } from "@cloudroom/server-contract";
import type { Command } from "commander";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { outputJson } from "./helpers.js";

const MAX_ENV_BYTES = 65_536;

function renderEnvList(res: MachineEnvironmentList, opts: { json?: boolean }): void {
  if (outputJson(opts, res)) return;
  console.log(`Built-in GitHub: ${res.builtInGit.status} — ${res.builtInGit.statusMessage}`);
  for (const row of res.variables) {
    const shown = row.secret ? "[secret]" : row.value;
    console.log(`${row.name}=${shown}${row.note ? ` (${row.note})` : ""}`);
  }
}

async function readEnvStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error("Pipe the value to stdin; environment values are never accepted in command arguments.");
  }
  const parts: Buffer[] = [];
  let total = 0;
  for await (const piece of process.stdin) {
    const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
    total += buf.byteLength;
    if (total > MAX_ENV_BYTES) throw new Error(`Environment value exceeds ${MAX_ENV_BYTES} bytes.`);
    parts.push(buf);
  }
  return Buffer.concat(parts).toString("utf8").replace(/\r?\n$/u, "");
}

export function registerMachineEnvironmentCommands(machine: Command, getUrl: () => string): void {
  const env = machine.command("env").description("Configure the global environment for machine hosts");

  env
    .command("list")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean }) => {
        renderEnvList(await createCliRoomSdk(getUrl()).system.machineEnvironment(), opts);
      }),
    );

  env
    .command("set <NAME>")
    .description("Read a value from stdin; remove one trailing newline")
    .option("--note <text>", "Describe this variable")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: { note?: string; json?: boolean }) => {
        const sys = createCliRoomSdk(getUrl()).system;
        const prev = await sys.machineEnvironment();
        const kept = prev.variables
          .filter((v) => v.name !== name)
          .map((v) => ({ name: v.name, value: null, note: v.note }));
        const next = await sys.replaceMachineEnvironment({
          variables: [...kept, { name, value: await readEnvStdin(), note: opts.note ?? null }],
        });
        renderEnvList(next, opts);
      }),
    );

  env
    .command("unset <NAME>")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (name: string, opts: { json?: boolean }) => {
        const sys = createCliRoomSdk(getUrl()).system;
        const prev = await sys.machineEnvironment();
        const next = await sys.replaceMachineEnvironment({
          variables: prev.variables
            .filter((v) => v.name !== name)
            .map((v) => ({ name: v.name, value: null, note: v.note })),
        });
        renderEnvList(next, opts);
      }),
    );
}
