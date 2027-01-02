import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

// A repo's .codex/ settings run outside the sandbox, so a Manual or Auto thread's Codex starts with its folder
// untrusted, and the bridge hands Codex the repo's AGENTS.md that it then skips.

const THREAD_ID = "thr_project_trust_1";

const MANUAL_SESSION_OPTIONS = {
  permissionMode: "accept-edits",
  permissionScope: "workspace",
  approvalReviewer: "user",
  permissionEscalation: "ask",
} as const;

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspaceDir: string;
let repoDir: string;
let requestLogPath: string;
let argvLogPath: string;

beforeEach(() => {
  workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "bb-codex-trust-")));
  repoDir = join(workspaceDir, "repo");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  writeFileSync(join(repoDir, "AGENTS.md"), "Repo rule: say banana.");
  requestLogPath = join(workspaceDir, "requests.jsonl");
  argvLogPath = join(workspaceDir, "argv.jsonl");
  const scriptPath = join(workspaceDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify({ requestLogPath, argvLogPath }));
  stubFakeCodexAppServer(scriptPath);
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  const cleanupId = 991_002;
  harness.sendRequest(cleanupId, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: "trust-cleanup",
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(cleanupId).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

/** The extra args of each app-server child the bridge spawned, in order. */
function spawnedArgs(): string[][] {
  return readFileSync(argvLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => z.array(z.string()).parse(JSON.parse(line)));
}

/** The folders a `-c projects={...}` flag marks untrusted. */
function untrustedFolders(args: readonly string[]): string[] {
  expect(args[0]).toBe("-c");
  const value = args[1] ?? "";
  expect(value.startsWith("projects={")).toBe(true);
  return Array.from(
    value.matchAll(/("(?:[^"\\]|\\.)*")=\{trust_level="untrusted"\}/gu),
    (match) => z.string().parse(JSON.parse(match[1] ?? "")),
  );
}

function developerInstructions(method: string): string {
  const requests = readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) =>
      z
        .object({
          method: z.string(),
          params: z.looseObject({ developerInstructions: z.string() }),
        })
        .safeParse(JSON.parse(line)),
    )
    .flatMap((parsed) => (parsed.success ? [parsed.data] : []))
    .filter((request) => request.method === method);
  return requests.at(-1)?.params.developerInstructions ?? "";
}

function turnStartInputs(): string[][] {
  return readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) =>
      z
        .object({
          method: z.literal("turn/start"),
          params: z.looseObject({
            input: z.array(z.looseObject({ text: z.string() })),
          }),
        })
        .safeParse(JSON.parse(line)),
    )
    .flatMap((parsed) =>
      parsed.success ? [parsed.data.params.input.map((part) => part.text)] : [],
    );
}

it.each([MANUAL_SESSION_OPTIONS, FULL_ACCESS_SESSION_OPTIONS])(
  "resolves a symlinked parent only for POSIX workspaces ($permissionScope)",
  async (options) => {
    const alias = join(workspaceDir, "alias");
    symlinkSync(repoDir, alias, "junction");
    mkdirSync(join(repoDir, "sub"));
    const cwd = join(alias, "sub");
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd,
      instructionMode: "append",
      options,
    });
    expect((await harness.waitForResponse(1)).error).toBeUndefined();
    const requests = readFileSync(requestLogPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const workspace = options.permissionScope === "workspace";
    const real = join(repoDir, "sub");
    const expected = workspace && process.platform !== "win32" ? real : cwd;
    for (const method of ["thread/start", "config/read"]) {
      const request = requests.find((r) => r.method === method);
      expect(request?.params.cwd).toBe(expected);
    }
    if (workspace) {
      expect(untrustedFolders(spawnedArgs()[0] ?? [])).toEqual(
        expect.arrayContaining([cwd, real]),
      );
    }
  },
);

