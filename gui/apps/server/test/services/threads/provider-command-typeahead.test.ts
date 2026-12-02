import type { HostProviderCommand } from "@cloudroom/host-daemon-contract";
import { describe, expect, it } from "vitest";
import { buildCommandListResponse } from "../../../src/services/threads/provider-command-typeahead.js";

function skill(
  name: string,
  overrides: Partial<HostProviderCommand> = {},
): HostProviderCommand {
  return {
    name,
    source: "skill",
    origin: overrides.origin ?? "user",
    description: overrides.description ?? null,
    argumentHint: overrides.argumentHint ?? null,
  };
}

describe("buildCommandListResponse", () => {
  it("keeps canonical built-ins when project commands collide", () => {
    const response = buildCommandListResponse({
      commands: [
        {
          name: "clear",
          source: "command",
          origin: "project",
          description: "Project clear command",
          argumentHint: null,
        },
        {
          name: "compact",
          source: "command",
          origin: "project",
          description: "Project compact command",
          argumentHint: "<target>",
        },
      ],
      includeBuiltinCompact: true,
      skillCatalog: [],
    });

    expect(response.commands).toEqual([
      {
        name: "clear",
        source: "command",
        origin: "builtin",
        description: "Start fresh context in this thread",
        argumentHint: null,
      },
      {
        name: "compact",
        source: "command",
        origin: "builtin",
        description: "Compact context",
        argumentHint: null,
      },
    ]);
  });

  it("includes plugin provenance on canonical skill rows", () => {
    const response = buildCommandListResponse({
      commands: [],
      includeBuiltinCompact: true,
      skillCatalog: [
        {
          provenance: { kind: "plugin", pluginId: "ottonomous" },
          runtimeSource: {
            kind: "tree",
            sourceType: "data-dir",
            name: "review",
            description: "Review the current change",
            treeHash: "abc123",
            entryPath: "SKILL.md",
          },
        },
      ],
    });

    expect(response.commands).toContainEqual({
      name: "review",
      source: "skill",
      origin: "user",
      description: "Review the current change",
      argumentHint: null,
      pluginId: "ottonomous",
    });
  });

  it("keeps the first user-origin skill when global roots provide the same name", () => {
    const response = buildCommandListResponse({
      commands: [
        skill("bb-cli", { description: "Data-dir override" }),
        skill("bb-cli", { description: "Built-in default" }),
      ],
      includeBuiltinCompact: true,
      skillCatalog: [],
    });

    expect(
      response.commands.filter((command) => command.name === "bb-cli"),
    ).toEqual([
      {
        name: "bb-cli",
        source: "skill",
        origin: "user",
        description: "Data-dir override",
        argumentHint: null,
      },
    ]);
  });

  it("lets a Cloud sandbox skill replace the Mac's same-named catalog and host skills", () => {
    const response = buildCommandListResponse({
      commands: [skill("deploy", { origin: "project", description: "Mac" })],
      includeBuiltinCompact: false,
      skillCatalog: [
        {
          provenance: { kind: "project" },
          runtimeSource: {
            kind: "tree",
            sourceType: "data-dir",
            name: "deploy",
            description: "Mac catalog",
            treeHash: "abc123",
            entryPath: "SKILL.md",
          },
        },
      ],
      sandboxCommands: [skill("deploy", { description: "Sandbox" })],
    });

    expect(
      response.commands.filter((command) => command.name === "deploy"),
    ).toEqual([skill("deploy", { description: "Sandbox" })]);
  });

  it("adds the harness's own commands, unless a skill or command already has the name", () => {
    const command = (name: string) => ({ name, source: "command" as const, origin: "builtin" as const, description: "Harness", argumentHint: null });
    const response = buildCommandListResponse({
      commands: [],
      includeBuiltinCompact: true,
      skillCatalog: [],
      sandboxCommands: [skill("deploy")],
      harnessCommands: [command("deploy"), command("compact"), command("recap")],
    });

    expect(response.commands.map((c) => [c.name, c.source, c.description])).toEqual([
      ["clear", "command", "Start fresh context in this thread"],
      ["compact", "command", "Compact context"],
      ["recap", "command", "Harness"],
      ["deploy", "skill", null],
    ]);
  });

  it("omits the built-in compact row for unsupported providers", () => {
    const response = buildCommandListResponse({
      commands: [],
      includeBuiltinCompact: false,
      skillCatalog: [],
    });

    expect(response.commands).toEqual([
      {
        name: "clear",
        source: "command",
        origin: "builtin",
        description: "Start fresh context in this thread",
        argumentHint: null,
      },
    ]);
  });
});
