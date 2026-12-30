import fs, {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PromptInput, RuntimePermissionPolicy } from "@cloudroom/domain";
import {
  buildCodexConfig,
  codexProjectTrustArgs,
  disableMcpServersOutside,
  codexTempRoots,
  buildPrivateDataDenyConfig,
  codexManagedPolicyError,
  combineWorkspaceWriteRoots,
  gitWritableRootsForWorkspace,
  keepShellEnvironmentSetKeys,
  shareThreadIdentityWithMcpServers,
  resolveCodexInstructionOverrides,
  toCodexDynamicTools,
  toCodexPermissionSettings,
  toCodexReasoningEffort,
  toCodexServiceTier,
  toCodexThreadPermissionSettings,
  toCodexUserInput,
  usesPrivateDataDenyProfile,
} from "./session-params.js";
import type { CodexSessionOptions } from "./session-params.js";

const PLAIN_CHAT =
  "request_user_input and request_user_input_async don't reach the user; ask in plain chat instead.";

const WORKSPACE_ASK_OPTIONS = {
  permissionMode: "accept-edits",
  permissionScope: "workspace",
  approvalReviewer: "user",
  permissionEscalation: "ask",
} satisfies RuntimePermissionPolicy;

const WORKSPACE_DENY_OPTIONS = {
  permissionMode: "accept-edits",
  permissionScope: "workspace",
  approvalReviewer: "user",
  permissionEscalation: "deny",
} satisfies RuntimePermissionPolicy;

const AUTO_ASK_OPTIONS = {
  permissionMode: "auto",
  permissionScope: "workspace",
  approvalReviewer: "automatic",
  permissionEscalation: "ask",
} satisfies RuntimePermissionPolicy;

const AUTO_DENY_OPTIONS = {
  permissionMode: "auto",
  permissionScope: "workspace",
  approvalReviewer: "automatic",
  permissionEscalation: "deny",
} satisfies RuntimePermissionPolicy;

const FULL_OPTIONS = {
  permissionMode: "full",
  permissionScope: "full",
  approvalReviewer: null,
  permissionEscalation: null,
} satisfies RuntimePermissionPolicy;

interface LinkedWorktreeFixture {
  cleanup(): void;
  commonDir: string;
  expectedWritableRoots: string[];
  gitDir: string;
  rootPath: string;
  workspacePath: string;
}

interface OptionalGitRootEscapeCase {
  label: string;
  outsidePrefix: string;
  relativePath: string;
}

interface UnsafeHeadRefCase {
  headContent: string;
  label: string;
}

interface InvalidCommonDirCase {
  label: string;
  setup(fixture: LinkedWorktreeFixture): void;
}

const optionalGitRootEscapeCases: readonly OptionalGitRootEscapeCase[] = [
  {
    label: "refs",
    outsidePrefix: "bb-codex-refs-escape-",
    relativePath: "refs",
  },
  {
    label: "logs refs",
    outsidePrefix: "bb-codex-logs-refs-escape-",
    relativePath: path.join("logs", "refs"),
  },
];

const unsafeHeadRefCases: readonly UnsafeHeadRefCase[] = [
  {
    label: "parent traversal",
    headContent: "ref: refs/heads/../main\n",
  },
  {
    label: "absolute path",
    headContent: "ref: /tmp/bb-main\n",
  },
  {
    label: "empty path segment",
    headContent: "ref: refs/heads//main\n",
  },
];

const invalidCommonDirCases: readonly InvalidCommonDirCase[] = [
  {
    label: "missing commondir",
    setup(fixture) {
      rmSync(path.join(fixture.gitDir, "commondir"), { force: true });
    },
  },
  {
    label: "empty commondir",
    setup(fixture) {
      writeFileSync(path.join(fixture.gitDir, "commondir"), "\n");
    },
  },
];

function createLinkedWorktreeFixture(): LinkedWorktreeFixture {
  const rootPath = realpathSync.native(
    mkdtempSync(path.join(tmpdir(), "bb-codex-worktree-")),
  );
  const workspacePath = path.join(rootPath, "worktree");
  const commonDir = path.join(rootPath, "repo.git");
  const gitDir = path.join(commonDir, "worktrees", "bb1");
  const headRef = "refs/heads/bb/probe";
  const headRefParent = path.join(commonDir, "refs", "heads", "bb");
  const headLogParent = path.join(commonDir, "logs", "refs", "heads", "bb");

  mkdirSync(workspacePath, { recursive: true });
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(path.join(commonDir, "objects"), { recursive: true });
  mkdirSync(headRefParent, { recursive: true });
  mkdirSync(headLogParent, { recursive: true });
  writeFileSync(path.join(workspacePath, ".git"), `gitdir: ${gitDir}\n`);
  writeFileSync(
    path.join(gitDir, "gitdir"),
    `${path.join(workspacePath, ".git")}\n`,
  );
  writeFileSync(path.join(gitDir, "commondir"), "../..\n");
  writeFileSync(path.join(gitDir, "HEAD"), `ref: ${headRef}\n`);

  return {
    cleanup() {
      rmSync(rootPath, { recursive: true, force: true });
    },
    commonDir,
    expectedWritableRoots: [
      gitDir,
      path.join(commonDir, "objects"),
      headRefParent,
      headLogParent,
    ],
    gitDir,
    rootPath,
    workspacePath,
  };
}

