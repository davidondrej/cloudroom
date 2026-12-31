import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LOOP_GRANT_ENV, loopGrant } from "@cloudroom/config/caller-proof";
import {
  heartbeatSession,
  markThreadDeleted,
  setExperiments,
  setThreadExecutionOverride,
  updateHost,
} from "@cloudroom/db";
import {
  defaultExperiments,
  encodeClientTurnRequestIdNumber,
  turnScope,
} from "@cloudroom/domain";
import { validatePluginProviderDeclaration } from "@cloudroom/plugin-sdk/internal/host-policy";
import type { PluginAgentConfigurationContext } from "@cloudroom/plugin-sdk";
import { buildPluginProviderRegistration } from "../../src/services/providers/plugin-provider-registration.js";
import type { DiscoveredSkill } from "@cloudroom/host-daemon-contract";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import { readSkillTreeManifest } from "../../src/services/skills/injected-skills.js";
import type { PluginAgentToolContribution } from "../../src/services/plugins/plugin-service.js";
import { cloudroomSystemPrompt } from "../../src/services/threads/custom-instructions.js";
import { resolveThreadRuntimeCommandConfig } from "../../src/services/threads/thread-runtime-config.js";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import {
  buildExecutionOptions,
  buildThreadStartCommand,
  prepareTurnSubmitCommandPayload,
} from "../../src/services/threads/thread-commands.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import {
  registerHostRpcResponder,
  type HostRpcResponder,
} from "../helpers/host-rpc.js";
import {
  configuredAcpProvider,
  stubHostArtifact,
} from "../helpers/provider-registry.js";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import type { TestAppHarness } from "../helpers/test-app.js";
import { textInput } from "../helpers/prompt-input.js";
import { withTestHarness } from "../helpers/test-app.js";

interface WriteRuntimeSkillArgs {
  name: string;
  rootPath: string;
}

async function writeRuntimeSkill(args: WriteRuntimeSkillArgs): Promise<string> {
  const sourceRootPath = path.join(args.rootPath, args.name);
  await mkdir(sourceRootPath, { recursive: true });
  await writeFile(
    path.join(sourceRootPath, "SKILL.md"),
    [
      "---",
      `name: ${args.name}`,
      `description: Use ${args.name} when server runtime tests run.`,
      "---",
      "",
      "# Test Skill",
      "",
    ].join("\n"),
    "utf8",
  );
  return sourceRootPath;
}

interface WriteWorkspaceAgentInstructionsArgs {
  content: string;
  workspacePath: string;
}

interface WriteDataDirAgentInstructionsArgs {
  content: string;
  dataDir: string;
}

async function writeDataDirAgentInstructions(
  args: WriteDataDirAgentInstructionsArgs,
): Promise<void> {
  await writeFile(path.join(args.dataDir, "AGENTS.md"), args.content, "utf8");
}

async function writeWorkspaceAgentInstructions(
  args: WriteWorkspaceAgentInstructionsArgs,
): Promise<void> {
  const roomDir = path.join(args.workspacePath, ".bb");
  await mkdir(roomDir, { recursive: true });
  await writeFile(path.join(roomDir, "AGENTS.md"), args.content, "utf8");
}

function registerRemoteRuntimeFileResponder(
  harness: TestAppHarness,
  args: {
    files: ReadonlyMap<string, string>;
    hostId: string;
    sessionId: string;
    sharedSkills?: DiscoveredSkill[];
    readErrorCode?: string;
  },
): HostRpcResponder {
  return registerHostRpcResponder(harness, {
    hostId: args.hostId,
    sessionId: args.sessionId,
    handle: ({ command }) => {
      if (command.type === "host.list_files") {
        const prefix = `${command.path}${path.sep}`;
        const files = [...args.files.keys()]
          .filter((filePath) => filePath.startsWith(prefix))
          .map((filePath) => path.relative(command.path, filePath))
          .filter((relativePath) => {
            const segments = relativePath.split(path.sep);
            return segments.length === 2 && segments[1] === "SKILL.md";
          })
          .sort()
          .slice(0, command.limit)
          .map((relativePath) => ({
            name: path.basename(relativePath),
            path: relativePath.split(path.sep).join("/"),
          }));
        return { ok: true, result: { files, truncated: false } };
      }
      if (command.type === "host.read_file") {
        const content = args.files.get(command.path);
        if (content === undefined) {
          return {
            ok: false,
            errorCode: args.readErrorCode ?? "ENOENT",
            errorMessage: `Path does not exist: ${command.path}`,
          };
        }
        const bytes = Buffer.from(content, "utf8");
        return {
          ok: true,
          result: {
            path: command.path,
            content,
            contentEncoding: "utf8",
            sha256: createHash("sha256").update(bytes).digest("hex"),
            sizeBytes: bytes.length,
          },
        };
      }
      if (command.type === "host.list_skills") {
        return {
          ok: true,
          result: { skills: args.sharedSkills ?? [] },
        };
      }
      throw new Error(`Unexpected remote runtime RPC ${command.type}`);
    },
  });
}

