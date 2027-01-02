import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  customAcpAgentDefinition,
  formatCustomAcpProviderId,
  parseCustomAcpAgents,
  type CustomAcpAgent,
} from "./agents.js";
import { acpProviderDeclaration } from "./declaration.js";
import { KNOWN_ACP_AGENTS, RESERVED_ACP_PROVIDER_IDS } from "./known-agents.js";
import { experimental_acpLaunchSpecSchema } from "@cloudroom/plugin-sdk/provider-bridge/acp";

const reserved = RESERVED_ACP_PROVIDER_IDS;

describe("parseCustomAcpAgents", () => {
  it("keeps a well-formed agent and defaults what it left out", () => {
    const parsed = parseCustomAcpAgents({
      entries: [{ id: "amp", displayName: "Amp", command: "amp" }],
      reservedProviderIds: reserved,
    });

    expect(parsed.problems).toEqual([]);
    expect(parsed.agents).toEqual([
      {
        id: "amp",
        displayName: "Amp",
        command: "amp",
        args: [],
        env: {},
        supportsManualCompaction: false,
      },
    ]);
  });

  it("reports a malformed entry, a shadowed built-in, and a duplicate", () => {
    const parsed = parseCustomAcpAgents({
      entries: [
        { id: "Bad Slug", displayName: "x", command: "x" },
        { id: "cursor", displayName: "Mine", command: "mine" },
        { id: "amp", displayName: "Amp", command: "amp" },
        { id: "amp", displayName: "Amp again", command: "amp" },
      ],
      reservedProviderIds: reserved,
    });

    expect(parsed.agents.map((agent) => agent.id)).toEqual(["amp"]);
    expect(parsed.problems).toHaveLength(3);
    expect(parsed.problems[1]).toContain(
      'resolves to built-in provider "acp-cursor"',
    );
    expect(parsed.problems[2]).toContain("configured more than once");
  });

  it("rejects the legacy logo field the setting never had", () => {
    const parsed = parseCustomAcpAgents({
      entries: [
        {
          id: "amp",
          displayName: "Amp",
          command: "amp",
          logo: "/home/user/amp.svg",
        },
      ],
      reservedProviderIds: reserved,
    });

    expect(parsed.agents).toEqual([]);
    expect(parsed.problems[0]).toContain("is not a valid agent");
  });

  it("only accepts entries whose launch spec the bridge will parse", () => {
    const parsed = parseCustomAcpAgents({
      entries: [
        {
          id: "amp",
          displayName: "Amp",
          command: "amp",
          args: ["acp"],
          env: { AMP_TOKEN: "x" },
          modelCli: { listArgs: ["--models"], primaryModels: ["amp-1"] },
          reasoningCli: {
            flag: "--effort",
            supportedLevels: ["low", "high"],
            levelValues: { low: "cheap", high: "deep" },
            defaultLevel: "high",
          },
          nativeReasoning: {
            configId: "effort",
            supportedLevels: ["medium"],
            levelValues: { medium: "balanced" },
          },
          nativeSkillRoots: { user: [".amp/skills"], project: [".amp"] },
          permissionCli: { full: ["--dangerous"] },
          permissionEnv: { full: { AMP_MODE: "yolo" } },
        },
      ],
      reservedProviderIds: reserved,
    });

    expect(parsed.problems).toEqual([]);
    const [agent] = parsed.agents;
    if (agent === undefined) throw new Error("expected the agent to parse");
    const launch = customAcpAgentDefinition(agent).launch;
    expect(experimental_acpLaunchSpecSchema.safeParse(launch).success).toBe(
      true,
    );
    expect(launch.nativeSkillRoots).toEqual({
      user: [".amp/skills"],
      project: [".amp"],
    });
    expect(launch.permissionEnv).toEqual({ full: { AMP_MODE: "yolo" } });
  });

  it.each([
    ["an absolute skill root", { nativeSkillRoots: { user: ["/etc/skills"] } }],
    [
      "a level outside bb's ladder",
      { reasoningCli: { flag: "-e", supportedLevels: ["turbo"] } },
    ],
    [
      "a default level it does not support",
      {
        reasoningCli: {
          flag: "-e",
          supportedLevels: ["low"],
          defaultLevel: "high",
        },
      },
    ],
    ["an unknown skill-root shape", { nativeSkillRoots: { argFlag: "-s" } }],
    ["a permission env without a mode", { permissionEnv: {} }],
  ])("rejects %s", (_label, extra) => {
    const parsed = parseCustomAcpAgents({
      entries: [{ id: "amp", displayName: "Amp", command: "amp", ...extra }],
      reservedProviderIds: reserved,
    });

    expect(parsed.agents).toEqual([]);
    expect(parsed.problems).toHaveLength(1);
  });
});

