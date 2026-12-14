import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import {
  getHelpOutput,
  setupCommandOutputTestEnvironment,
  stubServerApi,
  type CommandRegistrar,
} from "./helpers/command-output-harness.js";
import { registerEnvironmentCommands } from "../commands/environment.js";
import { registerProjectCommands } from "../commands/project.js";
import { registerThreadCommands } from "../commands/thread/index.js";

const registerProject: CommandRegistrar = (program) =>
  registerProjectCommands(program, () => "http://server");
const registerEnvironment: CommandRegistrar = (program) =>
  registerEnvironmentCommands(program, () => "http://server");
const registerThread: CommandRegistrar = (program) =>
  registerThreadCommands(program, () => "http://server");

async function runDefaultCommand(
  args: string[],
  register: CommandRegistrar,
): Promise<void> {
  const program = new Command().enablePositionalOptions();
  register(program);
  await program.parseAsync(["node", "room", ...args]);
}

describe("default list commands", () => {
  setupCommandOutputTestEnvironment();

  it("runs project list when the group has no subcommand", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.projects.$get": list });

    await runDefaultCommand(["project"], registerProject);
    expect(list).toHaveBeenCalledWith({ query: {} });
    expect(console.log).toHaveBeenCalledWith("No projects found");

    await runDefaultCommand(
      ["project", "--include-personal", "--json"],
      registerProject,
    );
    expect(list).toHaveBeenLastCalledWith({
      query: { includePersonal: "true" },
    });
  });

  it("runs environment list with the same options as the explicit command", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.environments.$get": list });

    await runDefaultCommand(
      ["environment", "--limit", "0", "--json"],
      registerEnvironment,
    );

    expect(list).toHaveBeenCalledWith({ query: { limit: "0" } });
    expect(console.log).toHaveBeenCalledWith("[]");
  });

  it("runs thread list with the same options as the explicit command", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await runDefaultCommand(
      ["thread", "--json", "--limit", "1"],
      registerThread,
    );

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", sort: "updated", limit: "2" },
    });
    expect(console.log).toHaveBeenCalledWith("[]");
  });

  it.each([
    ["project", registerProject],
    ["environment", registerEnvironment],
    ["thread", registerThread],
  ])("keeps room-cli %s --help on the group usage", async (name, register) => {
    const help = await getHelpOutput([name], register);

    expect(help).toContain(`Usage: room ${name} [options] [command]`);
    expect(help).toContain("list");
  });
});
