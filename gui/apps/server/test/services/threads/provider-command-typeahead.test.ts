import type { HostProviderCommand } from "@cloudroom/host-daemon-contract";
import { CLOUDROOM_COMMANDS } from "@cloudroom/server-contract";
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

  it("lists Cloudroom's /swarm on every harness, in place of Antigravity's own, unless a skill has the name", () => {
    const list = (providerId: string, commands: HostProviderCommand[] = []) =>
      buildCommandListResponse({
        commands,
        includeBuiltinCompact: false,
        skillCatalog: [],
        providerId,
        cloudroomCommands: CLOUDROOM_COMMANDS,
      }).commands.filter((command) => command.name === "swarm");

    expect(list("codex")).toEqual([CLOUDROOM_COMMANDS[0]]);
    expect(list("acp-antigravity")).toEqual([CLOUDROOM_COMMANDS[0]]);
    expect(list("codex", [skill("swarm")])).toEqual([skill("swarm")]);
    // Plugin off: Antigravity keeps its own command, and no other harness has one.
    const off = (providerId: string) =>
      buildCommandListResponse({ commands: [], includeBuiltinCompact: false, skillCatalog: [], providerId })
        .commands.filter((command) => command.name === "swarm");
    expect(off("acp-antigravity")).toMatchObject([{ harness: "acp-antigravity" }]);
    expect(off("codex")).toEqual([]);
  });
});