describe("customAcpAgentDefinition", () => {
  it("carries the launch spec and drops a model CLI with nothing to list", () => {
    const [agent] = parseCustomAcpAgents({
      entries: [
        {
          id: "amp",
          displayName: "Amp",
          command: "amp",
          args: ["acp"],
          env: { AMP_TOKEN: "x" },
          cwd: "/srv/amp",
          modelCli: { listArgs: [], primaryModels: [] },
          supportsManualCompaction: true,
        },
      ],
      reservedProviderIds: reserved,
    }).agents;
    if (agent === undefined) throw new Error("expected the agent to parse");
    const definition = customAcpAgentDefinition(agent);

    expect(definition.id).toBe(formatCustomAcpProviderId("amp"));
    expect(definition.launch).toEqual({
      displayName: "Amp",
      command: "amp",
      args: ["acp"],
      env: { AMP_TOKEN: "x" },
      cwd: "/srv/amp",
    });
    expect(definition.supportsManualCompaction).toBe(true);
    expect(definition.fork).toBe("none");
  });
});

describe("acpProviderDeclaration", () => {
  it("declares a configured agent's native skill roots", () => {
    const [agent] = parseCustomAcpAgents({
      entries: [
        {
          id: "amp",
          displayName: "Amp",
          command: "amp",
          nativeSkillRoots: { user: [".amp/skills"], project: [".amp"] },
        },
      ],
      reservedProviderIds: reserved,
    }).agents;
    if (agent === undefined) throw new Error("expected the agent to parse");

    const declaration = acpProviderDeclaration(customAcpAgentDefinition(agent));
    expect(declaration.experimental_nativeSkillRoots).toEqual({
      user: [".amp/skills"],
      project: [".amp"],
    });
  });

  it("declares no skill roots for an agent that names none", () => {
    for (const agent of KNOWN_ACP_AGENTS) {
      if (agent.launch.nativeSkillRoots !== undefined) continue;
      expect(
        acpProviderDeclaration(agent).experimental_nativeSkillRoots,
      ).toBeUndefined();
    }
  });

  it("starts fx in ask mode for Manual and in full access only for Full", () => {
    const fx = KNOWN_ACP_AGENTS.find((agent) => agent.id === "acp-fx");
    expect(fx?.launch.env).not.toHaveProperty("FX_PERMISSION_MODE");
    expect(fx?.launch.permissionEnv).toEqual({
      full: { FX_PERMISSION_MODE: "full-access" },
      workspaceWrite: { FX_PERMISSION_MODE: "ask" },
    });
  });

  it("groups every agent under the acp family instead of an id prefix", () => {
    for (const agent of KNOWN_ACP_AGENTS) {
      expect(acpProviderDeclaration(agent).family).toBe("acp");
    }
  });

  it("declares each known agent's own fork support and dialect", () => {
    const byId = new Map(
      KNOWN_ACP_AGENTS.map((agent) => [
        agent.id,
        acpProviderDeclaration(agent),
      ]),
    );

    expect(byId.get("acp-cursor")?.capabilities.fork).toBe("none");
    expect(byId.get("acp-grok")?.capabilities.fork).toBe("none");
    expect(byId.get("acp-opencode")?.capabilities.fork).toBe("tip");
    expect(byId.get("acp-cursor")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "cursor",
      parameterizedModelPicker: true,
      primaryModels: [
        "default",
        "grok-*-beta",
        "grok-*",
        "gpt-*-sol",
        "claude-opus-*",
        "claude-fable-*",
        "composer-*",
      ],
      reasoningProbePriorityModelIds: ["grok-4.6", "grok-4.5"],
      acpLaunchSpec: {
        command: "cursor-agent",
        args: ["--disable-project-configs", "--trust", "acp"],
        modelCli: {
          listArgs: ["--list-models"],
          primaryModels: [],
        },
      },
    });
    expect(byId.get("acp-grok")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "grok",
    });
    expect(byId.get("acp-opencode")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "opencode",
    });
    expect(byId.get("acp-kimi")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "kimi",
      // The global mirror; the bridge swaps in code.kimi.com on a machine in mainland China (#4396).
      acpInstaller: {
        scriptUrl: "https://code.kimi.ai/kimi-code/install.sh",
        powershellUrl: "https://code.kimi.ai/kimi-code/install.ps1",
      },
    });
    expect(byId.get("acp-openclaw")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "openclaw",
      acpInstaller: {
        scriptUrl: "https://openclaw.ai/install.sh",
        powershellUrl: "https://openclaw.ai/install.ps1",
        args: ["--no-onboard"],
        powershellArgs: ["-NoOnboard"],
      },
    });
    expect(byId.get("acp-droid")?.experimental_bridgeOptions).toMatchObject({
      acpInstaller: {
        scriptUrl: "https://app.factory.ai/cli",
        powershellUrl: "https://app.factory.ai/cli/windows",
      },
    });
    expect(byId.get("acp-fx")?.experimental_bridgeOptions).toMatchObject({
      acpDialect: "fx",
      acpInstaller: {
        scriptUrl: "https://fx.sh/setup.sh",
      },
    });
    expect(byId.get("acp-fx")?.maintenance?.installation).toBe(true);
    const hermesCommit = "a6d60eda2aa6d0bf59189a79647ca8e35600a141";
    const hermesScripts = `https://raw.githubusercontent.com/NousResearch/hermes-agent/${hermesCommit}/scripts`;
    expect(
      byId.get("acp-hermes-agent")?.experimental_bridgeOptions,
    ).toMatchObject({
      acpMinimumVersion: "0.23.6",
      // Pinned and hash-checked, with the same commit passed on (#3823).
      acpInstaller: {
        scriptUrl: `${hermesScripts}/install.sh`,
        scriptSha256:
          "8d965a522cc93defb2690c3928591fb0a2a8b85e8ed727efe385cf868a89068a",
        powershellUrl: `${hermesScripts}/install.ps1`,
        powershellSha256:
          "956ffc4d1268ea470bfbbd610666fa3190caaeb7ccd1395a05ee33832775dca5",
        args: [
          "--non-interactive",
          "--skip-browser",
          "--skip-computer-use",
          "--commit",
          hermesCommit,
        ],
        powershellArgs: [
          "-NonInteractive",
          "-SkipBrowser",
          "-SkipComputerUse",
          "-Commit",
          hermesCommit,
        ],
      },
    });
    // The host daemon ships both scripts, so a bump must replace them too.
    const bundled: Record<string, string> = JSON.parse(
      readFileSync(
        new URL(
          "../../../apps/host-daemon/src/bundled-installers.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    expect(
      Object.values(bundled).map((script) =>
        createHash("sha256").update(script).digest("hex"),
      ),
    ).toEqual(Object.keys(bundled));
    expect(Object.keys(bundled)).toEqual([
      "8d965a522cc93defb2690c3928591fb0a2a8b85e8ed727efe385cf868a89068a",
      "956ffc4d1268ea470bfbbd610666fa3190caaeb7ccd1395a05ee33832775dca5",
    ]);
    // Agent Zero: its release commit, hash-checked, and variables that make the script install that release (#6175).
    const a0 = `https://raw.githubusercontent.com/agent0ai/a0-connector/9e0b625990f9d52e0fb23ea19218ef6c86440b86`;
    const a0Installer = byId.get("acp-agent-zero")?.experimental_bridgeOptions
      ?.acpInstaller as Record<string, Record<string, string>>;
    expect(a0Installer).toMatchObject({
      scriptUrl: `${a0}/install.sh`,
      scriptSha256:
        "017f4a9c3867409898561699526d8047a4255f32ebf21217bf24bf18160f1ea6",
      powershellUrl: `${a0}/install.ps1`,
      powershellSha256:
        "4b525efe4a3c52df47e2d28f404adce5ede7ccfd8a328323b7a55203af320bc0",
      // Its script's own downloads (uv, both lists) stay on https; Hermes checks its own by hash.
      httpsOnlyDownloads: true,
    });
    expect(
      byId.get("acp-hermes-agent")?.experimental_bridgeOptions?.acpInstaller,
    ).not.toHaveProperty("httpsOnlyDownloads");
    for (const env of [a0Installer.env, a0Installer.powershellEnv]) {
      expect(env).toMatchObject({
        A0_PACKAGE_SPEC: `a0 @ https://github.com/agent0ai/a0-connector/archive/9e0b625990f9d52e0fb23ea19218ef6c86440b86.zip`,
        A0_RUNTIME_CONSTRAINTS: `${a0}/constraints/a0-runtime.txt`,
        A0_BUILD_CONSTRAINTS: `${a0}/constraints/a0-build.txt`,
      });
      expect(env?.["UV_INSTALL_URL"]).toMatch(
        /^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/0\.13\.4\/uv-installer\.(?:sh|ps1)$/u,
      );
    }
    expect(
      byId.get("acp-opencode")?.capabilities.supportsManualCompaction,
    ).toBe(true);
    expect(
      byId.get("acp-antigravity")?.capabilities.supportsManualCompaction,
    ).toBe(true);
    expect(byId.get("acp-cursor")?.capabilities.supportsManualCompaction).toBe(
      false,
    );
  });

  it("pins which agents offer Manual, so each one is a deliberate choice", () => {
    // Local ACP agents run with no OS sandbox, so Manual is only as strong as the agent's own approvals
    // (docs/scopes/security.md). A new agent, or a change to an agent's modes, must update this list on purpose.
    const full = ["full"];
    const manual = ["accept-edits", "full"];
    expect(
      Object.fromEntries(
        KNOWN_ACP_AGENTS.map((agent) => [
          agent.id,
          acpProviderDeclaration(agent).capabilities.permissionModes,
        ]),
      ),
    ).toEqual({
      "acp-antigravity": manual,
      "acp-cursor": manual,
      "acp-opencode": full,
      "acp-omp": manual,
      "acp-dsh": manual,
      "acp-grok": manual,
      "acp-fx": manual,
      "acp-hermes-agent": manual,
      "acp-openclaw": manual,
      "acp-devin": full,
      "acp-droid": manual,
      "acp-kilo": manual,
      "acp-cline": manual,
      "acp-kimi": manual,
      "acp-agent-zero": full,
    });
  });

  it("keeps each agent's own reasoning ladder and installed-only visibility", () => {
    const grok = acpProviderDeclaration(
      KNOWN_ACP_AGENTS.find((agent) => agent.id === "acp-grok")!,
    );
    expect(grok.capabilities.reasoningLevels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(grok.experimental_visibility).toBeUndefined();
    expect(grok.strings?.signInCommand).toBe("grok login");
    expect(grok.experimental_modelDiscoveryRestart).toBe(true);

    const cursor = acpProviderDeclaration(
      KNOWN_ACP_AGENTS.find((agent) => agent.id === "acp-cursor")!,
    );
    expect(cursor.capabilities.reasoningLevels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(cursor.experimental_visibility).toBeUndefined();
    expect(cursor.strings?.signInCommand).toBe("cursor-agent login");
    expect(cursor.experimental_modelDiscoveryRestart).toBe(true);
    expect(cursor.maintenance?.usage).toBe(true);
    expect(cursor.maintenance?.installation).toBe(true);

    // An opencode.json edit shows only after `--restart` (#1236).
    const opencode = acpProviderDeclaration(
      KNOWN_ACP_AGENTS.find((agent) => agent.id === "acp-opencode")!,
    );
    expect(opencode.experimental_modelDiscoveryRestart).toBe(true);
    // A project's opencode.json can hide providers, so it lists per project; so does its fork Kilo.
    expect(opencode.models).toEqual({ scope: "workspace" });
    expect(
      acpProviderDeclaration(
        KNOWN_ACP_AGENTS.find((agent) => agent.id === "acp-kilo")!,
      ).models,
    ).toEqual({ scope: "workspace" });
    expect(cursor.models).toEqual({ scope: "host" });
  });

  it("gives a configured agent honest copy when it names no sign-in command", () => {
    const declaration = acpProviderDeclaration(
      customAcpAgentDefinition({
        id: "amp",
        displayName: "Amp",
        command: "amp",
        args: [],
        env: {},
        supportsManualCompaction: false,
      }),
    );

    expect(declaration.strings?.signInHint).toBe(
      "Sign in to Amp on the machine, then reload.",
    );
    expect(declaration.maintenance?.usage).toBe(false);
  });
});
