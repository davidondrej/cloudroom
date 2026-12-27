import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBuiltinPlanCommandTextInput } from "@cloudroom/domain";
import { experimental_createBridgeJsonRpcTestHarness as createBridgeJsonRpcTestHarness } from "@cloudroom/plugin-sdk/provider-bridge/testing";
import { z } from "zod";
import { handleLine } from "./bridge.js";
import {
  FULL_ACCESS_SESSION_OPTIONS,
  stubFakeCodexAppServer,
} from "./fake-codex-app-server-harness.js";

const THREAD_ID = "thr_signature_1";

const autoAskSessionOptions = {
  permissionMode: "auto",
  permissionScope: "workspace",
  approvalReviewer: "automatic",
  permissionEscalation: "ask",
} as const;

const autoDenySessionOptions = {
  ...autoAskSessionOptions,
  permissionEscalation: "deny",
} as const;

let harness: ReturnType<typeof createBridgeJsonRpcTestHarness>;
let workspaceDir: string;
let requestLogPath: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), "bb-codex-signature-ws-"));
  requestLogPath = join(workspaceDir, "requests.jsonl");
  const scriptPath = join(workspaceDir, "script.json");
  writeFileSync(scriptPath, JSON.stringify({ requestLogPath }));
  stubFakeCodexAppServer(scriptPath);
  harness = createBridgeJsonRpcTestHarness(handleLine);
});

afterEach(async () => {
  const cleanupId = 991_001;
  harness.sendRequest(cleanupId, "thread/stop", {
    threadId: THREAD_ID,
    providerThreadId: "signature-cleanup",
    intent: "release",
    activeTurnId: null,
  });
  await harness.waitForResponse(cleanupId).catch(() => undefined);
  harness.restore();
  vi.unstubAllEnvs();
  rmSync(workspaceDir, { recursive: true, force: true });
});

it("keeps the constructed session for a turn whose options carry no envVars", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: {
      ...FULL_ACCESS_SESSION_OPTIONS,
      envVars: { PATH: "/usr/bin:/bin" },
    },
  });
  const started = await harness.waitForResponse(1);
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_signature2",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  const turn = await harness.waitForResponse(2);

  expect(turn.error).toBeUndefined();
  expect(
    harness.messages.filter((message) => message.method === "session/replaced"),
  ).toEqual([]);
}, 30_000);

// Codex sets agent shells' env only when a session starts, so the DeepAPI key an enrolled host gets with each turn
// must rebuild it, or the switch going off would not reach an open thread (#3119).
it("rebuilds the session when the DeepAPI key in the thread env goes away", async () => {
  const deepapi = {
    DEEPAPI_API_BASE_URL: "https://deepapi.co",
    DEEPAPI_API_KEY: "dk_account",
  };
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS, envVars: deepapi },
  });
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse((await harness.waitForResponse(1)).result);
  const turn = (id: number, envVars: Record<string, string>) => {
    harness.sendRequest(id, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId,
      clientRequestId: `creq_deepapikz${id}`,
      input: [{ type: "text", text: "say hello", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS, envVars },
    });
    return harness.waitForResponse(id);
  };
  const replaced = () =>
    harness.messages.filter((message) => message.method === "session/replaced")
      .length;

  expect((await turn(2, deepapi)).error).toBeUndefined();
  expect(replaced()).toBe(0);
  expect((await turn(3, {})).error).toBeUndefined();
  expect(replaced()).toBe(1);
  const sessions = recordedRequests().filter((request) =>
    ["thread/start", "thread/resume"].includes(request.method),
  );
  expect(sessions.map((request) => request.method)).toEqual([
    "thread/start",
    "thread/resume",
  ]);
  expect(JSON.stringify(sessions[0])).toContain("dk_account");
  expect(JSON.stringify(sessions[1])).not.toContain("dk_account");
}, 30_000);

// Full access starts without the credential deny profile, so Codex runs no
// bwrap at thread start (#3622). Switching to Workspace must rebuild onto it.
it("rebuilds onto the deny profile when Full access switches to Workspace", async () => {
  const envVars = { ROOM_DATA_DIR: workspaceDir };
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS, envVars },
  });
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse((await harness.waitForResponse(1)).result);
  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_denyswtch2",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: { ...autoAskSessionOptions, envVars },
  });
  expect((await harness.waitForResponse(2)).error).toBeUndefined();
  const [started, resumed] = recordedRequests().filter((request) =>
    ["thread/start", "thread/resume"].includes(request.method),
  );
  expect(started?.params).toMatchObject({ sandbox: "danger-full-access" });
  expect(started?.params.config).not.toHaveProperty("default_permissions");
  expect(resumed?.method).toBe("thread/resume");
  if (process.platform === "win32") return;
  expect(resumed?.params).not.toHaveProperty("sandbox");
  expect(resumed?.params.config).toMatchObject({
    default_permissions: "cloudroom",
  });
}, 30_000);