describe("thread runtime config", () => {
  it("carries a configured ACP agent's launch spec on thread start and turn submit", async () => {
    await withTestHarness(
      {
        extraProviders: [
          await configuredAcpProvider({
            id: "custom",
            displayName: "Custom ACP",
            command: "custom-agent",
            args: ["serve"],
            env: { CUSTOM_AGENT_TOKEN: "token" },
            cwd: "/agent-home",
            modelCli: {
              listArgs: ["models", "list"],
              selectFlag: "--model",
              primaryModels: ["model-a"],
            },
          }),
        ],
      },
      async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "host-runtime-custom-acp",
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: "/tmp/custom-acp",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: "acp-custom",
        });
        seedThreadRuntimeState(harness.deps, {
          environmentId: environment.id,
          providerThreadId: "provider-custom",
          threadId: thread.id,
        });
        const execution = {
          model: "model-a",
          permissionMode: "accept-edits",
          reasoningLevel: "medium",
          serviceTier: "default",
          source: "client/turn/requested",
        } as const;
        const expectedSpec = {
          displayName: "Custom ACP",
          command: "custom-agent",
          args: ["serve"],
          env: { CUSTOM_AGENT_TOKEN: "token" },
          cwd: "/agent-home",
          modelCli: {
            listArgs: ["models", "list"],
            selectFlag: "--model",
            primaryModels: ["model-a"],
          },
        };

        const startCommand = await buildThreadStartCommand(harness.deps, {
          environment,
          execution,
          fork: null,
          permissionEscalation: "ask",
          input: textInput("hello"),
          projectId: project.id,
          providerId: "acp-custom",
          requestId: encodeClientTurnRequestIdNumber({ value: 101 }),
          syncGeneratedTitle: false,
          thread,
        });
        expect(startCommand.bridgeLaunch.providerOptions).toMatchObject({
          acpLaunchSpec: expectedSpec,
        });
        expect(startCommand.dynamicTools).toEqual([
          expect.objectContaining({
            name: "update_environment_directory",
          }),
        ]);
        expect(startCommand.instructions).toContain(
          "update_environment_directory",
        );

        const submitCommand = await prepareTurnSubmitCommandPayload(
          harness.deps,
          {
            environment,
            execution,
            permissionEscalation: "ask",
            input: textInput("continue"),
            target: { mode: "start" },
            thread,
          },
        );
        expect(submitCommand.bridgeLaunch.providerOptions).toMatchObject({
          acpLaunchSpec: expectedSpec,
        });
        expect(
          submitCommand.resumeContext.bridgeLaunch.providerOptions,
        ).toMatchObject({ acpLaunchSpec: expectedSpec });
        expect(submitCommand.resumeContext.dynamicTools).toEqual([
          expect.objectContaining({
            name: "update_environment_directory",
          }),
        ]);
        expect(submitCommand.resumeContext.instructions).toContain(
          "update_environment_directory",
        );
      },
    );
  });

  it("starts an agent run only on machines where its command can exist (#1884, #3111)", async () => {
    const windowsCommand = "C:\\Users\\me\\AppData\\Roaming\\npm\\my-agent.cmd";
    await withTestHarness(
      {
        extraProviders: [
          await configuredAcpProvider({
            id: "shim",
            displayName: "Devin",
            command: process.execPath,
            args: ["/Users/me/shim.mjs"],
          }),
          await configuredAcpProvider({
            id: "win",
            displayName: "My Agent",
            command: windowsCommand,
          }),
        ],
      },
      async (harness) => {
        const start = (hostId: string, providerId = "acp-shim") => {
          const { project } = seedProjectWithSource(harness.deps, { hostId });
          const environment = seedEnvironment(harness.deps, {
            hostId,
            projectId: project.id,
          });
          return buildThreadStartCommand(harness.deps, {
            environment,
            execution: {
              model: "acp-default",
              permissionMode: "full",
              reasoningLevel: "medium",
              serviceTier: "default",
              source: "client/turn/requested",
            },
            fork: null,
            permissionEscalation: "ask",
            input: textInput("hello"),
            projectId: project.id,
            providerId,
            requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
            syncGeneratedTitle: false,
            thread: seedThread(harness.deps, {
              projectId: project.id,
              environmentId: environment.id,
              providerId,
            }),
          });
        };
        const { host } = seedHostSession(harness.deps, { id: "host-mac" });
        seedPrimaryHost(harness.deps, host.id);
        seedHostSession(harness.deps, {
          id: "host-linux",
          name: "linux-box",
          platform: "linux",
        });
        seedHostSession(harness.deps, { id: "host-win", platform: "win32" });

        expect(
          (await start("host-mac")).bridgeLaunch.providerOptions,
        ).toMatchObject({ acpLaunchSpec: { command: process.execPath } });
        await expect(start("host-linux")).rejects.toThrow(
          `can't start on linux-box: its plugin (provider-acp) runs the agent with this computer's Cloudroom app (${process.execPath}), which only exists here. Use provider "acp-devin" there instead.`,
        );
        expect(
          (await start("host-win", "acp-win")).bridgeLaunch.providerOptions,
        ).toMatchObject({ acpLaunchSpec: { command: windowsCommand } });
        await expect(start("host-linux", "acp-win")).rejects.toThrow(
          `My Agent (provider "acp-win") can't start on linux-box: it launches from the Windows path ${windowsCommand}, which only works on Windows. Change that path to one that exists on linux-box or to a command on its PATH (for a custom agent: ACP providers → Custom agents), or start it on a Windows computer.`,
        );
      },
    );
  });

  it.each([
    {
      expectedSpec: {
        displayName: "opencode",
        command: "opencode",
        args: ["acp"],
        env: {},
      },
      providerId: "acp-opencode",
      requestedModel: "opencode/default",
    },
    {
      expectedSpec: {
        displayName: "Grok Build",
        command: "grok",
        args: ["agent", "stdio"],
        env: {},
        modelCli: {
          listArgs: ["models"],
          selectFlag: "--model",
          primaryModels: ["grok-4.5", "grok-composer-2.5-fast"],
        },
        permissionCli: {
          full: ["--always-approve"],
          insertAfterArgs: 1,
        },
        reasoningCli: {
          flag: "--reasoning-effort",
          supportedLevels: ["low", "medium", "high"],
          levelValues: {
            none: "low",
            xhigh: "high",
            ultracode: "high",
            max: "high",
          },
          defaultLevel: "high",
        },
      },
      providerId: "acp-grok",
      requestedModel: "grok-4.5",
    },
    {
      expectedSpec: {
        displayName: "Hermes Agent",
        command: "hermes",
        args: ["acp"],
        env: {},
        nativeReasoning: {
          configId: "reasoning_effort",
          supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
          defaultLevel: "medium",
        },
      },
      providerId: "acp-hermes-agent",
      requestedModel: "acp-default",
    },
  ])(
    "carries plugin-declared ACP launch specs for $providerId in bridge options",
    async ({ expectedSpec, providerId, requestedModel }) => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: `host-runtime-known-${providerId}`,
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: "/tmp/known-acp",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId,
        });
        seedThreadRuntimeState(harness.deps, {
          environmentId: environment.id,
          providerThreadId: `provider-${providerId}`,
          threadId: thread.id,
        });
        const execution = {
          model: requestedModel,
          permissionMode: "accept-edits",
          reasoningLevel: "medium",
          serviceTier: "default",
          source: "client/turn/requested",
        } as const;

        const startCommand = await buildThreadStartCommand(harness.deps, {
          environment,
          execution,
          fork: null,
          permissionEscalation: "ask",
          input: textInput("hello"),
          projectId: project.id,
          providerId,
          requestId: encodeClientTurnRequestIdNumber({ value: 102 }),
          syncGeneratedTitle: false,
          thread,
        });
        expect(startCommand.bridgeLaunch.providerOptions).toMatchObject({
          acpLaunchSpec: expectedSpec,
        });
        expect(startCommand.dynamicTools).toEqual([
          expect.objectContaining({
            name: "update_environment_directory",
          }),
        ]);
        expect(startCommand.instructions).toContain(
          "update_environment_directory",
        );

        const submitCommand = await prepareTurnSubmitCommandPayload(
          harness.deps,
          {
            environment,
            execution,
            permissionEscalation: "ask",
            input: textInput("continue"),
            target: { mode: "start" },
            thread,
          },
        );
        expect(submitCommand.bridgeLaunch.providerOptions).toMatchObject({
          acpLaunchSpec: expectedSpec,
        });
        expect(
          submitCommand.resumeContext.bridgeLaunch.providerOptions,
        ).toMatchObject({ acpLaunchSpec: expectedSpec });
        expect(submitCommand.resumeContext.dynamicTools).toEqual([
          expect.objectContaining({
            name: "update_environment_directory",
          }),
        ]);
        expect(submitCommand.resumeContext.instructions).toContain(
          "update_environment_directory",
        );
      });
    },
  );

  it.each([
    {
      childProviderId: "codex",
      expectedPermissionMode: "full",
      parentProviderId: null,
      name: "defaults root-thread execution permission mode to full",
      requestedModel: "gpt-5",
    },
    {
      childProviderId: "codex",
      expectedPermissionMode: "full",
      parentProviderId: "codex",
      name: "defaults child execution permission mode to full without parent history or project defaults",
      requestedModel: "gpt-5",
    },
    {
      childProviderId: "pi",
      expectedPermissionMode: "full",
      parentProviderId: "pi",
      name: "defaults Pi child execution permission mode to full",
      requestedModel: "openai-codex/gpt-5.4",
    },
  ])(
    "$name",
    async ({
      childProviderId,
      expectedPermissionMode,
      parentProviderId,
      requestedModel,
    }) => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: `host-runtime-${childProviderId}-${parentProviderId ?? "root"}`,
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
        });
        const parentThread =
          parentProviderId === null
            ? null
            : seedThread(harness.deps, {
                projectId: project.id,
                environmentId: environment.id,
                providerId: parentProviderId,
              });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          parentThreadId: parentThread?.id ?? null,
          providerId: childProviderId,
        });

        const execution = await buildExecutionOptions(
          harness.deps,
          { model: requestedModel },
          { threadId: thread.id },
        );

        expect(execution.permissionMode).toBe(expectedPermissionMode);
      });
    },
  );

  it("uses project permission defaults for child threads without parent execution history", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-managed-child-project-default-permission-mode",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const parentThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      const childThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        parentThreadId: parentThread.id,
        providerId: "codex",
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5" },
        {
          threadId: childThread.id,
          projectDefaults: {
            providerId: "codex",
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
            serviceTier: "default",
          },
        },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });

  it("inherits live parent execution permission before project defaults", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-child-parent-execution-permission-mode",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const parentThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: parentThread.id,
        environmentId: environment.id,
        providerThreadId: "provider-parent-permission-mode",
        permissionMode: "accept-edits",
      });
      const childThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        parentThreadId: parentThread.id,
        providerId: "codex",
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5" },
        {
          threadId: childThread.id,
          projectDefaults: {
            providerId: "codex",
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
            serviceTier: "default",
          },
        },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });

  it("treats ghost parent references as root-thread execution defaults", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-deleted-parent-permission-mode",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const deletedParent = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      markThreadDeleted(harness.db, harness.hub, {
        threadId: deletedParent.id,
      });
      const childThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        parentThreadId: deletedParent.id,
        providerId: "codex",
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5" },
        {
          threadId: childThread.id,
          projectDefaults: {
            providerId: "codex",
            model: "gpt-5",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
            serviceTier: "default",
          },
        },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });

  it("honors requested Manual permission mode when the provider supports it", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-permission-mode-workspace-write",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5", permissionMode: "accept-edits" },
        { threadId: thread.id },
      );

      expect(execution.permissionMode).toBe("accept-edits");
    });
  });

  it("rejects permission modes unsupported by the provider", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-permission-mode-unsupported",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "pi",
      });

      await expect(
        buildExecutionOptions(
          harness.deps,
          { model: "openai/codex-mini", permissionMode: "accept-edits" },
          { threadId: thread.id },
        ),
      ).rejects.toThrow("Provider pi only supports full permission mode.");
    });
  });

  it("narrows a mode saved before a switch to an agent that lacks it, never widening (#4368)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      // Each last ran Auto on Claude Code, then switched; a `thread tell` sends no mode.
      const switched = (providerId: string) => {
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId,
        });
        seedThreadRuntimeState(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: `provider-${providerId}`,
          permissionMode: "auto",
        });
        return thread.id;
      };

      const antigravity = await buildExecutionOptions(
        harness.deps,
        { model: "gemini-3-pro" },
        { threadId: switched("acp-antigravity") },
      );
      expect(antigravity.permissionMode).toBe("accept-edits");
      const pi = switched("pi");
      await expect(
        buildExecutionOptions(
          harness.deps,
          { model: "openai/codex-mini" },
          { threadId: pi },
        ),
      ).rejects.toThrow(
        `won't widen its access on its own: the user can send it a message with \`room-cli thread tell ${pi} --permission-mode full\``,
      );
    });
  });

  it("keeps refusing a thread still in Codex's Plan mode rather than run it without Plan (#4368)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      // An Auto Codex thread in Plan mode, switched to Antigravity.
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "acp-antigravity",
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "codex-1",
        permissionMode: "auto",
        promptMode: "plan",
      });
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "codex-1",
        sequence: 3,
        type: "turn/input/accepted",
        scope: turnScope("turn-plan"),
        data: {
          providerThreadId: "codex-1",
          clientRequestId: encodeClientTurnRequestIdNumber({ value: 1 }),
        },
      });

      await expect(
        buildExecutionOptions(
          harness.deps,
          { model: "gemini-3-pro" },
          { threadId: thread.id },
        ),
      ).rejects.toThrow(
        "Provider acp-antigravity only supports accept-edits, full permission mode.",
      );
    });
  });

  it("names the fix only on a send whose named mode would pass (#4368)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "pi",
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "pi-1",
        permissionMode: "accept-edits",
      });
      const plain = /^Provider pi only supports full permission mode\.$/;
      const run = (projectDefaults?: null) =>
        buildExecutionOptions(
          harness.deps,
          { model: "openai/codex-mini" },
          {
            threadId: thread.id,
            ...(projectDefaults === null ? { projectDefaults } : {}),
          },
        );

      // A create deletes its thread on this error, and a machine capped at Auto lowers Full back.
      await expect(run(null)).rejects.toThrow(plain);
      updateHost(harness.db, harness.hub, host.id, {
        maxPermissionMode: "auto",
      });
      await expect(run()).rejects.toThrow(plain);
    });
  });

  it.each(["none", "max"] as const)(
    "accepts %s reasoning for Pi sessions",
    async (reasoningLevel) => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: `host-runtime-pi-${reasoningLevel}-reasoning`,
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: "pi",
        });

        const execution = await buildExecutionOptions(
          harness.deps,
          {
            model: "openai-codex/gpt-5.6-luna",
            permissionMode: "full",
            reasoningLevel,
          },
          { threadId: thread.id },
        );

        expect(execution.reasoningLevel).toBe(reasoningLevel);
      });
    },
  );

  it("rejects reasoning levels unsupported by the provider", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-reasoning-level-unsupported",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });

      await expect(
        buildExecutionOptions(
          harness.deps,
          { model: "gpt-5.4", reasoningLevel: "ultracode" },
          { threadId: thread.id },
        ),
      ).rejects.toThrow(
        "Provider codex does not support ultracode reasoning level. Supported reasoning levels: low, medium, high, xhigh, max, ultra, persistent.",
      );
    });
  });

  it("serializes injected skill sources into new thread start commands", async () => {
    await withTestHarness(async (harness) => {
      const sourceRootPath = await writeRuntimeSkill({
        name: "release-notes",
        rootPath: path.join(harness.config.dataDir, "skills"),
      });
      await writeRuntimeSkill({
        name: "bb-cli",
        rootPath: harness.config.builtinSkillsRootPath,
      });
      const workspacePath = path.join(
        harness.config.dataDir,
        "runtime-skill-workspace",
      );
      const projectSourceRootPath = await writeRuntimeSkill({
        name: "project-helper",
        rootPath: path.join(workspacePath, ".bb", "skills"),
      });
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-injected-skills",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });
      const execution = await buildExecutionOptions(
        harness.deps,
        { model: "gpt-5" },
        { threadId: thread.id },
      );

      const command = await buildThreadStartCommand(harness.deps, {
        environment,
        execution,
        fork: null,
        permissionEscalation: "ask",
        input: textInput("hello"),
        projectId: project.id,
        providerId: "codex",
        requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
        syncGeneratedTitle: false,
        thread,
      });

      const sharedSkill = (name: string) => ({
        kind: "tree",
        sourceType: "builtin",
        name,
        description: expect.stringMatching(/\S/),
        treeHash: readSkillTreeManifest(
          path.join(harness.config.dataDir, "shared-skills", name),
        ).treeHash,
        entryPath: "SKILL.md",
      });
      expect(command.injectedSkillSources).toEqual([
        ...["adr-verbatim", "browser-harness", "create-loop", "decisions", "deepapi", "file-tree", "hosting", "malware-scan"].map(
          sharedSkill,
        ),
        {
          kind: "workspace-path",
          sourceType: "project",
          name: "project-helper",
          description: "Use project-helper when server runtime tests run.",
          sourceRootPath: projectSourceRootPath,
          skillFilePath: path.join(projectSourceRootPath, "SKILL.md"),
        },
        {
          kind: "tree",
          sourceType: "data-dir",
          name: "release-notes",
          description: "Use release-notes when server runtime tests run.",
          treeHash: readSkillTreeManifest(sourceRootPath).treeHash,
          entryPath: "SKILL.md",
        },
        ...["risky-changes", "self-archive", "setup-help", "storage"].map(sharedSkill),
      ]);
    });
  });

  it("carries each provider's plugin-derived options and nothing provider-named on the shared contract", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-provider-options",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });

      async function build(providerId: "codex" | "claude-code" | "pi") {
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId,
        });
        const execution = await buildExecutionOptions(
          harness.deps,
          {
            model:
              providerId === "codex"
                ? "gpt-5"
                : providerId === "pi"
                  ? "pi-model"
                  : "claude-sonnet-4-6",
          },
          { threadId: thread.id },
        );
        return buildThreadStartCommand(harness.deps, {
          environment,
          execution,
          fork: null,
          permissionEscalation: "ask",
          input: textInput("hello"),
          projectId: project.id,
          providerId,
          requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
          syncGeneratedTitle: false,
          thread,
        });
      }

      const codex = await build("codex");
      expect(codex.options.providerOptions).toEqual({
        memoryEnabled: true,
        providerSubagentsEnabled: true,
      });
      expect(codex.options.promptMode).toBeUndefined();
      expect(codex.options).not.toHaveProperty("memoryEnabled");
      expect(codex.options).not.toHaveProperty("workflowsEnabled");

      const claudeCode = await build("claude-code");
      expect(claudeCode.options.providerOptions).toEqual({
        chromeEnabled: false,
        claudeAiConnectorsEnabled: false,
        memoryEnabled: true,
        providerSubagentsEnabled: true,
        workflowsEnabled: true,
      });

      const pi = await build("pi");
      expect(pi.options.providerOptions).toEqual({});
    });
  });

  it("runs the owning plugin's options hook with the command context", async () => {
    await withTestHarness(async (harness) => {
      const pluginId = "provider-hooked";
      const registration = buildPluginProviderRegistration({
        iconHash: null,
        available: true,
        pluginId,
        declaration: validatePluginProviderDeclaration({
          id: "hooked",
          displayName: "Hooked",
          maintenance: { health: false, usage: false, installation: false },
          capabilities: {
            supportsServiceTier: false,
            supportsNativeUserQuestion: false,
            fork: "none",
            supportsManualCompaction: false,
            supportsThreadArchive: false,
            supportsThreadRename: false,
            permissionModes: ["accept-edits", "auto", "full"],
            reasoningLevels: ["medium"],
          },
          composerActions: ["plan"],
          deriveProviderOptions: (context) => ({
            seen: {
              threadId: context.threadId,
              projectId: context.projectId,
              model: context.model,
              permissionMode: context.permissionMode,
              promptMode: context.promptMode ?? null,
            },
            verbose: context.settings.verbose === true,
          }),
        }),
        readSettings: () => ({ verbose: true }),
      });
      harness.deps.providerRegistry.register({
        ...registration,
        pluginId,
        iconNames: new Set<string>(),
      });
      harness.deps.pluginHostArtifacts.set(
        pluginId,
        stubHostArtifact(pluginId),
      );

      const { host } = seedHostSession(harness.deps, {
        id: "host-provider-hook",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "hooked",
      });
      const command = await buildThreadStartCommand(harness.deps, {
        environment,
        execution: {
          model: "hook-model",
          permissionMode: "auto",
          reasoningLevel: "medium",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        fork: null,
        permissionEscalation: "ask",
        input: textInput("hello"),
        projectId: project.id,
        providerId: "hooked",
        requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
        syncGeneratedTitle: false,
        thread,
      });

      expect(command.options.providerOptions).toEqual({
        seen: {
          threadId: thread.id,
          projectId: project.id,
          model: "hook-model",
          permissionMode: "auto",
          promptMode: null,
        },
        verbose: true,
      });
    });
  });

  it("enters plan mode when the prompt starts from the provider's declared plan command", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-claude-plan",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "claude-code",
      });
      const input = [
        {
          type: "text" as const,
          text: "/plan inspect the failing test",
          mentions: [
            {
              start: 0,
              end: 5,
              resource: {
                kind: "command" as const,
                trigger: "/" as const,
                name: "plan",
                source: "command" as const,
                origin: "user" as const,
                label: "plan",
                argumentHint: null,
              },
            },
          ],
        },
      ];

      const command = await buildThreadStartCommand(harness.deps, {
        environment,
        execution: {
          model: "claude-sonnet-4-6",
          permissionMode: "accept-edits",
          reasoningLevel: "medium",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        fork: null,
        permissionEscalation: "ask",
        input,
        projectId: project.id,
        providerId: "claude-code",
        requestId: encodeClientTurnRequestIdNumber({ value: 1 }),
        syncGeneratedTitle: false,
        thread,
      });

      expect(command.input).toEqual(input);
      expect(command.options.promptMode).toBe("plan");
      expect(command.options.providerOptions).toMatchObject({
        claudeCodePermissionMode: "plan",
      });

      const piThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "pi",
      });
      const piCommand = await buildThreadStartCommand(harness.deps, {
        environment,
        execution: {
          model: "pi-model",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
          source: "client/turn/requested",
        },
        fork: null,
        permissionEscalation: "ask",
        input,
        projectId: project.id,
        providerId: "pi",
        requestId: encodeClientTurnRequestIdNumber({ value: 2 }),
        syncGeneratedTitle: false,
        thread: piThread,
      });
      expect(piCommand.options.promptMode).toBeUndefined();
    });
  });

  it("consumes the sticky thread execution override across turns without a request value", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-runtime-execution-override",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "claude-code",
      });

      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "claude-opus-4-8",
        reasoningLevelOverride: "high",
      });

      const execution = await buildExecutionOptions(
        harness.deps,
        {},
        { threadId: thread.id },
      );
      expect(execution.model).toBe("claude-opus-4-8");
      expect(execution.reasoningLevel).toBe("high");

      const oneOff = await buildExecutionOptions(
        harness.deps,
        { model: "claude-sonnet-4-6", reasoningLevel: "low" },
        { threadId: thread.id },
      );
      expect(oneOff.model).toBe("claude-sonnet-4-6");
      expect(oneOff.reasoningLevel).toBe("low");
    });
  });

  it("resolves the workspace, storage path, and environment directory dynamic tool", async () => {
    await withTestHarness(async (harness) => {
      const hostId = "host-runtime";
      seedHostSession(harness.deps, { id: hostId });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId,
        path: "/tmp/runtime-project-root",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId,
        projectId: project.id,
        path: "/tmp/runtime-project-root",
        environmentProviderId: "project-checkout",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });

      const pluginContexts: Array<
        Omit<PluginAgentConfigurationContext, "pluginMetadata">
      > = [];
      setPluginAgentContributions({
        listSkillRootContributions: () => [],
        listAgentTools: () => [],
        listInstructionContributions: () => [],
        findAgentTool: () => undefined,
        invokeAgentTool: async () => ({
          success: false,
          contentItems: [{ type: "inputText", text: "unused" }],
        }),
        resolveMention: async () => ({ ok: false, error: "unused" }),
        resolveAgentConfiguration: async (args) => {
          pluginContexts.push(args.context);
          return {
            tools: [],
            selectedSkillIdsByPlugin: new Map(),
            dynamicInstructions: [],
          };
        },
      });
      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        {
          thread,
          model: "test-model",
          environment: {
            hostId: environment.hostId,
            id: environment.id,
            path: environment.path,
            status: environment.status,
          },
        },
      );
      setPluginAgentContributions(undefined);

      expect(runtimeConfig.workspacePath).toBe("/tmp/runtime-project-root");
      expect(runtimeConfig.threadStoragePath).toBe(
        `/tmp/bb-host-data/${hostId}/thread-storage/${thread.id}`,
      );
      expect(runtimeConfig.dynamicTools).toEqual([
        expect.objectContaining({
          name: "update_environment_directory",
          inputSchema: expect.objectContaining({
            required: ["path"],
          }),
        }),
      ]);
      expect(runtimeConfig.instructions).not.toContain(
        "You are working inside bb, an agentic IDE",
      );
      expect(runtimeConfig.instructions).not.toContain("bb status");
      expect(runtimeConfig.instructions).not.toContain("bb guide");
      expect(runtimeConfig.instructions).toContain(
        cloudroomSystemPrompt(harness.db, "local"),
      );
      expect(runtimeConfig.instructions).toContain(
        "update_environment_directory",
      );
      expect(pluginContexts[0]?.environment.workspaceProvisionType).toBe(
        "unmanaged",
      );
    });
  });

  it("keeps local-host workspace .bb/AGENTS.md instructions unchanged", async () => {
    await withTestHarness(async (harness) => {
      const hostId = "host-runtime-agents-md";
      seedHostSession(harness.deps, { id: hostId });
      seedPrimaryHost(harness.deps, hostId);
      const workspacePath = path.join(
        harness.config.dataDir,
        "agents-md-workspace",
      );
      const { project } = seedProjectWithSource(harness.deps, {
        hostId,
        path: workspacePath,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });
      await writeWorkspaceAgentInstructions({
        content:
          "# Project Rules\n\nAlways run the smoke test before pushing.\n",
        workspacePath,
      });

      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        {
          thread,
          model: "test-model",
          environment: {
            hostId: environment.hostId,
            id: environment.id,
            path: environment.path,
            status: environment.status,
          },
        },
      );

      expect(runtimeConfig.instructionMode).toBe("append");
      expect(runtimeConfig.instructions).not.toContain(
        "You are working inside bb, an agentic IDE",
      );
      expect(runtimeConfig.instructions).toContain(
        "The following workspace instructions come from .cloudroom/AGENTS.md:",
      );
      expect(runtimeConfig.instructions).toContain(
        "Always run the smoke test before pushing.",
      );
    });
  });

  it("reads workspace .bb/AGENTS.md from a non-primary host", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host-runtime-agents-primary",
      });
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-runtime-agents-remote",
      });
      seedPrimaryHost(harness.deps, primary.id);
      setExperiments(harness.db, {
        ...defaultExperiments,
      });
      const workspacePath = "/remote/runtime-agents-workspace";
      const agentInstructionsPath = path.join(
        workspacePath,
        ".bb",
        "AGENTS.md",
      );
      const responder = registerRemoteRuntimeFileResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        files: new Map([
          [
            agentInstructionsPath,
            "\n# Remote Rules\n\nRead me from the remote daemon.\n",
          ],
        ]),
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: workspacePath,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });

      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        {
          thread,
          environment,
          model: "test-model",
        },
      );

      expect(runtimeConfig.instructions).toContain(
        "# Remote Rules\n\nRead me from the remote daemon.",
      );
      expect(responder.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            command: expect.objectContaining({
              type: "host.read_file",
              path: agentInstructionsPath,
              rootPath: workspacePath,
            }),
          }),
        ]),
      );
    });
  });

  it("treats a missing or refused remote workspace .bb/AGENTS.md as null", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host-runtime-missing-agents-primary",
      });
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-runtime-missing-agents-remote",
      });
      seedPrimaryHost(harness.deps, primary.id);
      setExperiments(harness.db, {
        ...defaultExperiments,
      });
      const workspacePath = "/remote/runtime-missing-agents-workspace";
      registerRemoteRuntimeFileResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        files: new Map(),
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: workspacePath,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });

      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        { thread, environment, model: "test-model" },
      );

      expect(runtimeConfig.instructions).not.toContain(
        "The following workspace instructions come from .cloudroom/AGENTS.md:",
      );

      const failReadsWith = (readErrorCode: string) =>
        registerRemoteRuntimeFileResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          files: new Map(),
          readErrorCode,
        });
      const resolve = () =>
        resolveThreadRuntimeCommandConfig(harness.deps, {
          thread,
          environment,
          model: "test-model",
        });
      // The host refuses a symlinked workspace root; the message must still go out (#1764).
      failReadsWith("invalid_path");
      expect((await resolve()).instructions).toBe(runtimeConfig.instructions);
      // A transport-style failure still throws, so dispatch can retry it.
      failReadsWith("host_unavailable");
      await expect(resolve()).rejects.toMatchObject({
        body: { code: "host_unavailable" },
      });
    });
  });

  it("gives Local threads on another computer the account's DeepAPI key while the switch is on (#3119)", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "deepapi-desktop-"));
    vi.stubEnv("HOME", home);
    // A developer's own DeepAPI key would hide the switch.
    vi.stubEnv("DEEPAPI_API_KEY", "");
    let enabled = true;
    const website = createServer((req, res) => {
      let text = "";
      req.on("data", (chunk) => (text += chunk));
      req.on("end", () => {
        const input = JSON.parse(text || "{}") as { enabled?: boolean };
        if (input.enabled !== undefined) enabled = input.enabled;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ key: enabled ? "dk_account" : null, enabled }),
        );
      });
    });
    website.listen(0, "127.0.0.1");
    await once(website, "listening");
    const { port } = website.address() as { port: number };
    try {
      await withTestHarness(async (harness) => {
        const { host: primary } = seedHostSession(harness.deps, {
          id: "host-deepapi-primary",
        });
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-deepapi-remote",
        });
        seedPrimaryHost(harness.deps, primary.id);
        registerRemoteRuntimeFileResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          files: new Map(),
        });
        const sandboxes = cloudroom(harness.deps).sandboxes;
        vi.spyOn(sandboxes, "account").mockResolvedValue({
          website: `http://127.0.0.1:${port}`,
          userId: "user-a",
          token: "a".repeat(64),
        });
        const env = async (hostId: string) => {
          const { project } = seedProjectWithSource(harness.deps, {
            hostId,
            path: `/work/${hostId}`,
          });
          const environment = seedEnvironment(harness.deps, {
            hostId,
            projectId: project.id,
            path: `/work/${hostId}`,
          });
          const thread = seedThread(harness.deps, {
            environmentId: environment.id,
            projectId: project.id,
          });
          const { contributedEnv } = await resolveThreadRuntimeCommandConfig(
            harness.deps,
            { thread, environment, model: "test-model" },
          );
          const sent = contributedEnv.filter((entry) =>
            entry.name.startsWith("DEEPAPI_"),
          );
          // Marked, so the host drops only these when it has its own key.
          expect(sent.every((entry) => entry.deepapiFallback)).toBe(true);
          return Object.fromEntries(
            sent.map((entry) => [entry.name, entry.value]),
          );
        };

        await sandboxes.copyDeepapiKey();
        expect(sandboxes.deepapiState()).toEqual({ enabled: true });
        expect(
          await readFile(path.join(home, ".deepapi", "env"), "utf8"),
        ).toContain("dk_account");
        // This computer's threads read ~/.deepapi; the other computer has none, so the key goes with each turn.
        expect(await env(primary.id)).toEqual({});
        expect(await env(host.id)).toEqual({
          DEEPAPI_API_BASE_URL: "https://deepapi.co",
          DEEPAPI_API_KEY: "dk_account",
        });
        // Switch off, or another account: the next turn gets no key.
        await sandboxes.copyDeepapiKey(false);
        expect(await env(host.id)).toEqual({});
        await sandboxes.copyDeepapiKey(true);
        expect(await env(host.id)).toHaveProperty("DEEPAPI_API_KEY");
        sandboxes.reset();
        expect(await env(host.id)).toEqual({});
      });
    } finally {
      vi.unstubAllEnvs();
      website.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("gives each thread on this computer its own loop grant, and another computer's none (#5023)", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host-grant-primary",
      });
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-grant-remote",
      });
      seedPrimaryHost(harness.deps, primary.id);
      registerRemoteRuntimeFileResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        files: new Map(),
      });
      const grant = async (hostId: string) => {
        const { project } = seedProjectWithSource(harness.deps, {
          hostId,
          path: `/work/${hostId}`,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId,
          projectId: project.id,
          path: `/work/${hostId}`,
        });
        const thread = seedThread(harness.deps, {
          environmentId: environment.id,
          projectId: project.id,
        });
        const { contributedEnv } = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          { thread, environment, model: "test-model" },
        );
        return {
          threadId: thread.id,
          sent: contributedEnv.find((entry) => entry.name === LOOP_GRANT_ENV),
        };
      };

      const local = await grant(primary.id);
      expect(local.sent?.value).toBe(
        loopGrant(harness.deps.config.dataDir, local.threadId),
      );
      expect((await grant(host.id)).sent).toBeUndefined();
    });
  });

  it("enumerates project skills through a non-primary host", async () => {
    await withTestHarness(async (harness) => {
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host-runtime-skills-primary",
      });
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-runtime-skills-remote",
      });
      seedPrimaryHost(harness.deps, primary.id);
      setExperiments(harness.db, {
        ...defaultExperiments,
      });
      const workspacePath = "/remote/runtime-skills-workspace";
      const skillRootPath = path.join(
        workspacePath,
        ".bb",
        "skills",
        "remote-review",
      );
      const skillFilePath = path.join(skillRootPath, "SKILL.md");
      const responder = registerRemoteRuntimeFileResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        files: new Map([
          [
            skillFilePath,
            [
              "---",
              "name: remote-review",
              "description: Review code on the remote host.",
              "---",
              "",
              "# Remote Review",
            ].join("\n"),
          ],
        ]),
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: workspacePath,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
      });

      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        { thread, environment, model: "test-model" },
      );

      expect(runtimeConfig.injectedSkillSources).toContainEqual({
        kind: "workspace-path",
        sourceType: "project",
        name: "remote-review",
        description: "Review code on the remote host.",
        sourceRootPath: skillRootPath,
        skillFilePath,
      });
      expect(responder.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            command: expect.objectContaining({
              type: "host.list_files",
              path: path.join(workspacePath, ".bb", "skills"),
            }),
          }),
          expect.objectContaining({
            command: expect.objectContaining({
              type: "host.read_file",
              path: skillFilePath,
              rootPath: workspacePath,
            }),
          }),
        ]),
      );
    });
  });

  it("gives a running agent's message its last config when the host is slow (#3493)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-runtime-slow",
      });
      let listFiles: "answer" | "stall" | "fail" = "answer";
      let stalled = createDeferredPromise<void>();
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "host.list_skills")
            return { ok: true, result: { skills: [] } };
          if (command.type !== "host.list_files")
            return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
          if (listFiles === "stall") {
            stalled.resolve();
            return new Promise<never>(() => undefined);
          }
          return listFiles === "fail"
            ? { ok: false, errorCode: "EACCES", errorMessage: "denied" }
            : { ok: true, result: { files: [], truncated: false } };
        },
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/remote/runtime-slow",
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "provider-slow",
        threadId: thread.id,
      });
      const execution = await buildExecutionOptions(
        harness.deps,
        {},
        { threadId: thread.id },
      );
      const steer = () =>
        prepareTurnSubmitCommandPayload(harness.deps, {
          environment,
          execution,
          permissionEscalation: "ask",
          input: textInput("steer"),
          target: { mode: "auto", expectedTurnId: null },
          thread,
        });
      const first = await steer();

      listFiles = "stall";
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        // A daemon silent since the read began wouldn't take the turn either.
        let settled = false;
        void steer().then(
          () => (settled = true),
          () => (settled = true),
        );
        await stalled.promise;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).toBe(false);

        // One that still speaks gets the thread's last config.
        stalled = createDeferredPromise<void>();
        const reused = steer();
        await stalled.promise;
        heartbeatSession(
          harness.db,
          session.id,
          Date.now() + session.leaseTimeoutMs,
        );
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await reused).resumeContext.injectedSkillSources).toBe(
          first.resumeContext.injectedSkillSources,
        );
      } finally {
        vi.useRealTimers();
      }
      // A failed read is never answered with the old config.
      listFiles = "fail";
      await expect(steer()).rejects.toMatchObject({
        body: { code: "EACCES" },
      });
    });
  });

  it("injects shared host skills into thread runtime configuration", async () => {
    await withTestHarness(
      {
        sharedSkillRoots: {
          user: [".agents/skills"],
          project: [".agents/skills"],
        },
      },
      async (harness) => {
        const { host, session } = seedHostSession(harness.deps, {
          id: "host-runtime-shared-skills",
        });
        const workspacePath = "/remote/runtime-shared-skills";
        const skillFilePath = path.join(
          workspacePath,
          ".agents",
          "skills",
          "portable-review",
          "SKILL.md",
        );
        registerRemoteRuntimeFileResponder(harness, {
          hostId: host.id,
          sessionId: session.id,
          files: new Map(),
          sharedSkills: [
            {
              id: `skill_${"b".repeat(64)}`,
              name: "portable-review",
              description: "Review code from one shared source.",
              filePath: skillFilePath,
              rootKind: "shared-project",
              linked: false,
            },
          ],
        });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
          path: workspacePath,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: workspacePath,
        });
        const thread = seedThread(harness.deps, {
          environmentId: environment.id,
          projectId: project.id,
          providerId: "claude-code",
        });

        const runtimeConfig = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          { thread, environment, model: "test-model" },
        );

        expect(runtimeConfig.injectedSkillSources).toContainEqual({
          kind: "host-path",
          sourceType: "shared-project",
          name: "portable-review",
          description: "Review code from one shared source.",
          sourceRootPath: path.dirname(skillFilePath),
          skillFilePath,
        });
      },
    );
  });

  it("appends data-dir AGENTS.md instructions before workspace instructions", async () => {
    await withTestHarness(async (harness) => {
      const hostId = "host-runtime-data-dir-agents-md";
      seedHostSession(harness.deps, { id: hostId });
      const workspacePath = path.join(
        harness.config.dataDir,
        "data-dir-agents-md-workspace",
      );
      const { project } = seedProjectWithSource(harness.deps, {
        hostId,
        path: workspacePath,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId,
        projectId: project.id,
        path: workspacePath,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "codex",
      });
      await writeDataDirAgentInstructions({
        content: "# User Rules\n\nPrefer concise progress updates.\n",
        dataDir: harness.config.dataDir,
      });
      await writeWorkspaceAgentInstructions({
        content:
          "# Project Rules\n\nAlways run the smoke test before pushing.\n",
        workspacePath,
      });

      const runtimeConfig = await resolveThreadRuntimeCommandConfig(
        harness.deps,
        {
          thread,
          model: "test-model",
          environment: {
            hostId: environment.hostId,
            id: environment.id,
            path: environment.path,
            status: environment.status,
          },
        },
      );

      const userSource =
        "The following user instructions come from <dataDir>/AGENTS.md:";
      const workspaceSource =
        "The following workspace instructions come from .cloudroom/AGENTS.md:";
      expect(runtimeConfig.instructions).toContain(userSource);
      expect(runtimeConfig.instructions).toContain(
        "Prefer concise progress updates.",
      );
      expect(runtimeConfig.instructions).toContain(workspaceSource);
      expect(runtimeConfig.instructions).toContain(
        "Always run the smoke test before pushing.",
      );
      expect(runtimeConfig.instructions.indexOf(userSource)).toBeLessThan(
        runtimeConfig.instructions.indexOf(workspaceSource),
      );
    });
  });

  describe("plugin contributeInstructions assembly", () => {
    afterEach(() => {
      setPluginAgentContributions(undefined);
    });

    function stubContributions(args: {
      tools?: PluginAgentToolContribution[];
      instructions?: Array<{
        pluginId: string;
        provider: (ctx: {
          threadId: string;
          projectId: string;
        }) => string | null;
      }>;
    }): void {
      setPluginAgentContributions({
        listSkillRootContributions: () => [],
        listAgentTools: () => args.tools ?? [],
        listInstructionContributions: () => args.instructions ?? [],
        findAgentTool: () => undefined,
        invokeAgentTool: async () => ({
          success: false,
          contentItems: [{ type: "inputText", text: "unused" }],
        }),
        resolveMention: async () => ({
          ok: false,
          error: "unused in runtime-config tests",
        }),
      });
    }

    it("appends attributed plugin instructions after tool snippets and before data-dir instructions", async () => {
      await withTestHarness(async (harness) => {
        const hostId = "host-runtime-plugin-instr";
        seedHostSession(harness.deps, { id: hostId });
        seedPrimaryHost(harness.deps, hostId);
        const workspacePath = path.join(
          harness.config.dataDir,
          "plugin-instr-workspace",
        );
        const { project } = seedProjectWithSource(harness.deps, {
          hostId,
          path: workspacePath,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId,
          projectId: project.id,
          path: workspacePath,
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          providerId: "codex",
        });
        await writeDataDirAgentInstructions({
          content: "# User Rules\n\nPrefer concise progress updates.\n",
          dataDir: harness.config.dataDir,
        });

        stubContributions({
          tools: [
            {
              pluginId: "tooldemo",
              tool: {
                name: "demo_lookup",
                description: "Look up demo data",
                inputSchema: { type: "object" },
              },
              instructions: "Call demo_lookup before guessing.",
            },
          ],
          instructions: [
            {
              pluginId: "connect",
              provider: ({ threadId, projectId }) =>
                `Remote session for ${threadId} in ${projectId}`,
            },
          ],
        });

        const runtimeConfig = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          {
            thread,
            model: "test-model",
            environment: {
              hostId: environment.hostId,
              id: environment.id,
              path: environment.path,
              status: environment.status,
            },
          },
        );

        const toolHeader =
          'The following instructions come from the Cloudroom plugin "tooldemo" for its tool "demo_lookup":';
        const pluginHeader =
          'The following instructions come from the Cloudroom plugin "connect":';
        const dataDirHeader =
          "The following user instructions come from <dataDir>/AGENTS.md:";
        const instructions = runtimeConfig.instructions;
        expect(instructions).toContain(toolHeader);
        expect(instructions).toContain("Call demo_lookup before guessing.");
        expect(instructions).toContain(pluginHeader);
        expect(instructions).toContain(
          `Remote session for ${thread.id} in ${project.id}`,
        );
        expect(instructions).toContain(dataDirHeader);
        expect(instructions.indexOf(toolHeader)).toBeLessThan(
          instructions.indexOf(pluginHeader),
        );
        expect(instructions.indexOf(pluginHeader)).toBeLessThan(
          instructions.indexOf(dataDirHeader),
        );
      });
    });

    it("skips null/empty providers, truncates long text, and isolates throws", async () => {
      await withTestHarness(async (harness) => {
        const hostId = "host-runtime-plugin-instr-edge";
        seedHostSession(harness.deps, { id: hostId });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId,
          path: "/tmp/runtime-plugin-instr-edge",
        });
        const environment = seedEnvironment(harness.deps, {
          hostId,
          projectId: project.id,
          path: "/tmp/runtime-plugin-instr-edge",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
        });

        const longBody = "x".repeat(5000);
        stubContributions({
          instructions: [
            {
              pluginId: "nuller",
              provider: () => null,
            },
            {
              pluginId: "blank",
              provider: () => "   \n\t  ",
            },
            {
              pluginId: "boom",
              provider: () => {
                throw new Error("provider boom");
              },
            },
            {
              pluginId: "verbose",
              provider: () => longBody,
            },
            {
              pluginId: "ok",
              provider: () => "still contributes",
            },
          ],
        });

        const runtimeConfig = await resolveThreadRuntimeCommandConfig(
          harness.deps,
          {
            thread,
            model: "test-model",
            environment: {
              hostId: environment.hostId,
              id: environment.id,
              path: environment.path,
              status: environment.status,
            },
          },
        );

        const instructions = runtimeConfig.instructions;
        expect(instructions).not.toContain(
          'The following instructions come from the Cloudroom plugin "nuller":',
        );
        expect(instructions).not.toContain(
          'The following instructions come from the Cloudroom plugin "blank":',
        );
        expect(instructions).not.toContain(
          'The following instructions come from the Cloudroom plugin "boom":',
        );
        expect(instructions).toContain(
          'The following instructions come from the Cloudroom plugin "verbose":',
        );
        expect(instructions).toContain(
          'The following instructions come from the Cloudroom plugin "ok":',
        );
        expect(instructions).toContain("still contributes");
        expect(instructions).not.toContain(longBody);
        expect(instructions).toContain("x".repeat(4096));
        expect(instructions).not.toContain("x".repeat(4097));
      });
    });
  });
});
