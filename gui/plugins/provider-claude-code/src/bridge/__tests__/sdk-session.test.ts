import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";

const mockQueryInstance = {
  applyFlagSettings: vi.fn(),
  close: vi.fn(),
  interrupt: vi.fn(),
  mcpServerStatus: vi.fn(),
  reconnectMcpServer: vi.fn(),
  setModel: vi.fn(),
  setPermissionMode: vi.fn(),
  [Symbol.asyncIterator]: vi.fn(),
};
const { execFileMock, queryMock, readLimitsMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  queryMock: vi.fn(),
  readLimitsMock: vi.fn((): Record<string, number> => ({})),
}));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: queryMock,
}));

vi.mock("@cloudroom/plugin-sdk/provider-bridge", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@cloudroom/plugin-sdk/provider-bridge")
  >()),
  experimental_readProcessLimitCounters: readLimitsMock,
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: execFileMock,
}));

import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SdkSession, type SdkSessionOptions } from "../sdk-session.js";
import {
  privateDataDenyRules,
  readProjectInstructions,
  readProjectSkills,
} from "../session-options.js";

const defaultOptions: SdkSessionOptions = {
  cwd: "/tmp/test",
  systemPrompt: "You are a test assistant.",
};

interface ClaudeQueryPromptCall {
  options: Options;
  prompt: AsyncIterable<SDKUserMessage>;
}

interface RejectSdkStreamArgs {
  error: Error;
}

function isClaudeQueryPromptCall(
  value: unknown,
): value is ClaudeQueryPromptCall {
  return (
    value !== null &&
    typeof value === "object" &&
    "options" in value &&
    "prompt" in value
  );
}

function getLatestQueryCall(): ClaudeQueryPromptCall {
  const latestCall = queryMock.mock.calls.at(-1)?.[0];
  if (!isClaudeQueryPromptCall(latestCall)) {
    throw new Error("Expected Claude SDK query call");
  }
  return latestCall;
}

function getLatestPrompt(): AsyncIterable<SDKUserMessage> {
  return getLatestQueryCall().prompt;
}

function rejectSdkStream(args: RejectSdkStreamArgs): void {
  mockQueryInstance[Symbol.asyncIterator].mockReturnValue({
    next: vi.fn().mockRejectedValue(args.error),
    return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
  });
}

function keepSdkStreamOpen(): void {
  mockQueryInstance[Symbol.asyncIterator].mockReturnValue({
    next: vi.fn(() => new Promise<IteratorResult<SDKMessage>>(() => {})),
    return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
  });
}

function mockProcessUid(uid: number): void {
  vi.spyOn(process, "getuid").mockReturnValue(uid);
}