it("keeps an auto-reviewed session when only escalation intent changes", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: autoAskSessionOptions,
  });
  const started = await harness.waitForResponse(1);
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  harness.sendRequest(2, "turn/start", {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: "creq_signature3",
    input: [{ type: "text", text: "say hello", mentions: [] }],
    options: autoDenySessionOptions,
  });
  const turn = await harness.waitForResponse(2);

  expect(turn.error).toBeUndefined();
  expect(
    harness.messages.filter((message) => message.method === "session/replaced"),
  ).toEqual([]);
}, 30_000);

function recordedRequests() {
  const schema = z.object({
    method: z.string(),
    params: z.looseObject({
      serviceTier: z.string().nullable().optional(),
      input: z.array(z.looseObject({ text: z.string() })).optional(),
      collaborationMode: z.object({ mode: z.string() }).optional(),
    }),
  });
  return readFileSync(requestLogPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => schema.parse(JSON.parse(line)));
}

it("clears Fast for the next turn without replacing the session", async () => {
  harness.sendRequest(1, "thread/start", {
    threadId: THREAD_ID,
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS, serviceTier: "fast" },
  });
  const started = await harness.waitForResponse(1);
  expect(started.error).toBeUndefined();
  const { providerThreadId } = z
    .object({ providerThreadId: z.string() })
    .parse(started.result);

  for (const [index, serviceTier] of ["fast", "default", "fast"].entries()) {
    const id = index + 2;
    harness.sendRequest(id, "turn/start", {
      threadId: THREAD_ID,
      providerThreadId,
      clientRequestId: `creq_tiertestx${id}`,
      input: [{ type: "text", text: "say hello", mentions: [] }],
      options: { ...FULL_ACCESS_SESSION_OPTIONS, serviceTier },
    });
    expect((await harness.waitForResponse(id)).error).toBeUndefined();
    expect(recordedRequests().at(-1)).toEqual({
      method: "turn/start",
      params: expect.objectContaining({
        serviceTier: serviceTier === "default" ? null : "fast",
      }),
    });
  }
  expect(
    harness.messages.filter((message) => message.method === "session/replaced"),
  ).toEqual([]);
}, 30_000);

it.each(["start", "resume", "fork"] as const)(
  "sends an explicit default reset when constructing a %s session",
  async (kind) => {
    harness.sendRequest(1, `thread/${kind}`, {
      threadId: THREAD_ID,
      ...(kind === "resume" ? { providerThreadId: "provider-fast" } : {}),
      ...(kind === "fork" ? { sourceProviderThreadId: "provider-fast" } : {}),
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS, serviceTier: "default" },
    });
    expect((await harness.waitForResponse(1)).error).toBeUndefined();
    expect(recordedRequests()).toContainEqual({
      method: `thread/${kind}`,
      params: expect.objectContaining({ serviceTier: null }),
    });
  },
  30_000,
);

