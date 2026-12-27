import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  BridgeJsonRpcObject,
  BridgeJsonRpcOutputMessage,
} from "@cloudroom/plugin-sdk/provider-bridge/testing";
import {
  FULL_PERMISSION_OPTIONS,
  type FakePiBridgeHarness,
  startFakePiBridge,
} from "./test-support.js";

const TURN_OPTIONS_TEST_TIMEOUT_MS = 60_000;

// No local servers run in tests; the #4372 cases register local models and count discovery.
const local = vi.hoisted(() => ({
  env: undefined as string | undefined,
  discovery: 0,
}));
vi.mock("./local-providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./local-providers.js")>()),
  buildPiLocalProvidersEnv: async () => {
    local.discovery += 1;
    return local.env;
  },
}));
vi.mock("./catalog.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./catalog.js")>();
  const counted =
    <A extends unknown[], R>(call: (...args: A) => R) =>
    (...args: A) => {
      local.discovery += 1;
      return call(...args);
    };
  return {
    ...actual,
    getPiCatalog: counted(actual.getPiCatalog),
    peekPiCatalog: counted(actual.peekPiCatalog),
  };
});

const MINI = {
  ...FULL_PERMISSION_OPTIONS,
  model: "fake-provider/fake-mini",
  reasoningLevel: "medium",
};
const FULL_MODEL = { ...MINI, model: "fake-provider/fake-model" };

const sessionReplacedParamsSchema = z.object({
  threadId: z.string(),
  providerThreadId: z.string().nullable(),
  reason: z.string(),
  contextLost: z.boolean(),
});

let harness: FakePiBridgeHarness;

beforeEach(async () => {
  harness = await startFakePiBridge({
    prefix: "bb-pi-turn-options-",
    initialize: true,
  });
}, 30_000);

afterEach(async () => {
  local.env = undefined;
  local.discovery = 0;
  await harness.teardown();
}, 30_000);

function sessionReplacements(
  threadId: string,
): z.infer<typeof sessionReplacedParamsSchema>[] {
  return harness.messages
    .filter((message) => message.method === "session/replaced")
    .map((message) => sessionReplacedParamsSchema.parse(message.params))
    .filter((params) => params.threadId === threadId);
}

function contextWindowSizes(threadId: string): number[] {
  return harness
    .deltasOf(threadId)
    .filter((delta) => delta.kind === "contextWindow")
    .map((delta) => delta.size)
    .filter((size): size is number => typeof size === "number");
}

function providerThreadIdFor(threadId: string): string {
  const identity = [...harness.messages]
    .reverse()
    .find(
      (message) =>
        message.method === "thread/identity" &&
        (message.params as { threadId?: unknown }).threadId === threadId,
    );
  const providerThreadId = (identity?.params as { providerThreadId?: unknown })
    .providerThreadId;
  expect(typeof providerThreadId).toBe("string");
  if (typeof providerThreadId !== "string") throw new Error("missing provider thread identity");
  return providerThreadId;
}

function turnStart(
  id: number,
  threadId: string,
  text: string,
  options: BridgeJsonRpcObject,
): Promise<BridgeJsonRpcOutputMessage> {
  return harness.request(id, "turn/start", {
    threadId,
    providerThreadId: providerThreadIdFor(threadId),
    clientRequestId: `creq_abcdefghi${"23456789"[id % 8] ?? "2"}`,
    input: [{ type: "text", text, mentions: [] }],
    options,
  });
}

/** Our llama.cpp server and LM Studio, each serving 32K models, then a saved 4K step-down cap. */
function registerLocalModels(): () => void {
  const dir = join(harness.workspaceDir, "local-models");
  mkdirSync(dir);
  vi.stubEnv("ROOM_LOCAL_MODELS_DIR", dir);
  const model = (id: string) => ({
    id,
    name: id,
    contextWindow: 32768,
    maxTokens: 8192,
  });
  local.env = JSON.stringify([
    {
      id: "llamacpp",
      baseUrl: "http://127.0.0.1:9931/v1",
      apiKey: "llamacpp",
      models: [model("qwen.gguf"), model("gemma.gguf")],
    },
    {
      id: "lmstudio",
      baseUrl: "http://127.0.0.1:1234/v1",
      apiKey: "lm-studio",
      models: [model("lms.gguf")],
    },
  ]);
  return () => writeFileSync(join(dir, "llama-server.ctx-size"), "4096\n");
}