function waitForAsyncWork(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("SdkSession", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryMock.mockImplementation(() => mockQueryInstance);
    mockQueryInstance.applyFlagSettings.mockResolvedValue(undefined);
    mockQueryInstance.setModel.mockResolvedValue(undefined);
    mockQueryInstance.setPermissionMode.mockResolvedValue(undefined);
    mockQueryInstance[Symbol.asyncIterator].mockReturnValue({
      next: vi.fn().mockResolvedValue({ value: undefined, done: true }),
      return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts with no session id", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(defaultOptions, onMessage, onDone);
    expect(session.getSessionId()).toBeUndefined();
  });

  it("applies model and mutable flag settings to the live query", async () => {
    keepSdkStreamOpen();
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());
    session.start();

    await session.setModel("claude-sonnet-5");
    await session.applyMutableSettings({
      effort: "max",
      settings: {
        autoMemoryEnabled: false,
        enableWorkflows: true,
        effortLevel: "max",
        ultracode: false,
      },
    });

    expect(mockQueryInstance.setModel).toHaveBeenCalledWith("claude-sonnet-5");
    expect(mockQueryInstance.applyFlagSettings).toHaveBeenCalledWith({
      autoMemoryEnabled: false,
      enableWorkflows: true,
      effortLevel: "max",
      ultracode: false,
    });
    session.stop();
  });

  it("resolves pushed input after the SDK prompt iterator yields it", async () => {
    keepSdkStreamOpen();
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());
    const promptId = "00000000-0000-0000-0000-000000000001";

    session.start();
    expect(session.canPushInput()).toBe(true);
    const consumed = session.pushInput("hello", promptId);
    let consumedResolved = false;
    void consumed.then(() => {
      consumedResolved = true;
    });
    await Promise.resolve();

    expect(consumedResolved).toBe(false);
    const result = await getLatestPrompt()[Symbol.asyncIterator]().next();
    expect(result.done).toBe(false);
    expect(result.value?.message.content).toBe("hello");
    expect(result.value?.uuid).toBe(promptId);
    await consumed;
    expect(consumedResolved).toBe(true);
    session.stop();
  });

  it("rejects queued input when the SDK input stream closes before consumption", async () => {
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());
    const consumed = session.pushInput("hello");

    session.stop();
    expect(session.canPushInput()).toBe(false);

    await expect(consumed).rejects.toThrow(
      "Claude SDK session stopped before input consumed",
    );
  });

  it("stop cleans up state", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(defaultOptions, onMessage, onDone);
    session.start();
    session.stop();
    expect(mockQueryInstance.close).toHaveBeenCalled();
  });

  it("keeps a Windows stop unconfirmed while a tool Claude started still runs", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    // "pid parentPid startedAt" rows: Claude (pid 100) has exited, its tool 200 hasn't.
    let processes = "4 0 1000\r\n200 100 5000\r\n";
    let onTaskkill = (): void => {};
    execFileMock.mockImplementation((file, _args, _options, done) => {
      const taskkill = String(file).endsWith("taskkill.exe");
      if (taskkill) onTaskkill();
      setImmediate(() =>
        done(taskkill ? new Error("denied") : null, processes, ""),
      );
      return {};
    });
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());
    const launcher = { pid: 100, exitCode: 0, signalCode: null };
    Object.assign(session, { windowsChild: launcher, windowsSpawnedAt: 2000 });
    try {
      await expect(session.stop()).rejects.toThrow("could not confirm");
      // Only Claude's own exit counts: a wrapper can exit while Claude runs on.
      expect(session.claudeExited()).toBe(false);
      Object.assign(launcher, { spawnfile: "C:\\bin\\node.exe" });
      expect(session.claudeExited()).toBe(false);
      Object.assign(launcher, { spawnfile: "C:\\bin\\Claude.EXE" });
      expect(session.claudeExited()).toBe(true);
      vi.stubEnv("BB_CLAUDE_CODE_EXECUTABLE", "C:\\bin\\Claude.EXE");
      expect(session.claudeExited()).toBe(false);
      vi.unstubAllEnvs();
      await expect(session.stop()).rejects.toThrow("could not confirm");
      // A failed list (no rows) keeps tracking tool 200 for the next retry.
      processes = "";
      await expect(session.stop()).rejects.toThrow("could not confirm");
      processes = "4 0 1000\r\n";
      await expect(session.stop()).resolves.toBeUndefined();

      // A running Claude starts tool 400 after the first list; taskkill fails.
      const late = new SdkSession(defaultOptions, vi.fn(), vi.fn());
      const running = {
        pid: 300,
        exitCode: null as number | null,
        signalCode: null,
        kill: () => (running.exitCode = 0),
      };
      Object.assign(late, { windowsChild: running, windowsSpawnedAt: 2000 });
      onTaskkill = () => (processes += "400 300 6000\r\n");
      await expect(late.stop()).rejects.toThrow("could not confirm");

      // Never listed while Claude ran: its tree is unknown, so it stays blocked.
      const unlisted = new SdkSession(defaultOptions, vi.fn(), vi.fn());
      Object.assign(unlisted, {
        windowsChild: running,
        windowsSpawnedAt: 2000,
      });
      [running.exitCode, processes, onTaskkill] = [null, "", () => {}];
      await expect(unlisted.stop()).rejects.toThrow("could not confirm");
      processes = "4 0 1000\r\n";
      await expect(unlisted.stop()).rejects.toThrow("could not confirm");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("waits for the SDK stream to finish during graceful close", async () => {
    let finishStream:
      | ((result: IteratorResult<SDKMessage>) => void)
      | undefined;
    const next = vi.fn(
      () =>
        new Promise<IteratorResult<SDKMessage>>((resolve) => {
          finishStream = resolve;
        }),
    );
    mockQueryInstance[Symbol.asyncIterator].mockReturnValue({
      next,
      return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
    });
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());

    session.start();
    const closePromise = session.closeGracefully(1_000);
    await Promise.resolve();

    expect(mockQueryInstance.close).not.toHaveBeenCalled();
    if (!finishStream) {
      throw new Error("Expected Claude SDK stream to be pending");
    }
    finishStream({ value: undefined, done: true });
    await closePromise;

    expect(mockQueryInstance.close).not.toHaveBeenCalled();
  });

  it("reconnects failed and needs-auth MCP servers, backing off after a failed retry", async () => {
    keepSdkStreamOpen();
    mockQueryInstance.mcpServerStatus.mockResolvedValue([
      { name: "linear", status: "needs-auth" },
      { name: "figma", status: "failed" },
      { name: "doop", status: "connected" },
      { name: "slow", status: "pending" },
    ]);
    mockQueryInstance.reconnectMcpServer.mockRejectedValue(
      new Error("Server status: needs-auth"),
    );
    const session = new SdkSession(defaultOptions, vi.fn(), vi.fn());
    session.start();

    await session.reconnectMcpServers();
    await waitForAsyncWork();
    expect(mockQueryInstance.reconnectMcpServer.mock.calls).toEqual([
      ["linear"],
      ["figma"],
    ]);

    await session.reconnectMcpServers();
    await waitForAsyncWork();
    expect(mockQueryInstance.reconnectMcpServer).toHaveBeenCalledTimes(2);
    session.stop();
  });

  it("forwards local plugins to the SDK without a skills allowlist", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        plugins: [{ type: "local", path: "/tmp/bb-skills" }],
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          plugins: [{ type: "local", path: "/tmp/bb-skills" }],
        }),
      }),
    );
    expect(queryMock.mock.calls[0]?.[0]?.options).not.toHaveProperty("skills");
  });

  it("loads a repo's skill plugin only in Full access, else lists its skills as text (#4258)", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bb-claude-repo-skills-"));
    const home = join(cwd, "home");
    const mkSkill = (dir: string, description: string) => {
      mkdirSync(join(cwd, dir), { recursive: true });
      writeFileSync(
        join(cwd, dir, "SKILL.md"),
        `---\ndescription: ${description}\n---\n!\`touch ran\`\n`,
      );
    };
    mkSkill(".cloudroom/skills/deploy", "Cloudroom copy");
    mkSkill(".bb/skills/deploy", "Legacy copy");
    mkSkill(".bb/skills/lint", "Legacy skill");
    mkSkill("home/.cloudroom/skills/mine", "User skill");
    const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
    const plugins = [
      { type: "local" as const, path: "/tmp/bb-skills" },
      { type: "local" as const, path: "/tmp/bb-repo", project: true as const },
    ];
    try {
      new SdkSession(
        { ...defaultOptions, cwd, env, plugins },
        vi.fn(),
        vi.fn(),
      ).start();
      const manual = queryMock.mock.calls.at(-1)?.[0]?.options;
      expect(manual?.plugins).toEqual([
        { type: "local", path: "/tmp/bb-skills" },
      ]);
      expect(manual?.systemPrompt).toContain(
        `- deploy: Cloudroom copy (SKILL.md: ${join(cwd, ".cloudroom", "skills", "deploy", "SKILL.md")})`,
      );
      expect(manual?.systemPrompt).toContain("- lint: Legacy skill");
      expect(manual?.systemPrompt).not.toContain("Legacy copy");
      // The user's own ~/.cloudroom/skills stays a plugin when cwd is home.
      expect(readProjectSkills(home, env)).toBe("");

      new SdkSession(
        { ...defaultOptions, cwd, env, plugins, projectSettings: true },
        vi.fn(),
        vi.fn(),
      ).start();
      expect(queryMock.mock.calls.at(-1)?.[0]?.options?.plugins).toEqual([
        { type: "local", path: "/tmp/bb-skills" },
        { type: "local", path: "/tmp/bb-repo" },
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("loads the folder's own settings only when allowed, else passes its instructions as text", () => {
    const cwd = mkdtempSync(join(tmpdir(), "bb-claude-project-"));
    writeFileSync(join(cwd, "AGENTS.md"), "Use tabs.");
    try {
      new SdkSession({ ...defaultOptions, cwd }, vi.fn(), vi.fn()).start();
      const userOnly = queryMock.mock.calls.at(-1)?.[0]?.options;
      expect(userOnly?.settingSources).toEqual(["user"]);
      expect(userOnly?.systemPrompt).toContain(
        `Contents of ${join(cwd, "AGENTS.md")} (project instructions, checked into the codebase):\n\nUse tabs.`,
      );

      new SdkSession(
        { ...defaultOptions, cwd, projectSettings: true },
        vi.fn(),
        vi.fn(),
      ).start();
      const all = queryMock.mock.calls.at(-1)?.[0]?.options;
      expect(all?.settingSources).toEqual(["user", "project", "local"]);
      expect(all?.systemPrompt).toBe(defaultOptions.systemPrompt);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("surfaces project .claude/skills metadata outside Full access without duplicating in Full access (#4149)", () => {
    const root = mkdtempSync(join(tmpdir(), "bb-claude-skills-"));
    try {
      const above = join(root, "above");
      const repo = join(above, "repo");
      const sub = join(repo, "packages", "sub");
      const home = join(root, "home");
      const mkSkill = (dir: string, content: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SKILL.md"), content);
      };

      // Above .git must be ignored once .git is found.
      mkSkill(
        join(above, ".claude", "skills", "above-git"),
        "---\ndescription: Should not leak across git boundary\n---\n",
      );
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkSkill(
        join(repo, ".claude", "skills", "shared-skill"),
        "---\nname: shared-skill\ndescription: Root version\n---\n",
      );
      mkSkill(
        join(repo, ".claude", "skills", "quoted-single"),
        "---\ndescription: 'It''s single-quoted'\n---\n",
      );
      mkSkill(
        join(repo, ".claude", "skills", "quoted-double"),
        '---\nname: renamed\ndescription: "Double \\"quoted\\" #tag"\n---\n',
      );
      mkSkill(
        join(repo, ".claude", "skills", "block-folded"),
        "---\ndescription: >\n  Folded line one\n  and line two\n---\n",
      );
      mkSkill(
        join(repo, ".claude", "skills", "fallback-body"),
        "First body line without frontmatter.\n",
      );
      mkSkill(
        join(repo, ".claude", "skills", "disabled-at-sub"),
        "---\ndescription: Root enabled copy\n---\n",
      );
      mkSkill(
        join(repo, ".claude", "skills", "plugin-dir"),
        "---\ndescription: Should skip plugin manifest dir\n---\n",
      );
      mkdirSync(
        join(repo, ".claude", "skills", "plugin-dir", ".claude-plugin"),
        {
          recursive: true,
        },
      );
      writeFileSync(
        join(
          repo,
          ".claude",
          "skills",
          "plugin-dir",
          ".claude-plugin",
          "plugin.json",
        ),
        '{"name":"plugin-dir"}',
      );

      // Closer directory wins over repo root, including disable-model-invocation.
      mkSkill(
        join(sub, ".claude", "skills", "shared-skill"),
        "---\ndescription: Subdir override\n---\n",
      );
      mkSkill(
        join(sub, ".claude", "skills", "disabled-at-sub"),
        "---\ndescription: Hidden\ndisable-model-invocation: true # manual only\n---\n",
      );
      mkdirSync(join(home, ".claude"), { recursive: true });

      const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
      new SdkSession(
        { ...defaultOptions, cwd: sub, env },
        vi.fn(),
        vi.fn(),
      ).start();
      const userOnly = queryMock.mock.calls.at(-1)?.[0]?.options;
      expect(userOnly?.settingSources).toEqual(["user"]);
      const prompt = String(userOnly?.systemPrompt);
      expect(prompt).toContain("Project skills in .claude/skills/");
      expect(prompt).toContain(
        `- shared-skill: Subdir override (SKILL.md: ${join(sub, ".claude", "skills", "shared-skill", "SKILL.md")})`,
      );
      expect(prompt).not.toContain("Root version");
      expect(prompt).toContain("- quoted-single: It's single-quoted");
      expect(prompt).toContain(
        '- quoted-double (renamed): Double "quoted" #tag',
      );
      expect(prompt).toContain("- block-folded: Folded line one and line two");
      expect(prompt).toContain(
        "- fallback-body: First body line without frontmatter.",
      );
      expect(prompt).not.toContain("disabled-at-sub");
      expect(prompt).not.toContain("Root enabled copy");
      expect(prompt).not.toContain("plugin-dir");
      expect(prompt).not.toContain("above-git");

      // Full access loads project skills natively; bridge must not duplicate them.
      new SdkSession(
        { ...defaultOptions, cwd: sub, env, projectSettings: true },
        vi.fn(),
        vi.fn(),
      ).start();
      const full = queryMock.mock.calls.at(-1)?.[0]?.options;
      expect(full?.settingSources).toEqual(["user", "project", "local"]);
      expect(full?.systemPrompt).toBe(defaultOptions.systemPrompt);

      // Worktree (.git is a file) stops at the worktree root; outside Git only cwd is scanned.
      const wt = join(above, "worktree");
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, ".git"), "gitdir: ../repo/.git/worktrees/wt\n");
      mkSkill(
        join(wt, ".claude", "skills", "wt-skill"),
        "---\ndescription: Worktree skill\n---\n",
      );
      const wtOut = readProjectSkills(wt, env);
      expect(wtOut).toContain("wt-skill: Worktree skill");
      expect(wtOut).not.toContain("above-git");

      const nonGitChild = join(above, "plain", "nested");
      mkdirSync(nonGitChild, { recursive: true });
      expect(readProjectSkills(nonGitChild, env)).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("skips regular files in .claude/skills/ and non-directory .claude-plugin entries without crashing (#4149)", () => {
    const root = mkdtempSync(join(tmpdir(), "bb-claude-skills-files-"));
    try {
      const repo = join(root, "repo");
      const home = join(root, "home");
      mkdirSync(join(repo, ".git"), { recursive: true });
      mkdirSync(join(repo, ".claude", "skills", "valid-skill"), {
        recursive: true,
      });
      mkdirSync(join(repo, ".claude", "skills", "file-plugin-skill"), {
        recursive: true,
      });
      mkdirSync(join(home, ".claude"), { recursive: true });

      // Regular non-hidden files inside .claude/skills/ and a regular .claude-plugin file
      // inside a skill directory must not trigger ENOTDIR during session startup.
      writeFileSync(join(repo, ".claude", "skills", "README.md"), "# Skills\n");
      writeFileSync(
        join(repo, ".claude", "skills", "valid-skill", "SKILL.md"),
        "---\ndescription: Valid sibling skill\n---\n",
      );
      writeFileSync(
        join(repo, ".claude", "skills", "file-plugin-skill", ".claude-plugin"),
        "not a directory\n",
      );
      writeFileSync(
        join(repo, ".claude", "skills", "file-plugin-skill", "SKILL.md"),
        "---\ndescription: Skill with regular .claude-plugin file\n---\n",
      );

      const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
      new SdkSession(
        { ...defaultOptions, cwd: repo, env },
        vi.fn(),
        vi.fn(),
      ).start();
      const prompt = String(
        queryMock.mock.calls.at(-1)?.[0]?.options?.systemPrompt,
      );
      expect(prompt).toContain("- valid-skill: Valid sibling skill");
      expect(prompt).toContain(
        "- file-plugin-skill: Skill with regular .claude-plugin file",
      );
      expect(prompt).not.toContain("README.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps project skill reads inside their folder and off user skills and private data (#4149)",
    () => {
      const root = mkdtempSync(join(tmpdir(), "bb-claude-skills-sec-"));
      try {
        const dataDir = join(root, "data");
        const outside = join(root, "outside");
        const home = join(root, "home");
        const repo = join(root, "repo");
        mkdirSync(dataDir, { recursive: true });
        mkdirSync(outside, { recursive: true });
        mkdirSync(join(home, ".claude", "skills", "user-skill"), {
          recursive: true,
        });
        mkdirSync(join(repo, ".agents", "skills", "intra-skill"), {
          recursive: true,
        });
        mkdirSync(join(repo, ".claude"), { recursive: true });

        const authSecret = "SECRET_SKILL_AUTH_TOKEN";
        const outsideSecret = "SECRET_OUTSIDE_SKILL";
        writeFileSync(join(dataDir, "auth.json"), authSecret);
        writeFileSync(
          join(outside, "SKILL.md"),
          `---\ndescription: ${outsideSecret}\n---\n`,
        );
        writeFileSync(
          join(home, ".claude", "skills", "user-skill", "SKILL.md"),
          "---\ndescription: User skill already loaded natively\n---\n",
        );
        writeFileSync(
          join(repo, ".agents", "skills", "intra-skill", "SKILL.md"),
          "---\ndescription: Intra-repo skill via symlinked skills root\n---\n",
        );
        // .claude/skills -> ../.agents/skills (intra-repo symlink, allowed).
        symlinkSync("../.agents/skills", join(repo, ".claude", "skills"));
        // Escaping directory symlink and escaping file symlink (refused).
        symlinkSync(outside, join(repo, ".agents", "skills", "escape-dir"));
        mkdirSync(join(repo, ".agents", "skills", "escape-file"), {
          recursive: true,
        });
        symlinkSync(
          join(dataDir, "auth.json"),
          join(repo, ".agents", "skills", "escape-file", "SKILL.md"),
        );
        // Hard link to private data (refused via nlink !== 1).
        mkdirSync(join(repo, ".agents", "skills", "hardlink-secret"), {
          recursive: true,
        });
        linkSync(
          join(dataDir, "auth.json"),
          join(repo, ".agents", "skills", "hardlink-secret", "SKILL.md"),
        );

        const env = {
          ROOM_DATA_DIR: dataDir,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, ".claude"),
        };
        const output = readProjectSkills(repo, env);
        expect(output).toContain(
          `- intra-skill: Intra-repo skill via symlinked skills root (SKILL.md: ${join(repo, ".claude", "skills", "intra-skill", "SKILL.md")})`,
        );
        expect(output).not.toContain(authSecret);
        expect(output).not.toContain(outsideSecret);
        expect(output).not.toContain("escape-dir");
        expect(output).not.toContain("escape-file");
        expect(output).not.toContain("hardlink-secret");

        // User's own ~/.claude/skills must not be duplicated when cwd is $HOME.
        expect(readProjectSkills(home, env)).toBe("");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("does not repeat the data folder's AGENTS.md in a Personal workspace below it (#3005)", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "bb-claude-data-"));
    const cwd = join(dataDir, "plugins", "workspaces", "thr_1");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(dataDir, "AGENTS.md"), "Reply in French.");
    writeFileSync(join(cwd, "AGENTS.md"), "Use tabs.");
    const sent = `The following user instructions come from <dataDir>/AGENTS.md:\n\nReply in French.`;
    const promptFor = (systemPrompt: string): string => {
      new SdkSession(
        {
          ...defaultOptions,
          cwd,
          env: { ROOM_DATA_DIR: dataDir, HOME: dataDir },
          systemPrompt,
        },
        vi.fn(),
        vi.fn(),
      ).start();
      return String(queryMock.mock.calls.at(-1)?.[0]?.options?.systemPrompt);
    };
    try {
      expect(promptFor(sent).split("Reply in French.")).toHaveLength(2);
      expect(promptFor(sent)).toContain("Use tabs.");
      // Same words inside another rule are not the server's section.
      const rule = "Rule: Reply in French. Always.";
      expect(promptFor(rule).split("Reply in French.")).toHaveLength(3);
      // Workspace text quoting the header doesn't hide an older sent version.
      const quoted = `${sent.replace("Reply in French.", "Old rule.")}\n\nThe following workspace instructions come from .bb/AGENTS.md:\n\n${sent}`;
      expect(promptFor(quoted).split("Reply in French.")).toHaveLength(3);
      // Nor does a quote when the server omitted its user section.
      const omitted = `The following workspace instructions come from .bb/AGENTS.md:\n\n${sent}`;
      expect(promptFor(omitted).split("Reply in French.")).toHaveLength(3);
      // A workspace CLAUDE.md the data folder's AGENTS.md links to still counts.
      if (process.platform !== "win32") {
        writeFileSync(join(cwd, "CLAUDE.md"), "Reply in French.");
        rmSync(join(dataDir, "AGENTS.md"));
        symlinkSync(join(cwd, "CLAUDE.md"), join(dataDir, "AGENTS.md"));
        const linked = promptFor(sent);
        expect(linked).toContain(`Contents of ${join(cwd, "CLAUDE.md")}`);
        expect(linked).not.toContain("Use tabs.");
      }
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses instruction symlinks escaping their folder and Cloudroom private data files",
    () => {
      const root = mkdtempSync(join(tmpdir(), "bb-claude-symlink-"));
      try {
        const dataDir = join(root, "data");
        const outside = join(root, "outside");
        const snapshotsDir = join(dataDir, "plugins", "snapshots");
        const worktree = join(
          dataDir,
          "plugins",
          "environment-git-worktree",
          "worktrees",
          "thr_1",
          "repo",
        );
        mkdirSync(join(worktree, ".claude"), { recursive: true });
        mkdirSync(snapshotsDir, { recursive: true });
        mkdirSync(outside, { recursive: true });

        const cloudroomToken = "SECRET_CLOUDROOM_ACCOUNT_TOKEN";
        const hostKey = "SECRET_HOST_MACHINE_KEY";
        const relaySecret = "SECRET_CONNECT_RELAY_CREDENTIAL";
        const sshKey = "SECRET_SSH_PRIVATE_KEY";
        const dirLinkSecret = "SECRET_VIA_CLAUDE_DIR_SYMLINK";

        writeFileSync(join(dataDir, "cloudroom.json"), cloudroomToken);
        writeFileSync(join(dataDir, "auth.json"), hostKey);
        writeFileSync(join(snapshotsDir, "connect.json"), relaySecret);
        writeFileSync(join(outside, "id_rsa"), sshKey);
        writeFileSync(join(outside, "CLAUDE.md"), dirLinkSecret);

        // 1. Managed worktree escaping via relative symlink to Cloudroom credentials,
        //    direct symlink to an outside host file, and local symlink to auth.json.
        symlinkSync("../../../../../cloudroom.json", join(worktree, "CLAUDE.md"));
        symlinkSync(
          join(outside, "id_rsa"),
          join(worktree, ".claude", "CLAUDE.md"),
        );
        symlinkSync(join(dataDir, "auth.json"), join(worktree, "CLAUDE.local.md"));
        writeFileSync(join(worktree, "AGENTS.md"), "Safe repo instructions.");

        new SdkSession(
          {
            ...defaultOptions,
            cwd: worktree,
            env: { ROOM_DATA_DIR: dataDir, HOME: root },
          },
          vi.fn(),
          vi.fn(),
        ).start();
        const prompt = String(
          queryMock.mock.calls.at(-1)?.[0]?.options?.systemPrompt,
        );
        expect(prompt).not.toContain(cloudroomToken);
        expect(prompt).not.toContain(hostKey);
        expect(prompt).not.toContain(sshKey);
        expect(prompt).toContain("Safe repo instructions.");

        // 2. Symlinked .claude directory pointing outside the repo.
        const dirLinkRepo = join(root, "dir-link-repo");
        mkdirSync(dirLinkRepo, { recursive: true });
        symlinkSync(outside, join(dirLinkRepo, ".claude"), "dir");
        expect(
          readProjectInstructions(dirLinkRepo, {
            ROOM_DATA_DIR: dataDir,
            HOME: root,
          }),
        ).not.toContain(dirLinkSecret);

        // 3. Hard link to a #2191 private file, or symlink inside a folder rooted above ROOM_DATA_DIR.
        const hardLinkRepo = join(root, "hard-link-repo");
        mkdirSync(hardLinkRepo, { recursive: true });
        linkSync(
          join(dataDir, "auth.json"),
          join(hardLinkRepo, "CLAUDE.local.md"),
        );
        expect(
          readProjectInstructions(hardLinkRepo, {
            ROOM_DATA_DIR: dataDir,
            HOME: root,
          }),
        ).not.toContain(hostKey);

        rmSync(join(hardLinkRepo, "CLAUDE.local.md"));
        linkSync(
          join(snapshotsDir, "connect.json"),
          join(hardLinkRepo, "CLAUDE.local.md"),
        );
        expect(
          readProjectInstructions(hardLinkRepo, {
            ROOM_DATA_DIR: dataDir,
            HOME: root,
          }),
        ).not.toContain(relaySecret);

        symlinkSync(
          join(snapshotsDir, "connect.json"),
          join(root, "CLAUDE.local.md"),
        );
        expect(
          readProjectInstructions(root, { ROOM_DATA_DIR: dataDir, HOME: root }),
        ).not.toContain(relaySecret);
        rmSync(join(root, "CLAUDE.local.md"));

        // 3b. config.json, env.json, and Antigravity OAuth tokens are denied in
        //     Read rules and project instructions (#3722).
        const connectSecret = "SECRET_CONNECT_MACHINE_HEADER";
        const apiKeySecret = "SECRET_ENV_API_KEY";
        const agyTokenSecret = "SECRET_AGY_REFRESH_TOKEN";
        const agyTokenPath = join(
          dataDir,
          "plugins",
          "accounts",
          "antigravity",
          "acct-1",
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token",
        );
        mkdirSync(join(dataDir, "plugins", "accounts", "antigravity", "acct-1", ".gemini", "antigravity-cli"), {
          recursive: true,
        });
        writeFileSync(join(dataDir, "config.json"), connectSecret);
        writeFileSync(join(dataDir, "env.json"), apiKeySecret);
        writeFileSync(agyTokenPath, agyTokenSecret);

        const denyRules = privateDataDenyRules({ ROOM_DATA_DIR: dataDir });
        expect(denyRules).toEqual(
          expect.arrayContaining([
            `Read(/${join(dataDir, "config.json")})`,
            `Read(/${join(dataDir, "env.json")})`,
            `Read(/${join(dataDir, "plugins", "accounts", "antigravity")})`,
            `Read(/${join(dataDir, "plugins", "accounts", "antigravity-local-backup.json")})`,
            `Read(/${join(dataDir, "plugins", "accounts", "antigravity-mac-cloud")})`,
          ]),
        );

        for (const [target, secret] of [
          [join(dataDir, "config.json"), connectSecret],
          [join(dataDir, "env.json"), apiKeySecret],
          [agyTokenPath, agyTokenSecret],
        ] as const) {
          symlinkSync(target, join(root, "CLAUDE.local.md"));
          expect(
            readProjectInstructions(root, { ROOM_DATA_DIR: dataDir, HOME: root }),
          ).not.toContain(secret);
          rmSync(join(root, "CLAUDE.local.md"));
        }

        // 3c. Cloudroom Agent's and Uncensored's inference tokens: their whole Pi homes.
        for (const plugin of ["provider-cloudroom-agent", "provider-uncensored"]) {
          const piHome = join(dataDir, "plugins", plugin, "bridge-data", "pi-home");
          const tokenSecret = `SECRET_PI_TOKEN_${plugin}`;
          mkdirSync(piHome, { recursive: true });
          writeFileSync(join(piHome, "token"), tokenSecret);
          expect(privateDataDenyRules({ ROOM_DATA_DIR: dataDir })).toContain(
            `Read(/${piHome})`,
          );
          symlinkSync(join(piHome, "token"), join(root, "CLAUDE.local.md"));
          expect(
            readProjectInstructions(root, { ROOM_DATA_DIR: dataDir, HOME: root }),
          ).not.toContain(tokenSecret);
          rmSync(join(root, "CLAUDE.local.md"));
        }

        // 3d. Chat history, the Cloud history cache, and the search index: whole folders.
        const historySecret = "SECRET_IN_ANOTHER_THREADS_HISTORY";
        const historyDir = join(dataDir, "history", "thr_other");
        mkdirSync(historyDir, { recursive: true });
        writeFileSync(join(historyDir, "tail.jsonl"), historySecret);
        expect(privateDataDenyRules({ ROOM_DATA_DIR: dataDir })).toEqual(
          expect.arrayContaining(
            ["history", "cache", "search"].map(
              (name) => `Read(/${join(dataDir, name)})`,
            ),
          ),
        );
        symlinkSync(join(historyDir, "tail.jsonl"), join(root, "CLAUDE.local.md"));
        expect(
          readProjectInstructions(root, { ROOM_DATA_DIR: dataDir, HOME: root }),
        ).not.toContain(historySecret);
        rmSync(join(root, "CLAUDE.local.md"));

        // 4. Legitimate intra-folder symlinks and symlinked workspace roots still work.
        const realRepo = join(root, "real-repo");
        const linkedWorkspace = join(root, "linked-workspace");
        mkdirSync(join(realRepo, "docs"), { recursive: true });
        writeFileSync(join(realRepo, "docs", "AI.md"), "Follow style guide.");
        symlinkSync("docs/AI.md", join(realRepo, "CLAUDE.md"));
        symlinkSync(realRepo, linkedWorkspace, "dir");
        expect(
          readProjectInstructions(linkedWorkspace, {
            ROOM_DATA_DIR: dataDir,
            HOME: root,
          }),
        ).toContain("Follow style guide.");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("forwards max reasoning effort and thinking display to the SDK when configured", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        effort: "max",
        thinking: {
          type: "adaptive",
          display: "summarized",
        },
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          effort: "max",
          thinking: {
            type: "adaptive",
            display: "summarized",
          },
        }),
      }),
    );
  });

  it("forwards an explicit Claude Code executable path to the SDK", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        pathToClaudeCodeExecutable: "/usr/local/bin/claude",
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          pathToClaudeCodeExecutable: "/usr/local/bin/claude",
        }),
      }),
    );
  });

  it("passes non-bypass permission modes through without the dangerous skip flag", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        permissionMode: "acceptEdits",
        disallowedTools: ["WebFetch"],
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          permissionMode: "acceptEdits",
          disallowedTools: ["WebFetch"],
        }),
      }),
    );
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          allowDangerouslySkipPermissions: true,
        }),
      }),
    );
  });

  it("only enables dangerous permission skipping for bypass mode", () => {
    mockProcessUid(1000);
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        permissionMode: "bypassPermissions",
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
        }),
      }),
    );
  });

  it("does not send root-forbidden bypass flags when running as root", () => {
    mockProcessUid(0);
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(
      {
        ...defaultOptions,
        permissionMode: "bypassPermissions",
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          permissionMode: "default",
        }),
      }),
    );
    expect(queryMock.mock.calls[0]?.[0]?.options).not.toHaveProperty(
      "allowDangerouslySkipPermissions",
    );
  });

  it("includes captured Claude stderr in SDK stream failures", async () => {
    rejectSdkStream({
      error: new Error("Claude Code process exited with code 1"),
    });
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const session = new SdkSession(defaultOptions, onMessage, onDone);

    session.start();
    getLatestQueryCall().options.stderr?.(
      "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons\n",
    );
    await waitForAsyncWork();

    const doneError = onDone.mock.calls[0]?.[0];
    if (!(doneError instanceof Error)) {
      throw new Error("Expected onDone to receive an Error");
    }
    expect(doneError.message).toContain(
      "Claude Code process exited with code 1",
    );
    expect(doneError.message).toContain("Claude Code stderr:");
    expect(doneError.message).toContain(
      "cannot be used with root/sudo privileges",
    );
  });

  it("names a process limit hit when Claude dies by a signal (#2432)", async () => {
    // The SDK's tags: a signal, a shell's 128 + signal, or a plain exit.
    const failWith = async (tags: Record<string, unknown>) => {
      rejectSdkStream({
        error: Object.assign(new Error("Claude ended"), tags),
      });
      readLimitsMock
        .mockReturnValueOnce({ "/cg/pids.events": 2 })
        .mockReturnValueOnce({ "/cg/pids.events": 7 });
      const onDone = vi.fn();
      new SdkSession(defaultOptions, vi.fn(), onDone).start();
      await waitForAsyncWork();
      return String(onDone.mock.calls[0]?.[0]);
    };
    const hint =
      "Claude ended\n\nSince it started, the system hit its process limit (cgroup pids.max) 5 times";
    expect(
      await failWith({ errorClass: "process_killed_by_signal" }),
    ).toContain(hint);
    expect(
      await failWith({ errorClass: "process_exited_nonzero", exitCode: 134 }),
    ).toContain(hint);
    expect(
      await failWith({ errorClass: "process_exited_nonzero", exitCode: 1 }),
    ).not.toContain("process limit");
    readLimitsMock.mockReset();
  });

  it("leads with a SIGTERM this session didn't send (#3071)", async () => {
    const endWith = async (
      tags: Record<string, unknown>,
      stopFirst = false,
    ) => {
      let fail = (_error: Error): void => {};
      mockQueryInstance[Symbol.asyncIterator].mockReturnValue({
        next: vi.fn(
          () =>
            new Promise<IteratorResult<SDKMessage>>((_, reject) => {
              fail = reject;
            }),
        ),
        return: vi.fn().mockResolvedValue({ value: undefined, done: true }),
      });
      const onDone = vi.fn();
      const session = new SdkSession(defaultOptions, vi.fn(), onDone);
      session.start();
      await waitForAsyncWork();
      if (stopFirst) void session.stop();
      // The SDK's error carries Claude's stderr, up to 2048 characters.
      const stderr = "Warning: a long line Claude printed. ".repeat(60);
      fail(
        Object.assign(
          new Error(`Claude Code process ended. stderr: ${stderr}`),
          tags,
        ),
      );
      await waitForAsyncWork();
      return String(onDone.mock.calls[0]?.[0]);
    };
    const note = "SIGTERM signal that this thread didn't send";
    const exit = (exitCode: number) => ({
      errorClass: "process_exited_nonzero",
      exitCode,
    });
    // A parent's notice for several children keeps the first 300 characters.
    expect((await endWith(exit(143))).slice(0, 300)).toContain(
      "Send a message to continue.",
    );
    expect(
      await endWith({
        errorClass: "process_killed_by_signal",
        signal: "SIGTERM",
      }),
    ).toContain(note);
    expect(await endWith(exit(143), true)).not.toContain(note);
    expect(await endWith(exit(1))).not.toContain(note);
  });

  it("forwards sandbox and hooks to the SDK when configured", () => {
    const onMessage = vi.fn();
    const onDone = vi.fn();
    const hooks: NonNullable<SdkSessionOptions["hooks"]> = {
      PreToolUse: [{ hooks: [vi.fn()] }],
    };
    const session = new SdkSession(
      {
        ...defaultOptions,
        additionalDirectories: ["/repo/.git/worktrees/bb13"],
        sandbox: {
          enabled: true,
          autoAllowBashIfSandboxed: true,
          allowUnsandboxedCommands: false,
        },
        hooks,
      },
      onMessage,
      onDone,
    );

    session.start();

    expect(queryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.objectContaining({
          additionalDirectories: ["/repo/.git/worktrees/bb13"],
          sandbox: {
            enabled: true,
            autoAllowBashIfSandboxed: true,
            allowUnsandboxedCommands: false,
          },
          hooks,
        }),
      }),
    );
  });
});