// The runtime gives thread/resume 30 s; an unanswered optional rate-limit read
// (slow chatgpt.com) used to hold it for 60 s, so every retry failed (#1816).
it("resumes when Codex never answers the optional rate-limit read", async () => {
  writeFileSync(
    join(workspaceDir, "script.json"),
    JSON.stringify({ requestLogPath, rateLimits: "hang" }),
  );
  harness.sendRequest(1, "thread/resume", {
    threadId: THREAD_ID,
    providerThreadId: "provider-saved",
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  expect((await harness.waitForResponse(1)).error).toBeUndefined();
}, 30_000);

const SOL_NEEDS_AUTO_REVIEW = {
  autoReview: { requiredOnModels: ["gpt-6.1-sol"] },
};

it.each([
  // An unanswered requirements read skips the check well before 30 s.
  ["start", "hang", undefined],
  [
    "start",
    { allowedApprovalPolicies: ["on-request"] },
    `does not allow approval_policy "never"`,
  ],
  ["start", SOL_NEEDS_AUTO_REVIEW, `does not allow model "gpt-6.1-sol"`],
  // Resume keeps the saved thread model, not today's config model.
  ["resume", SOL_NEEDS_AUTO_REVIEW, undefined],
] as const)(
  "checks managed requirements on thread/%s: %o",
  async (kind, configRequirements, expectedError) => {
    writeFileSync(
      join(workspaceDir, "script.json"),
      JSON.stringify({
        requestLogPath,
        configRequirements,
        configModel: "gpt-6.1-sol",
      }),
    );
    harness.sendRequest(1, `thread/${kind}`, {
      threadId: THREAD_ID,
      ...(kind === "resume" ? { providerThreadId: "provider-saved" } : {}),
      cwd: workspaceDir,
      instructionMode: "append",
      options: { ...FULL_ACCESS_SESSION_OPTIONS },
    });
    const response = await harness.waitForResponse(1);
    if (expectedError === undefined) {
      expect(response.error).toBeUndefined();
    } else {
      expect(response.error?.message).toContain(expectedError);
    }
  },
  10_000,
);

const CURRENT_CODEX = "bb/0.172.0 (Debian 12.0.0; x86_64)";

async function constructPlanThread(
  kind: "start" | "resume",
  userAgent = CURRENT_CODEX,
): Promise<string> {
  writeFileSync(
    join(workspaceDir, "script.json"),
    JSON.stringify({ requestLogPath, userAgent }),
  );
  harness.sendRequest(1, `thread/${kind}`, {
    threadId: THREAD_ID,
    ...(kind === "resume" ? { providerThreadId: "provider-saved" } : {}),
    cwd: workspaceDir,
    instructionMode: "append",
    options: { ...FULL_ACCESS_SESSION_OPTIONS },
  });
  const started = await harness.waitForResponse(1);
  return z.object({ providerThreadId: z.string() }).parse(started.result)
    .providerThreadId;
}

function sendPlanThreadTurn(
  id: number,
  providerThreadId: string,
  text: string,
  plan: boolean,
  method: "turn/start" | "turn/steer" = "turn/start",
) {
  harness.sendRequest(id, method, {
    threadId: THREAD_ID,
    providerThreadId,
    clientRequestId: `creq_pxanturn${id}x`,
    ...(method === "turn/steer" ? { expectedTurnId: "turn-fx-1" } : {}),
    input: [
      plan
        ? createBuiltinPlanCommandTextInput(text)
        : { type: "text", text, mentions: [] },
    ],
    options: {
      ...FULL_ACCESS_SESSION_OPTIONS,
      model: "gpt-5.5",
      ...(plan ? { promptMode: "plan" } : {}),
    },
  });
  return harness.waitForResponse(id);
}

function sentTurnStarts() {
  return recordedRequests()
    .filter((request) => request.method === "turn/start")
    .map(({ params }) => [
      params.input?.[0]?.text,
      params.collaborationMode?.mode ?? null,
    ]);
}

// #3077: a turn sent in Plan runs in Codex's Plan mode; the first one after it
// (the server sends Plan until the user exits it) switches back to Default.
it("runs a /plan turn in Codex's Plan mode and the next turn in Default", async () => {
  const providerThreadId = await constructPlanThread("start");
  for (const [id, text, plan] of [
    [2, "Add multiply", true],
    [3, "Approved, implement it", false],
    [4, "Thanks", false],
  ] as const) {
    const turn = await sendPlanThreadTurn(id, providerThreadId, text, plan);
    expect(turn.error).toBeUndefined();
  }
  expect(sentTurnStarts()).toEqual([
    ["Add multiply", "plan"],
    ["Approved, implement it", "default"],
    ["Thanks", null],
  ]);
}, 30_000);

it.each(["a resume", "a failed /plan turn/start"])(
  "switches Codex back to Default when its mode is unknown after %s",
  async (cause) => {
    const resumed = cause === "a resume";
    const providerThreadId = await constructPlanThread(
      resumed ? "resume" : "start",
    );
    if (!resumed) {
      const failed = await sendPlanThreadTurn(
        2,
        providerThreadId,
        "/fail-turn-start",
        true,
      );
      expect(failed.error?.message).toContain("turn/start failed");
    }
    await sendPlanThreadTurn(3, providerThreadId, "Go ahead", false);
    expect(sentTurnStarts().at(-1)).toEqual(["Go ahead", "default"]);
  },
  30_000,
);

it.each([
  [
    "turn/start",
    "bb/0.135.0 (Debian 12.0.0; x86_64)",
    "Update Codex to 0.136.0",
  ],
  ["turn/steer", CURRENT_CODEX, "can't switch a running turn to Plan mode"],
] as const)(
  "refuses a /plan %s Codex can't run in Plan mode",
  async (method, userAgent, message) => {
    const providerThreadId = await constructPlanThread("start", userAgent);
    const turn = await sendPlanThreadTurn(
      2,
      providerThreadId,
      "Add multiply",
      true,
      method,
    );
    expect(turn.error?.message).toContain(message);
    expect(recordedRequests().map((request) => request.method)).not.toContain(
      method,
    );
  },
  30_000,
);

it("lets a message join a turn already in Plan mode (#3077)", async () => {
  const providerThreadId = await constructPlanThread("start");
  await sendPlanThreadTurn(2, providerThreadId, "Add multiply", true);
  const steer = await sendPlanThreadTurn(
    3,
    providerThreadId,
    "Include tests",
    true,
    "turn/steer",
  );
  expect(steer.error).toBeUndefined();
  expect(recordedRequests().map((request) => request.method)).toContain(
    "turn/steer",
  );
}, 30_000);