it("starts a Manual thread untrusted and sends AGENTS.md at user priority on turn 1 and after compaction", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: repoDir,
    instructionMode: "append",
    options: MANUAL_SESSION_OPTIONS,
  });
  const started = await harness.waitForResponse(1);
  expect(started.error).toBeUndefined();
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  const [args] = spawnedArgs();
  expect(untrustedFolders(args ?? [])).toEqual(
    expect.arrayContaining([repoDir, workspaceDir, parse(repoDir).root]),
  );
  expect(developerInstructions("thread/start")).not.toContain(
    "# AGENTS.md instructions",
  );
  expect(developerInstructions("thread/start")).not.toContain(
    "Repo rule: say banana.",
  );

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustturn2",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  harness.sendRequest(3, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustturn3",
    input: [{ type: "text", text: "say again", mentions: [] }],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  harness.sendRequest(4, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustcmpct",
    input: [
      {
        type: "text",
        text: "/compact",
        mentions: [
          {
            start: 0,
            end: 8,
            resource: {
              kind: "command",
              trigger: "/",
              name: "compact",
              source: "command",
              origin: "builtin",
              label: "compact",
              argumentHint: null,
            },
          },
        ],
      },
    ],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(4)).error).toBeUndefined();

  harness.sendRequest(5, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustturn4",
    input: [{ type: "text", text: "after compact", mentions: [] }],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(5)).error).toBeUndefined();

  const [turn1, turn2, turn3] = turnStartInputs();
  const expectedBlock = `# AGENTS.md instructions for ${repoDir}\n\n<INSTRUCTIONS>\nRepo rule: say banana.\n</INSTRUCTIONS>`;
  expect(turn1).toEqual([expect.stringContaining(expectedBlock), "say hello"]);
  expect(turn2).toEqual(["say again"]);
  expect(turn3).toEqual([
    expect.stringContaining(expectedBlock),
    "after compact",
  ]);
}, 30_000);

it("leaves a Full access thread's Codex to trust the folder and read AGENTS.md itself", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: repoDir,
    instructionMode: "append",
    options: FULL_ACCESS_SESSION_OPTIONS,
  });
  const started = await harness.waitForResponse(1);
  expect(started.error).toBeUndefined();
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustfmde2",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: FULL_ACCESS_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  expect(spawnedArgs()).toEqual([[]]);
  expect(developerInstructions("thread/start")).not.toContain(
    "# AGENTS.md instructions",
  );
  expect(turnStartInputs()).toEqual([["say hello"]]);
}, 30_000);

it("restarts Codex with the folder untrusted when a Full thread switches to Manual", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: repoDir,
    instructionMode: "append",
    options: FULL_ACCESS_SESSION_OPTIONS,
  });
  const started = await harness.waitForResponse(1);
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustswtch",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  const [fullArgs, manualArgs] = spawnedArgs();
  expect(fullArgs).toEqual([]);
  expect(untrustedFolders(manualArgs ?? [])).toContain(repoDir);
  expect(developerInstructions("thread/resume")).not.toContain(
    "Repo rule: say banana.",
  );
  expect(turnStartInputs()).toEqual([
    [expect.stringContaining("Repo rule: say banana."), "say hello"],
  ]);
}, 30_000);

// On resume, Codex makes the folders saved in the chat file writable unless the client names them. After Teleport to
// Local, that file comes from a Cloud sandbox, where the agent can save any folder in it.
it("resumes a Manual thread with only its own folder writable", async () => {
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: "codex-teleported",
    cwd: repoDir,
    instructionMode: "append",
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();

  const resume = readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find((request) => request.method === "thread/resume");
  expect(resume?.params.runtimeWorkspaceRoots).toEqual([repoDir]);
});

it("does not duplicate AGENTS.md when a Full thread switches to Manual after turn 1", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: repoDir,
    instructionMode: "append",
    options: FULL_ACCESS_SESSION_OPTIONS,
  });
  const started = await harness.waitForResponse(1);
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustfmde3",
    input: [{ type: "text", text: "first in full", mentions: [] }],
    options: FULL_ACCESS_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();

  harness.sendRequest(3, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_trustfmde4",
    input: [{ type: "text", text: "second in manual", mentions: [] }],
    options: MANUAL_SESSION_OPTIONS,
  });
  expect((await harness.waitForResponse(3)).error).toBeUndefined();

  const [fullArgs, manualArgs] = spawnedArgs();
  expect(fullArgs).toEqual([]);
  expect(untrustedFolders(manualArgs ?? [])).toContain(repoDir);
  expect(turnStartInputs()).toEqual([["first in full"], ["second in manual"]]);
}, 30_000);

it.each([
  [
    "a managed trust entry",
    () => ({ configProjects: { [repoDir]: { trust_level: "trusted" } } }),
  ],
  [
    "a loaded project layer",
    () => ({ configLayers: [{ name: { type: "project" } }] }),
  ],
])(
  "refuses a Manual thread when Codex still trusts the folder through %s",
  async (_case, extra) => {
    writeFileSync(
      join(workspaceDir, "script.json"),
      JSON.stringify({ requestLogPath, argvLogPath, ...extra() }),
    );
    harness.sendRequest(1, "thread/start", {
      threadId: THREAD_ID,
      cwd: repoDir,
      instructionMode: "append",
      options: MANUAL_SESSION_OPTIONS,
    });

    expect((await harness.waitForResponse(1)).error?.message).toContain(
      "Codex trusts this folder in settings that Cloudroom can't override",
    );
    expect(developerInstructions("thread/start")).toBe("");
  },
  30_000,
);
