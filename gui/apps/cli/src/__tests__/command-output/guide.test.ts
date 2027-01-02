import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  runCommand,
} from "../helpers/command-output-harness.js";
import { registerGuideCommand } from "../../commands/guide.js";

describe("room-cli guide command output", () => {
  setupCommandOutputTestEnvironment();

  it("room-cli guide unknown chapter lists available chapters", async () => {
    await expect(
      runCommand(["guide", "missing"], registerGuideCommand),
    ).rejects.toThrow("process.exit:1");

    const errorOutput = collectLogLines(vi.mocked(console.error)).join("\n");
    expect(errorOutput).toContain("Unknown guide chapter 'missing'");
    expect(errorOutput).toContain(
      "Available: threads, environments, agent-configuration, providers, projects, machines, terminals, browser, customization, plugins, automations.",
    );
  });

  it("room-cli guide threads explains Cloud providers and moves while keeping experiment limits", async () => {
    await runCommand(["guide", "threads"], registerGuideCommand);

    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Cloud requires --provider and --model");
    expect(output).toContain("room-cli cloud status --json for available harnesses");
    expect(output).toContain("room-cli thread teleport --self --to cloud");
    expect(output).not.toContain("forks remain unsupported");
    expect(output).toContain("It can't fork, move or switch agent");
  });

  it("room-cli guide terminals documents explicit scopes and ID-only mutations", async () => {
    await runCommand(["guide", "terminals"], registerGuideCommand);

    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("exactly one explicit scope");
    expect(output).toContain("room-cli terminal list --thread <thread-id>");
    expect(output).toContain("room-cli terminal rename <terminal-id> <title>");
  });
});