it(
  "gives an open llama.cpp thread the smaller window our server stepped down to, without discovery (#4372)",
  async () => {
    const stepDown = registerLocalModels();
    const threads = {
      thr_bare: { ...FULL_PERMISSION_OPTIONS, model: "qwen.gguf" },
      thr_warm: { ...FULL_PERMISSION_OPTIONS, model: "llamacpp/gemma.gguf" },
      thr_lms: { ...FULL_PERMISSION_OPTIONS, model: "lmstudio/lms.gguf" },
    };
    for (const [threadId, options] of Object.entries(threads)) {
      await harness.startThread(threadId, { options });
    }
    stepDown();
    const discovery = local.discovery;
    let id = 0;
    for (const [threadId, options] of [
      ...Object.entries(threads),
      ["thr_bare", threads.thr_bare] as const,
    ]) {
      const seen = harness.deltasOf(threadId).length;
      expect(
        (await turnStart((id += 1), threadId, "go", options)).error,
      ).toBeUndefined();
      await harness.waitForTurnBoundary(threadId, seen);
    }
    // One rebuild each with the saved window; LM Studio is left alone.
    expect(sessionReplacements("thr_bare")).toHaveLength(1);
    expect(sessionReplacements("thr_warm")).toHaveLength(1);
    expect(sessionReplacements("thr_lms")).toHaveLength(0);
    expect(contextWindowSizes("thr_bare").at(-1)).toBe(4096);
    expect(contextWindowSizes("thr_warm").at(-1)).toBe(4096);
    expect(contextWindowSizes("thr_lms").at(-1)).toBe(32768);
    expect(local.discovery).toBe(discovery);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "Stop during that rebuild leaves no Pi behind and runs no discovery (#4372)",
  async () => {
    const processLog = join(harness.workspaceDir, "process.log");
    vi.stubEnv("FAKE_PI_PROCESS_LOG", processLog);
    const stepDown = registerLocalModels();
    const threadId = "thr_stop_rebuild";
    const options = { ...FULL_PERMISSION_OPTIONS, model: "llamacpp/qwen.gguf" };
    await harness.startThread(threadId, { options });
    stepDown();
    const discovery = local.discovery;
    // The replacement never reports ready, so Stop lands while it starts.
    vi.stubEnv("FAKE_PI_NO_SESSION_START", "1");
    const turn = turnStart(1, threadId, "go", options);
    await harness.waitFor(
      () => harness.readProcessLog().spawned.length === 2,
      "replacement spawn",
    );
    const stop = await harness.request(2, "thread/stop", {
      threadId,
      providerThreadId: providerThreadIdFor(threadId),
      intent: "interrupt",
      activeTurnId: null,
    });
    expect(stop.result).toMatchObject({ ok: true });
    expect((await turn).error).toMatchObject({ code: -32000 });
    await harness.waitFor(() => {
      const log = harness.readProcessLog();
      return log.spawned.every((pid) => log.exited.includes(pid));
    }, "every Pi exits");
    expect(sessionReplacements(threadId)).toEqual([]);
    expect(local.discovery).toBe(discovery);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "rebuilds the session with environment from a later turn",
  async () => {
    const threadId = "thr_turn_options_env";
    const envLog = join(harness.workspaceDir, "env.log");
    const options = (marker: string) => ({
      ...MINI,
      envVars: { FAKE_PI_ENV_LOG: envLog, FAKE_PI_ENV_MARKER: marker },
    });
    await harness.startThread(threadId, { options: options("first") });

    expect(
      (await turnStart(1, threadId, "first", options("first"))).error,
    ).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);
    expect(
      (await turnStart(2, threadId, "second", options("second"))).error,
    ).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);

    expect(readFileSync(envLog, "utf8").trim().split("\n")).toEqual([
      "first",
      "second",
    ]);
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "rebuilds the session on the model a later turn carries",
  async () => {
    const threadId = "thr_turn_options_model";
    const start = await harness.startThread(threadId, { options: MINI });
    const originalProviderThreadId = providerThreadIdFor(threadId);
    expect(start.result).toMatchObject({ providerThreadId: originalProviderThreadId });

    expect((await turnStart(1, threadId, "first", MINI)).error).toBeUndefined();
    let seen = await harness.waitForTurnBoundary(threadId, 0);
    expect(contextWindowSizes(threadId)).toEqual([32_000]);
    expect(sessionReplacements(threadId)).toEqual([]);

    expect(
      (await turnStart(2, threadId, "second", FULL_MODEL)).error,
    ).toBeUndefined();
    seen = await harness.waitForTurnBoundary(threadId, seen);

    expect(contextWindowSizes(threadId).at(-1)).toBe(200_000);
    expect(sessionReplacements(threadId)).toEqual([
      {
        threadId,
        providerThreadId: originalProviderThreadId,
        reason: expect.stringContaining("Execution settings changed"),
        contextLost: false,
      },
    ]);
    expect(
      harness
        .deltasOf(threadId)
        .filter((delta) => delta.kind === "session.reset"),
    ).toHaveLength(2);

    expect(
      (await turnStart(3, threadId, "third", FULL_MODEL)).error,
    ).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "rebuilds the session on the reasoning level a later turn carries",
  async () => {
    const threadId = "thr_turn_options_level";
    await harness.startThread(threadId, { options: MINI });

    expect((await turnStart(1, threadId, "first", MINI)).error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);
    expect(sessionReplacements(threadId)).toEqual([]);

    expect(
      (
        await turnStart(2, threadId, "second", {
          ...MINI,
          reasoningLevel: "high",
        })
      ).error,
    ).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);

    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "compacts with the model the compaction turn selected",
  async () => {
    const threadId = "thr_turn_options_compact";
    await harness.startThread(threadId, { options: MINI });

    expect((await turnStart(1, threadId, "first", MINI)).error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    const compaction = await harness.request(2, "turn/start", {
      threadId,
      providerThreadId: providerThreadIdFor(threadId),
      clientRequestId: "creq_abcdefghij",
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
      options: FULL_MODEL,
    });
    expect(compaction.result).toMatchObject({ threadId });

    await harness.waitForDelta(
      threadId,
      (delta) => delta.kind === "contextWindow" && delta.size === 200_000,
      seen,
    );
    expect(sessionReplacements(threadId)).toHaveLength(1);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "fails a turn whose model cannot be resolved and keeps the live session",
  async () => {
    const threadId = "thr_turn_options_bad_model";
    await harness.startThread(threadId, { options: MINI });

    expect((await turnStart(1, threadId, "first", MINI)).error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    expect(
      (
        await turnStart(2, threadId, "second", {
          ...MINI,
          model: "no-such-model",
        })
      ).error,
    ).toMatchObject({
      code: -32000,
      message: 'Failed to resolve Pi model "no-such-model"',
    });
    expect(sessionReplacements(threadId)).toEqual([]);

    expect((await turnStart(3, threadId, "third", MINI)).error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(contextWindowSizes(threadId).at(-1)).toBe(32_000);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "keeps serving the thread when the replacement child never starts",
  async () => {
    const threadId = "thr_turn_options_dead_replacement";
    await harness.startThread(threadId, { options: MINI });

    expect((await turnStart(1, threadId, "first", MINI)).error).toBeUndefined();
    const seen = await harness.waitForTurnBoundary(threadId, 0);

    vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", "1");
    const failed = await turnStart(2, threadId, "second", FULL_MODEL);
    vi.stubEnv("FAKE_PI_EXIT_BEFORE_FIRST_RESPONSE", undefined);

    expect(failed.error).toMatchObject({ code: -32000 });
    expect(sessionReplacements(threadId)).toEqual([]);

    const recovered = await turnStart(3, threadId, "third", MINI);
    expect(recovered.error).toBeUndefined();
    await harness.waitForTurnBoundary(threadId, seen);
    expect(contextWindowSizes(threadId).at(-1)).toBe(32_000);
    expect(sessionReplacements(threadId)).toEqual([]);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);

it(
  "steers the running turn without rebuilding on its options",
  async () => {
    const threadId = "thr_turn_options_steer";
    await harness.startThread(threadId, { options: MINI });

    expect((await turnStart(1, threadId, "/hold", MINI)).error).toBeUndefined();
    await harness.waitForDelta(threadId, (delta) => delta.kind === "turn.open");

    const steer = await harness.request(2, "turn/steer", {
      threadId,
      providerThreadId: providerThreadIdFor(threadId),
      clientRequestId: "creq_abcdefghik",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "steered", mentions: [] }],
      options: FULL_MODEL,
    });
    expect(steer.result).toMatchObject({ threadId });
    expect(sessionReplacements(threadId)).toEqual([]);
  },
  TURN_OPTIONS_TEST_TIMEOUT_MS,
);
