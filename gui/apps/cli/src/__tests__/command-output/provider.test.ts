import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogPayloads,
  getHelpOutput,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerProviderCommands } from "../../commands/provider.js";

describe("room-cli provider command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerProviderCommands(program, () => "http://server");

  it("room-cli provider list renders the shared borderless table", async () => {
    const get = vi.fn(async () => [{ id: "openai", displayName: "OpenAI" }]);
    stubServerApi({ "v1.system.providers.$get": get });

    await runCommand(["provider", "list"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "",
      "ID      Name  \n------  ------\nopenai  OpenAI",
      "",
    ]);
  });

  it("discovers provider routing selectors in command help", async () => {
    const help = await getHelpOutput(["provider", "list"], register);
    expect(help).toContain("--machine <id-or-name>");
    expect(help).toContain("--host <id-or-name>");
    expect(help).toContain("--environment <id>");
  });

  it("room-cli provider list resolves a machine and preserves portable JSON output", async () => {
    const getProviders = vi.fn(async () => [
      { id: "acp-remote", displayName: "Remote ACP" },
    ]);
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        {
          id: "host-remote",
          name: "builder",
          status: "connected",
          lastSeenAt: 1,
          lastRejectedProtocolVersion: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
      "v1.system.providers.$get": getProviders,
    });

    await runCommand(
      ["provider", "list", "--machine", "builder", "--json"],
      register,
    );

    expect(getProviders).toHaveBeenCalledWith({
      query: { hostId: "host-remote" },
    });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      JSON.stringify(
        [{ id: "acp-remote", displayName: "Remote ACP" }],
        null,
        2,
      ),
    ]);
  });

  it("room-cli provider models renders the shared borderless table", async () => {
    const get = vi.fn(async () => [
      { model: "gpt-5", displayName: "GPT-5", isDefault: true },
    ]);
    stubServerApi({
      "v1.system.execution-options.$get": vi.fn(async () => ({
        providers: [],
        models: await get(),
        selectedOnlyModels: [],
      })),
    });

    await runCommand(["provider", "models", "openai"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Models for openai:",
      "",
      "Model  Name   Default\n-----  -----  -------\ngpt-5  GPT-5  *",
      "",
    ]);
  });

  it("room-cli provider models shows credit rates when models have them (#4303)", async () => {
    stubServerApi({
      "v1.system.execution-options.$get": vi.fn(async () => ({
        providers: [],
        models: [
          {
            model: "uncensored/a",
            displayName: "A",
            isDefault: true,
            modelInfo: {
              creditsPer1M: { input: 3894, output: 19470, cachedInput: 389 },
            },
          },
          { model: "uncensored/b", displayName: "B", isDefault: false },
        ],
        selectedOnlyModels: [],
      })),
    });

    await runCommand(["provider", "models", "uncensored"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Models for uncensored:",
      "",
      [
        "Model         Name  Default  Credits per 1M tokens",
        "------------  ----  -------  ---------------------------------",
        "uncensored/a  A     *        in 3894, out 19470, cached in 389",
        "uncensored/b  B",
      ].join("\n"),
      "",
    ]);
  });

  it("room-cli provider models includes a matching selected-only model", async () => {
    const get = vi.fn(async () => ({
      providers: [],
      models: [
        {
          model: "claude-haiku-4-5",
          displayName: "Claude Haiku 4.5",
          isDefault: true,
        },
      ],
      selectedOnlyModels: [
        {
          model: "claude-opus-4-6",
          displayName: "Claude Opus 4.6",
          isDefault: false,
        },
      ],
    }));
    stubServerApi({ "v1.system.execution-options.$get": get });

    await runCommand(
      [
        "provider",
        "models",
        "claude-code",
        "--selected-model",
        "claude-opus-4-6",
      ],
      register,
    );

    expect(get).toHaveBeenCalledWith({
      query: {
        providerId: "claude-code",
      },
    });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Models for claude-code:",
      "",
      "Model             Name              Default\n----------------  ----------------  -------\nclaude-opus-4-6   Claude Opus 4.6\nclaude-haiku-4-5  Claude Haiku 4.5  *",
      "",
    ]);
  });

  it("room-cli provider models says how to sign in when a provider has no models", async () => {
    stubServerApi({
      "v1.system.execution-options.$get": vi.fn(async () => ({
        providers: [
          {
            id: "pi",
            strings: {
              signInHint: "Run `pi`, type /login, and pick a provider.",
            },
          },
        ],
        models: [],
        selectedOnlyModels: [],
        modelLoadError: null,
      })),
    });

    await runCommand(["provider", "models", "pi"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "No models available. Run `pi`, type /login, and pick a provider.",
    ]);
  });

  it("room-cli provider models shows the agent's update steps, not its sign-in, when its CLI looks out of date", async () => {
    const updateHint =
      "Cursor returned no models. Your Cursor CLI may be out of date. Run `cursor-agent update`, then restart Cloudroom.";
    const result = vi.fn(async () => ({
      providers: [
        {
          id: "acp-cursor",
          strings: {
            signInHint: "Run `cursor-agent login` on the machine to sign in.",
          },
        },
      ],
      models: [],
      selectedOnlyModels: [],
      modelLoadError: {
        providerId: "acp-cursor",
        code: "failed",
        canRestart: true,
        updateHint,
      },
    }));
    stubServerApi({
      "v1.system.execution-options.$get": result,
      "v1.system.execution-options.restart.$post": result,
    });

    await runCommand(["provider", "models", "acp-cursor"], register);
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      `No models available. ${updateHint}`,
    ]);
    await expect(
      runCommand(["provider", "models", "acp-cursor", "--restart"], register),
    ).rejects.toThrow("process.exit:1");
    expect(console.error).toHaveBeenCalledWith(
      `Error: Model discovery still failed for acp-cursor: ${updateHint}`,
    );
  });

  it("room-cli provider models says why a broken, slow, unloaded or offline agent has no models, and asks to sign in only when it is signed out (#3519)", async () => {
    const broken = {
      code: "failed",
      canRestart: true,
      detail: "mise ERROR No version is set for shim: codex",
    };
    let modelLoadError: Record<string, unknown> = broken;
    const result = vi.fn(async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          strings: { signInHint: "Run `codex` on the machine to sign in." },
        },
      ],
      models: [],
      selectedOnlyModels: [],
      modelLoadError: { providerId: "codex", ...modelLoadError },
    }));
    stubServerApi({
      "v1.system.execution-options.$get": result,
      "v1.system.execution-options.restart.$post": result,
    });
    await expect(
      runCommand(["provider", "models", "codex", "--restart"], register),
    ).rejects.toThrow("process.exit:1");
    expect(console.error).toHaveBeenCalledWith(
      `Error: Model discovery still failed for codex: ${broken.detail}`,
    );
    modelLoadError = { code: "failed", hostUnavailable: "suspended" };
    await expect(
      runCommand(["provider", "models", "codex", "--restart"], register),
    ).rejects.toThrow("process.exit:1");
    expect(console.error).toHaveBeenCalledWith(
      "Error: Model discovery still failed for codex: the machine is suspended. Resume it with `room-cli machine resume <machine>`, then try again",
    );
    for (const error of [
      broken,
      { code: "timeout" },
      { code: "provider_unavailable" },
      { code: "auth_required" },
      { code: "failed", hostUnavailable: "disconnected" },
      { code: "failed", hostUnavailable: "suspended" },
    ]) {
      modelLoadError = error;
      await runCommand(["provider", "models", "codex"], register);
    }

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "No models available. Codex can't list models: its CLI failed to start or answer. Its error: mise ERROR No version is set for shim: codex",
      "No models available. Codex can't list models: its CLI timed out.",
      "No models available. Codex can't list models: its plugin failed to load.",
      "No models available. Run `codex` on the machine to sign in.",
      // An offline or suspended machine says how to bring it back (#3519).
      "No models available. Codex can't list models: the machine is offline. Check that it is awake, online and running Cloudroom, then try again.",
      "No models available. Codex can't list models: the machine is suspended. Resume it with `room-cli machine resume <machine>`, then try again.",
    ]);
  });

  it("room-cli provider models routes through an environment", async () => {
    const get = vi.fn(async () => ({
      providers: [],
      models: [],
      selectedOnlyModels: [],
      modelLoadError: null,
    }));
    stubServerApi({ "v1.system.execution-options.$get": get });

    await runCommand(
      ["provider", "models", "codex", "--environment", "env-remote", "--json"],
      register,
    );

    expect(get).toHaveBeenCalledWith({
      query: { environmentId: "env-remote", providerId: "codex" },
    });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual(["[]"]);
  });

  it("room-cli provider models lists the calling thread's project, or --project (#1236)", async () => {
    // A project whose folder moved lists nothing; the machine lists gpt-5.
    const get = vi.fn(async (args: { query: { projectId?: string } }) => ({
      providers: [],
      models: args.query.projectId
        ? []
        : [{ model: "gpt-5", displayName: "GPT-5", isDefault: true }],
      selectedOnlyModels: [],
      modelLoadError: null,
    }));
    stubServerApi({ "v1.system.execution-options.$get": get });
    vi.stubEnv("ROOM_PROJECT_ID", "proj-env");

    await runCommand(
      ["provider", "models", "acp-opencode", "--json"],
      register,
    );
    await runCommand(
      [
        "provider",
        "models",
        "acp-opencode",
        "--project",
        "proj-flag",
        "--json",
      ],
      register,
    );

    expect(get).toHaveBeenNthCalledWith(1, {
      query: { providerId: "acp-opencode", projectId: "proj-env" },
    });
    expect(get).toHaveBeenNthCalledWith(2, {
      query: { providerId: "acp-opencode" },
    });
    expect(get).toHaveBeenNthCalledWith(3, {
      query: { providerId: "acp-opencode", projectId: "proj-flag" },
    });
    expect(get).toHaveBeenCalledTimes(3);
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      JSON.stringify(
        [{ model: "gpt-5", displayName: "GPT-5", isDefault: true }],
        null,
        2,
      ),
      "[]",
    ]);
  });

  it("rejects simultaneous machine and environment selectors", async () => {
    await expect(
      runCommand(
        [
          "provider",
          "list",
          "--host",
          "builder",
          "--environment",
          "env-remote",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(console.error).toHaveBeenCalledWith(
      "Error: Cannot combine --machine or --host with --environment; the environment already selects its machine.",
    );
  });
});