function dedupeRoots(roots: readonly string[]): string[] {
  return [...new Set(roots)];
}

function workspaceConfigForCwd(args: {
  cwd: string;
  additionalWorkspaceWriteRoots?: string[];
}): ReturnType<typeof buildCodexConfig> {
  return buildCodexConfig({
    threadId: "bb-thread-1",
    additionalWorkspaceWriteRoots: args.additionalWorkspaceWriteRoots ?? [],
    gitWritableRoots: gitWritableRootsForWorkspace(args.cwd),
    options: WORKSPACE_ASK_OPTIONS,
  });
}

function expectWorkspaceWriteWritableRootsConfigAbsent(
  config: ReturnType<typeof buildCodexConfig>,
): void {
  expect(config).toEqual(
    expect.not.objectContaining({
      "sandbox_workspace_write.writable_roots": expect.anything(),
    }),
  );
}

describe("gitWritableRootsForWorkspace", () => {
  it("rejects linked worktree git roots that escape canonical containment", () => {
    const fixture = createLinkedWorktreeFixture();
    try {
      writeFileSync(path.join(fixture.workspacePath, ".git"), "gitdir: /\n");

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
      expectWorkspaceWriteWritableRootsConfigAbsent(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects linked worktree git roots from a foreign workspace", () => {
    const fixture = createLinkedWorktreeFixture();
    const foreignFixture = createLinkedWorktreeFixture();
    try {
      writeFileSync(
        path.join(fixture.workspacePath, ".git"),
        `gitdir: ${foreignFixture.gitDir}\n`,
      );

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
      expectWorkspaceWriteWritableRootsConfigAbsent(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      );
    } finally {
      fixture.cleanup();
      foreignFixture.cleanup();
    }
  });

  it("rejects symlinked workspace .git files", () => {
    const fixture = createLinkedWorktreeFixture();
    const foreignFixture = createLinkedWorktreeFixture();
    try {
      rmSync(path.join(fixture.workspacePath, ".git"), { force: true });
      symlinkSync(
        path.join(foreignFixture.workspacePath, ".git"),
        path.join(fixture.workspacePath, ".git"),
      );

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
      expectWorkspaceWriteWritableRootsConfigAbsent(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      );
    } finally {
      fixture.cleanup();
      foreignFixture.cleanup();
    }
  });

  it("tolerates missing linked worktree ref and reflog dirs", () => {
    const fixture = createLinkedWorktreeFixture();
    const expectedWritableRoots = [
      fixture.gitDir,
      path.join(fixture.commonDir, "objects"),
    ];
    try {
      rmSync(path.join(fixture.commonDir, "refs"), {
        recursive: true,
        force: true,
      });
      rmSync(path.join(fixture.commonDir, "logs"), {
        recursive: true,
        force: true,
      });

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual(
        expectedWritableRoots,
      );
      expect(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      ).toMatchObject({
        "sandbox_workspace_write.writable_roots": expectedWritableRoots,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it.each(unsafeHeadRefCases)(
    "skips linked worktree ref/log roots for unsafe HEAD ref: $label",
    (testCase) => {
      const fixture = createLinkedWorktreeFixture();
      const expectedWritableRoots = [
        fixture.gitDir,
        path.join(fixture.commonDir, "objects"),
      ];
      try {
        writeFileSync(path.join(fixture.gitDir, "HEAD"), testCase.headContent);

        expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual(
          expectedWritableRoots,
        );
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("includes branch ref roots for detached HEAD so later branch commits can update refs", () => {
    const fixture = createLinkedWorktreeFixture();
    const expectedWritableRoots = [
      fixture.gitDir,
      path.join(fixture.commonDir, "objects"),
      path.join(fixture.commonDir, "refs", "heads"),
      path.join(fixture.commonDir, "logs", "refs", "heads"),
    ];
    try {
      writeFileSync(
        path.join(fixture.gitDir, "HEAD"),
        "0123456789abcdef0123456789abcdef01234567\n",
      );

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual(
        expectedWritableRoots,
      );
      expect(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      ).toMatchObject({
        "sandbox_workspace_write.writable_roots": expectedWritableRoots,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it.each(invalidCommonDirCases)(
    "rejects linked worktree git roots for $label",
    (testCase) => {
      const fixture = createLinkedWorktreeFixture();
      try {
        testCase.setup(fixture);

        expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
        expectWorkspaceWriteWritableRootsConfigAbsent(
          workspaceConfigForCwd({ cwd: fixture.workspacePath }),
        );
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("rejects linked worktree git roots when objects symlink escapes common dir", () => {
    const fixture = createLinkedWorktreeFixture();
    const outsideObjectsPath = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "bb-codex-objects-escape-")),
    );
    try {
      rmSync(path.join(fixture.commonDir, "objects"), {
        recursive: true,
        force: true,
      });
      symlinkSync(
        outsideObjectsPath,
        path.join(fixture.commonDir, "objects"),
        "dir",
      );

      const config = workspaceConfigForCwd({ cwd: fixture.workspacePath });

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
      expect(JSON.stringify(config)).not.toContain(outsideObjectsPath);
      expectWorkspaceWriteWritableRootsConfigAbsent(config);
    } finally {
      fixture.cleanup();
      rmSync(outsideObjectsPath, { recursive: true, force: true });
    }
  });

  it("rejects linked worktree git roots when worktrees symlink escapes common dir", () => {
    const fixture = createLinkedWorktreeFixture();
    const outsideWorktreesPath = realpathSync.native(
      mkdtempSync(path.join(tmpdir(), "bb-codex-worktrees-escape-")),
    );
    try {
      rmSync(path.join(fixture.commonDir, "worktrees"), {
        recursive: true,
        force: true,
      });

      const escapedGitDir = path.join(outsideWorktreesPath, "bb1");
      mkdirSync(escapedGitDir, { recursive: true });
      writeFileSync(
        path.join(escapedGitDir, "gitdir"),
        `${path.join(fixture.workspacePath, ".git")}\n`,
      );
      writeFileSync(
        path.join(escapedGitDir, "commondir"),
        `${fixture.commonDir}\n`,
      );
      writeFileSync(
        path.join(escapedGitDir, "HEAD"),
        "ref: refs/heads/bb/probe\n",
      );
      symlinkSync(
        outsideWorktreesPath,
        path.join(fixture.commonDir, "worktrees"),
        "dir",
      );

      const config = workspaceConfigForCwd({ cwd: fixture.workspacePath });

      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
      expect(JSON.stringify(config)).not.toContain(outsideWorktreesPath);
      expectWorkspaceWriteWritableRootsConfigAbsent(config);
    } finally {
      fixture.cleanup();
      rmSync(outsideWorktreesPath, { recursive: true, force: true });
    }
  });

  it.each(optionalGitRootEscapeCases)(
    "rejects linked worktree git roots when $label symlink escapes common dir",
    (escapeCase) => {
      const fixture = createLinkedWorktreeFixture();
      const outsidePath = realpathSync.native(
        mkdtempSync(path.join(tmpdir(), escapeCase.outsidePrefix)),
      );
      try {
        const escapePath = path.join(
          fixture.commonDir,
          escapeCase.relativePath,
        );
        rmSync(escapePath, {
          recursive: true,
          force: true,
        });
        symlinkSync(outsidePath, escapePath, "dir");

        const config = workspaceConfigForCwd({ cwd: fixture.workspacePath });

        expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual([]);
        expect(JSON.stringify(config)).not.toContain(outsidePath);
        expectWorkspaceWriteWritableRootsConfigAbsent(config);
      } finally {
        fixture.cleanup();
        rmSync(outsidePath, { recursive: true, force: true });
      }
    },
  );

  it("carries the captured git writable roots into the workspace-write config", () => {
    const fixture = createLinkedWorktreeFixture();
    try {
      expect(gitWritableRootsForWorkspace(fixture.workspacePath)).toEqual(
        fixture.expectedWritableRoots,
      );
      expect(
        workspaceConfigForCwd({ cwd: fixture.workspacePath }),
      ).toMatchObject({
        "sandbox_workspace_write.writable_roots": fixture.expectedWritableRoots,
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("combines additional workspace roots with the git roots, deduped, additional first", () => {
    const fixture = createLinkedWorktreeFixture();
    const additionalWorkspaceWriteRoots = [
      path.join(fixture.rootPath, "host-extra-root"),
      fixture.gitDir,
    ];
    const expectedWritableRoots = dedupeRoots([
      ...additionalWorkspaceWriteRoots,
      ...fixture.expectedWritableRoots,
    ]);
    try {
      const gitWritableRoots = gitWritableRootsForWorkspace(
        fixture.workspacePath,
      );

      expect(
        combineWorkspaceWriteRoots(
          gitWritableRoots,
          additionalWorkspaceWriteRoots,
        ),
      ).toEqual(expectedWritableRoots);
      expect(
        workspaceConfigForCwd({
          cwd: fixture.workspacePath,
          additionalWorkspaceWriteRoots,
        }),
      ).toMatchObject({
        "sandbox_workspace_write.writable_roots": expectedWritableRoots,
      });
    } finally {
      fixture.cleanup();
    }
  });
});

function permissionSettings(
  options: CodexSessionOptions,
  additionalWorkspaceWriteRoots: readonly string[] = [],
) {
  return toCodexPermissionSettings({
    additionalWorkspaceWriteRoots,
    gitWritableRoots: [],
    options,
  });
}

describe("codex permission settings", () => {
  it("defaults full permission scope to unreviewed danger-full-access", () => {
    expect(toCodexThreadPermissionSettings(FULL_OPTIONS)).toEqual({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
    });
    expect(permissionSettings(FULL_OPTIONS)).toEqual({
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
      sandboxPolicy: { type: "dangerFullAccess" },
    });
    expect(
      resolveCodexInstructionOverrides({
        instructionMode: "append",
        options: {},
      }),
    ).toEqual({ developerInstructions: PLAIN_CHAT });
  });

  it("maps accept-edits to user-reviewed workspace approvals", () => {
    expect(toCodexThreadPermissionSettings(WORKSPACE_ASK_OPTIONS)).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    });
  });

  it("keeps automatic review on-request under deny escalation", () => {
    expect(toCodexThreadPermissionSettings(AUTO_DENY_OPTIONS)).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
    expect(permissionSettings(AUTO_DENY_OPTIONS)).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
    });
  });

  it("maps deny escalation to no approval prompts while staying workspace-write", () => {
    expect(
      toCodexThreadPermissionSettings(WORKSPACE_DENY_OPTIONS),
    ).toMatchObject({
      approvalPolicy: "never",
      sandbox: "workspace-write",
    });
  });

  it("maps workspace-write to the full workspaceWrite sandbox policy", () => {
    expect(permissionSettings(WORKSPACE_ASK_OPTIONS)).toEqual({
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [tmpdir()],
        networkAccess: true,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: false,
      },
    });
  });

  it("passes additional workspace-write roots through in order", () => {
    expect(
      permissionSettings(WORKSPACE_ASK_OPTIONS, [
        "/repo/.git/worktrees/bb13",
        "/repo/.git/objects",
        "/repo/.git/refs",
        "/repo/.git/logs",
      ]).sandboxPolicy,
    ).toMatchObject({
      type: "workspaceWrite",
      writableRoots: [
        "/repo/.git/worktrees/bb13",
        "/repo/.git/objects",
        "/repo/.git/refs",
        "/repo/.git/logs",
        tmpdir(),
      ],
    });
  });

  it("makes only known temp folders writable, never a TMPDIR a repo's Codex config sets (#4449)", () => {
    expect(
      permissionSettings({
        ...WORKSPACE_ASK_OPTIONS,
        envVars: { TMPDIR: "/custom/tmp" },
      }).sandboxPolicy,
    ).toMatchObject({
      writableRoots: [tmpdir(), "/custom/tmp"],
      excludeTmpdirEnvVar: true,
    });
    expect(codexTempRoots({ TMPDIR: "../.." })).toEqual([tmpdir()]);
  });

  it("maps auto to automatic workspace review", () => {
    expect(permissionSettings(AUTO_ASK_OPTIONS)).toMatchObject({
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxPolicy: {
        type: "workspaceWrite",
        networkAccess: true,
      },
    });
  });
});

describe("codexManagedPolicyError", () => {
  const ON_REQUEST_USER_ONLY = {
    allowedApprovalPolicies: ["on-request"],
    allowedApprovalsReviewers: ["user"],
  };
  const SOL_NEEDS_AUTO_REVIEW = {
    autoReview: { requiredOnModels: ["gpt-6.1-sol"] },
  };
  it.each([
    [FULL_OPTIONS, null, null, null],
    [FULL_OPTIONS, { allowedApprovalPolicies: null }, null, null],
    [WORKSPACE_ASK_OPTIONS, ON_REQUEST_USER_ONLY, null, null],
    [
      FULL_OPTIONS,
      ON_REQUEST_USER_ONLY,
      null,
      `does not allow approval_policy "never" (allowed: "on-request"). Switch this thread's permission mode to Manual.`,
    ],
    [
      AUTO_ASK_OPTIONS,
      ON_REQUEST_USER_ONLY,
      null,
      `does not allow approvals_reviewer "auto_review" (allowed: "user"). Switch this thread's permission mode to Manual.`,
    ],
    // Codex 0.136 reports auto_review as guardian_subagent.
    [
      AUTO_ASK_OPTIONS,
      { allowedApprovalsReviewers: ["guardian_subagent"] },
      null,
      null,
    ],
    [
      FULL_OPTIONS,
      { allowedSandboxModes: ["workspace-write"] },
      null,
      `does not allow sandbox_mode "danger-full-access" (allowed: "workspace-write"). Switch this thread's permission mode to Manual or Auto.`,
    ],
    [
      WORKSPACE_ASK_OPTIONS,
      { allowedSandboxModes: ["read-only"] },
      null,
      "No Cloudroom permission mode fits it; ask your Codex admin.",
    ],
    [
      WORKSPACE_ASK_OPTIONS,
      SOL_NEEDS_AUTO_REVIEW,
      "gpt-6.1-sol",
      `does not allow model "gpt-6.1-sol" with approvals_reviewer "user" (allowed: "auto_review"). Switch this thread's permission mode to Auto.`,
    ],
    // Codex strips one provider prefix before matching.
    [
      WORKSPACE_ASK_OPTIONS,
      SOL_NEEDS_AUTO_REVIEW,
      "openai/gpt-6.1-sol",
      `does not allow model "openai/gpt-6.1-sol" with approvals_reviewer "user"`,
    ],
    [WORKSPACE_ASK_OPTIONS, SOL_NEEDS_AUTO_REVIEW, "gpt-5.5", null],
    // Codex's default model may need auto review, so Manual is not suggested.
    [
      FULL_OPTIONS,
      { ...SOL_NEEDS_AUTO_REVIEW, allowedApprovalPolicies: ["on-request"] },
      null,
      `(allowed: "on-request"). Switch this thread's permission mode to Auto.`,
    ],
  ])("%o under %o on %s", (options, requirements, model, expected) => {
    const error = codexManagedPolicyError(options, requirements, model);
    if (expected === null) expect(error).toBeNull();
    else expect(error).toContain(expected);
  });
});

function configFor(options: CodexSessionOptions) {
  return buildCodexConfig({
    threadId: "bb-thread-1",
    additionalWorkspaceWriteRoots: [],
    gitWritableRoots: [],
    options,
  });
}

describe("buildCodexConfig", () => {
  it("disables provider user-input requests without overriding web search", () => {
    const config = configFor(FULL_OPTIONS);

    expect(config).toMatchObject({
      "features.default_mode_request_user_input": false,
      "tools.experimental_request_user_input.enabled": false,
    });
    expect(JSON.stringify(config)).not.toContain("tools.web_search");
  });

  it("turns off the Codex app's browser and computer-use plugins", () => {
    expect(configFor(FULL_OPTIONS)).toMatchObject({
      "plugins.browser@openai-bundled.enabled": false,
      "plugins.chrome@openai-bundled.enabled": false,
      "plugins.chrome-dev@openai-bundled.enabled": false,
      "plugins.chrome-internal@openai-bundled.enabled": false,
      "plugins.computer-use@openai-bundled.enabled": false,
      "plugins.unified-computer-use@openai-bundled.enabled": false,
    });
  });

  it("disables Codex memory recall and generation", () => {
    expect(configFor({ ...FULL_OPTIONS, memoryEnabled: false })).toMatchObject({
      "memories.generate_memories": false,
      "memories.use_memories": false,
    });
  });

  it("disables Codex native subagents", () => {
    expect(
      configFor({ ...FULL_OPTIONS, providerSubagentsEnabled: false }),
    ).toMatchObject({
      "features.multi_agent": false,
      "features.multi_agent_v2.max_concurrent_threads_per_session": 1,
    });
  });

  it("injects contributed environment into session params and drops invalid keys", () => {
    const config = configFor({
      ...FULL_OPTIONS,
      envVars: {
        "BAD.KEY": "ignored",
        PLUGIN_API_URL: "http://127.0.0.1:3334/plugins/example/auth",
        TEST_VAR: "123",
      },
    });

    expect(config).toMatchObject({
      "shell_environment_policy.set.ROOM_THREAD_ID": "bb-thread-1",
      "shell_environment_policy.set.PLUGIN_API_URL":
        "http://127.0.0.1:3334/plugins/example/auth",
      "shell_environment_policy.set.TEST_VAR": "123",
    });
    expect(config).not.toMatchObject({
      "shell_environment_policy.set.BAD.KEY": "ignored",
    });
  });

  it("keeps the thread identity through a user's Codex env allowlist", () => {
    const config = configFor({
      ...FULL_OPTIONS,
      envVars: { ROOM_PROJECT_ID: "p1" },
    })!;
    expect(
      keepShellEnvironmentSetKeys(config, {
        include_only: ["PATH", "ROOM_PROJECT_ID"],
      }),
    ).toEqual({
      "shell_environment_policy.include_only": [
        "PATH",
        "ROOM_PROJECT_ID",
        "ROOM_THREAD_ID",
      ],
    });
    expect(
      keepShellEnvironmentSetKeys(config, { filters: { PATH: "include" } }),
    ).toEqual({
      "shell_environment_policy.filters.ROOM_THREAD_ID": "include",
      "shell_environment_policy.filters.ROOM_PROJECT_ID": "include",
    });
    expect(
      keepShellEnvironmentSetKeys(config, { filters: { "AWS_*": "exclude" } }),
    ).toEqual({});
  });

  it("gives stdio MCP servers the thread identity, not URL servers or other keys", () => {
    const config = configFor({
      ...FULL_OPTIONS,
      envVars: { ROOM_THREAD_STORAGE: "/s", PATH: "/bin" },
    })!;
    expect(
      shareThreadIdentityWithMcpServers(config, {
        ctx: { command: "node" },
        web: { command: null },
        "bad.name": { command: "x" },
        own: { command: "x", env: { ROOM_THREAD_ID: "mine" } },
      }),
    ).toEqual({
      "mcp_servers.ctx.env.ROOM_THREAD_ID": "bb-thread-1",
      "mcp_servers.ctx.env.ROOM_THREAD_STORAGE": "/s",
      "mcp_servers.own.env.ROOM_THREAD_STORAGE": "/s",
    });
  });

  it("turns off only configured MCP servers outside the allowed ones", () => {
    const servers = { alpha: {}, beta: {}, "bad.name": {} };
    expect(disableMcpServersOutside(undefined, servers)).toEqual({});
    expect(disableMcpServersOutside([], servers)).toEqual({
      "mcp_servers.alpha.enabled": false,
      "mcp_servers.beta.enabled": false,
    });
    expect(disableMcpServersOutside(["beta", "gone"], servers)).toEqual({
      "mcp_servers.alpha.enabled": false,
    });
  });

  it("maps the reasoning level onto model_reasoning_effort", () => {
    expect(
      configFor({ ...FULL_OPTIONS, reasoningLevel: "high" }),
    ).toMatchObject({ model_reasoning_effort: "high" });
    expect(configFor({ ...FULL_OPTIONS, reasoningLevel: "max" })).toMatchObject(
      {
        model_reasoning_effort: "max",
      },
    );
    expect(
      configFor({ ...FULL_OPTIONS, reasoningLevel: "ultra" }),
    ).toMatchObject({ model_reasoning_effort: "ultra" });
    expect(
      configFor({ ...FULL_OPTIONS, reasoningLevel: "persistent" }),
    ).toMatchObject({ model_reasoning_effort: "persistent" });
  });

  it("omits the writable-roots key for a full-access session", () => {
    expectWorkspaceWriteWritableRootsConfigAbsent(
      buildCodexConfig({
        threadId: "bb-thread-1",
        additionalWorkspaceWriteRoots: ["/repo/.git/objects"],
        gitWritableRoots: [],
        options: FULL_OPTIONS,
      }),
    );
  });
});

describe("resolveCodexInstructionOverrides", () => {
  it("appends instructions as developer instructions", () => {
    const overrides = resolveCodexInstructionOverrides({
      instructionMode: "append",
      options: { instructions: "Focus on the failing tests first." },
    });

    expect(overrides).toEqual({
      developerInstructions: `${PLAIN_CHAT}\n\nFocus on the failing tests first.`,
    });
    expect(overrides).not.toHaveProperty("baseInstructions");
  });

  it("replaces instructions as base instructions", () => {
    const overrides = resolveCodexInstructionOverrides({
      instructionMode: "replace",
      options: { instructions: "Use this as the complete base prompt." },
    });

    expect(overrides).toEqual({
      baseInstructions: "Use this as the complete base prompt.",
      developerInstructions: PLAIN_CHAT,
    });
  });

  it("warns only workspace threads about read-only .agents and .codex (#1294)", () => {
    for (const instructionMode of ["append", "replace"] as const) {
      const developerInstructions = (permissionScope: "workspace" | "full") =>
        resolveCodexInstructionOverrides({
          instructionMode,
          options: { instructions: "Base.", permissionScope },
        }).developerInstructions;
      expect(developerInstructions("workspace")).toContain(PLAIN_CHAT);
      expect(developerInstructions("workspace")).toContain(
        "git status --porcelain",
      );
      expect(developerInstructions("full")).not.toContain("git status");
    }
  });

  it("tells only Windows workspace threads to escalate an unfound room-cli (#1805)", () => {
    const developerInstructions = (
      platform: NodeJS.Platform,
      permissionScope: "workspace" | "full",
    ) =>
      resolveCodexInstructionOverrides({
        instructionMode: "append",
        platform,
        options: { permissionScope },
      }).developerInstructions;
    expect(developerInstructions("win32", "workspace")).toContain(
      'room-cli.cmd is "not recognized"',
    );
    expect(developerInstructions("win32", "full")).not.toContain("room-cli");
    expect(developerInstructions("darwin", "workspace")).not.toContain(
      "room-cli",
    );
  });

  it("tells only never-asking sessions how to get past a prompt rule (#1456)", () => {
    const developerInstructions = (
      options: typeof FULL_OPTIONS | typeof WORKSPACE_ASK_OPTIONS,
    ) =>
      resolveCodexInstructionOverrides({
        approvalPolicy: toCodexThreadPermissionSettings(options).approvalPolicy,
        instructionMode: "append",
        options,
      }).developerInstructions;
    expect(developerInstructions(FULL_OPTIONS)).toContain(
      "AskForApproval is set to Never",
    );
    expect(developerInstructions(FULL_OPTIONS)).toContain(
      "switch this thread to Manual",
    );
    expect(developerInstructions(WORKSPACE_ASK_OPTIONS)).not.toContain(
      "AskForApproval",
    );
  });
});

describe("codexProjectTrustArgs", () => {
  const untrustedFolders = (args: readonly string[]) => {
    expect(args[0]).toBe("-c");
    const value = args[1] ?? "";
    expect(value.startsWith("projects={") && value.endsWith("}")).toBe(true);
    return Array.from(
      value.matchAll(/("(?:[^"\\]|\\.)*")=\{trust_level="untrusted"\}/gu),
      (match) => String(JSON.parse(match[1] ?? "")),
    );
  };

  it("adds nothing in Full access", () => {
    expect(codexProjectTrustArgs("/repo", FULL_OPTIONS)).toEqual([]);
  });

  it("marks cwd and every folder above it untrusted, each through its own links", () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "codex-trust-")));
    try {
      // cwd base/one/two is base/b/deep, and only base/one itself leads to base/a.
      mkdirSync(path.join(base, "a"));
      mkdirSync(path.join(base, "b", "deep"), { recursive: true });
      symlinkSync(path.join(base, "a"), path.join(base, "one"));
      symlinkSync(path.join(base, "b", "deep"), path.join(base, "a", "two"));
      const folders = untrustedFolders(
        codexProjectTrustArgs(
          path.join(base, "one", "two"),
          WORKSPACE_ASK_OPTIONS,
        ),
      );
      expect(folders).toEqual(
        expect.arrayContaining([
          path.join(base, "one", "two"),
          path.join(base, "b", "deep"),
          path.join(base, "one"),
          path.join(base, "a"),
          path.join(base, "b"),
          base,
          path.parse(base).root,
        ]),
      );
      expect(new Set(folders).size).toBe(folders.length);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("quotes any folder name as a TOML string", () => {
    const odd = '/w/a "quoted" \\ dir.v2/\u007f\ttab';
    expect(
      untrustedFolders(codexProjectTrustArgs(odd, AUTO_ASK_OPTIONS, "linux")),
    ).toEqual(
      expect.arrayContaining([odd, '/w/a "quoted" \\ dir.v2', "/w", "/"]),
    );
    expect(
      codexProjectTrustArgs(odd, AUTO_ASK_OPTIONS, "linux")[1],
    ).not.toContain("\u007f");
  });

  it("adds each Windows folder lowercased like Codex (ASCII only), which it looks up first", () => {
    expect(
      untrustedFolders(
        codexProjectTrustArgs(
          "C:\\Users\\Änn\\Repo",
          WORKSPACE_ASK_OPTIONS,
          "win32",
        ),
      ),
    ).toEqual([
      "C:\\Users\\Änn\\Repo",
      "c:\\users\\Änn\\repo",
      "C:\\Users\\Änn",
      "c:\\users\\Änn",
      "C:\\Users",
      "c:\\users",
      "C:\\",
      "c:\\",
    ]);
  });
});

describe("toCodexReasoningEffort", () => {
  it("maps the top of the bb reasoning ladder", () => {
    expect(toCodexReasoningEffort("max")).toBe("max");
    expect(toCodexReasoningEffort("ultra")).toBe("ultra");
  });

  it("rejects ultracode because Codex does not support it", () => {
    expect(() => toCodexReasoningEffort("ultracode")).toThrow(
      "Codex does not support the ultracode reasoning level.",
    );
  });
});

describe("toCodexServiceTier", () => {
  it("forwards only the fast tier", () => {
    expect(toCodexServiceTier("fast")).toBe("fast");
    expect(toCodexServiceTier("default")).toBeNull();
    expect(toCodexServiceTier(undefined)).toBeUndefined();
  });
});

describe("toCodexDynamicTools", () => {
  it("passes dynamic tool specs through with their input schema intact", () => {
    expect(
      toCodexDynamicTools([
        {
          name: "bb_test_ping",
          description: "Ping the host",
          inputSchema: {
            type: "object",
            properties: {
              ping: { type: "boolean" },
            },
            required: ["ping"],
          },
        },
      ]),
    ).toEqual([
      {
        type: "function",
        name: "bb_test_ping",
        description: "Ping the host",
        inputSchema: {
          type: "object",
          properties: {
            ping: { type: "boolean" },
          },
          required: ["ping"],
        },
      },
    ]);
    expect(toCodexDynamicTools(undefined)).toBeUndefined();
  });
});

describe("toCodexUserInput", () => {
  it("maps every prompt input variant, rendering local files as text", () => {
    const input: PromptInput[] = [
      { type: "text", text: "hello", mentions: [] },
      { type: "image", url: "https://example.com/a.png" },
      { type: "localImage", path: "/tmp/shot.png" },
      { type: "localFile", path: "/tmp/notes.md" },
    ];

    expect(toCodexUserInput(input)).toEqual([
      { type: "text", text: "hello", text_elements: [] },
      { type: "image", url: "https://example.com/a.png" },
      { type: "localImage", path: "/tmp/shot.png" },
      {
        type: "text",
        text: "[Attached file: /tmp/notes.md]",
        text_elements: [],
      },
    ]);
  });
});

describe("private data deny profile", () => {
  const envVars = { ROOM_DATA_DIR: "/data" };

  it("denies the data folder's secrets to sandboxed commands", () => {
    const config = buildCodexConfig({
      threadId: "bb-thread-1",
      additionalWorkspaceWriteRoots: [],
      gitWritableRoots: [],
      options: { ...WORKSPACE_ASK_OPTIONS, envVars },
    });
    expect(usesPrivateDataDenyProfile(config)).toBe(
      process.platform !== "win32",
    );
    if (process.platform === "win32") return;
    expect(config?.["permissions.cloudroom.filesystem"]).toMatchObject({
      ":root": "read",
      ":workspace_roots": { ".": "write" },
      "/data/auth.json": "deny",
      "/data/cloudroom.json": "deny",
      "/data/config.json": "deny",
      "/data/env.json": "deny",
      "/data/plugins/accounts/antigravity": "deny",
      "/data/plugins/accounts/antigravity-local-backup.json": "deny",
      "/data/plugins/accounts/antigravity-mac-cloud": "deny",
      "/data/plugins/provider-cloudroom-agent/bridge-data/pi-home": "deny",
      "/data/plugins/provider-uncensored/bridge-data/pi-home": "deny",
      "/data/history": "deny",
      "/data/cache": "deny",
      "/data/search": "deny",
    });
  });

  it("leaves a missing path out on Linux only where bwrap would make an empty file for it (#3947)", () => {
    // Not this computer's own Cloudroom, whose folder is listed too.
    vi.stubEnv("HOME", "/no-home");
    // Outside every folder the sandbox can write: kept, so a secret made
    // mid-session is hidden from the next command.
    expect(
      buildPrivateDataDenyConfig(envVars, "linux")[
        "permissions.cloudroom.filesystem"
      ],
    ).toHaveProperty(["/data/cloudroom.json"], "deny");
    // Inside the session's folder: nothing there exists, so nothing is listed.
    const inProject = buildCodexConfig({
      threadId: "bb-thread-1",
      cwd: "/",
      additionalWorkspaceWriteRoots: [],
      gitWritableRoots: [],
      options: { ...WORKSPACE_ASK_OPTIONS, envVars },
    });
    expect(usesPrivateDataDenyProfile(inProject)).toBe(
      process.platform === "darwin",
    );
    // Inside the temp folder, as here: only what exists.
    const dataDir = mkdtempSync(path.join(tmpdir(), "codex-private-data-"));
    try {
      writeFileSync(path.join(dataDir, "auth.json"), "{}");
      const real = realpathSync(dataDir);
      const linux = buildPrivateDataDenyConfig(
        { ROOM_DATA_DIR: dataDir },
        "linux",
      );
      expect(linux["permissions.cloudroom.filesystem"]).toMatchObject({
        [path.join(real, "auth.json")]: "deny",
        [path.join(real, "history")]: "deny",
      });
      expect(linux["permissions.cloudroom.filesystem"]).not.toHaveProperty([
        path.join(real, "cloudroom.json"),
      ]);
      // macOS makes no file for a missing path.
      expect(
        buildPrivateDataDenyConfig({ ROOM_DATA_DIR: dataDir }, "darwin")[
          "permissions.cloudroom.filesystem"
        ],
      ).toHaveProperty([path.join(real, "cloudroom.json")], "deny");
    } finally {
      vi.unstubAllEnvs();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("denies only the server key in a proof folder the sandbox can't write, so approved commands can prove (#4449)", () => {
    const proofs = "/data/caller-proofs";
    const exists = vi
      .spyOn(fs, "existsSync")
      .mockImplementation((entry) => entry === proofs);
    try {
      const outside = buildPrivateDataDenyConfig(envVars, "darwin")[
        "permissions.cloudroom.filesystem"
      ];
      expect(outside).toHaveProperty([`${proofs}/server-key`], "deny");
      expect(outside).not.toHaveProperty([proofs]);
      // Where the sandbox can write, only a deny keeps it from proving (#2192).
      expect(
        buildPrivateDataDenyConfig(envVars, "darwin", ["/data"])[
          "permissions.cloudroom.filesystem"
        ],
      ).toHaveProperty([proofs], "deny");
      // Codex makes a custom TMPDIR writable too.
      expect(
        buildPrivateDataDenyConfig({ ...envVars, TMPDIR: "/data" }, "darwin")[
          "permissions.cloudroom.filesystem"
        ],
      ).toHaveProperty([proofs], "deny");
    } finally {
      exists.mockRestore();
    }
  });

  it("adds nothing in Full access, so Codex never runs bwrap to start it (#3622)", () => {
    expect(
      usesPrivateDataDenyProfile(
        buildCodexConfig({
          threadId: "bb-thread-1",
          additionalWorkspaceWriteRoots: [],
          gitWritableRoots: [],
          options: { ...FULL_OPTIONS, envVars },
        }),
      ),
    ).toBe(false);
  });

  it("adds nothing on Windows or without a data folder", () => {
    expect(buildPrivateDataDenyConfig(envVars, "win32")).toEqual({});
    expect(buildPrivateDataDenyConfig({}, "darwin")).toEqual({});
    expect(
      usesPrivateDataDenyProfile(
        buildCodexConfig({
          threadId: "bb-thread-1",
          additionalWorkspaceWriteRoots: [],
          gitWritableRoots: [],
          options: WORKSPACE_ASK_OPTIONS,
        }),
      ),
    ).toBe(false);
  });
});
