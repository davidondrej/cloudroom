import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { FULL_PERMISSION_OPTIONS, startFakePiBridge } from "./test-support.js";

// Local models in the exact Pi we ship. The model server refuses what Ollama, llama.cpp and strict chat templates refuse.
const desktop = new URL("../../../../apps/desktop/", import.meta.url);
const local = vi.hoisted(() => ({ providers: "", cap: null as number | null }));
vi.mock("./local-providers.js", () => ({ buildPiLocalProvidersEnv: async () => local.providers }));
vi.mock("@cloudroom/plugin-sdk/provider-bridge", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@cloudroom/plugin-sdk/provider-bridge")>();
  return {
    ...actual,
    experimental_managedLlamaWindowCap: (baseUrl: string) =>
      local.cap !== null
        ? { contextWindow: local.cap, maxTokens: Math.floor(local.cap / 2) }
        : actual.experimental_managedLlamaWindowCap(baseUrl),
  };
});
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
beforeAll(async () => (await import(new URL("scripts/prepare-runtimes.mjs", desktop).href)).preparePi());
let close = async () => {};
afterEach(async () => {
  local.cap = null;
  await close();
});

type Reply = { text?: string; think?: string; tool?: string; error?: string; cutOff?: boolean; hang?: boolean };
type Request = { messages: { role: string }[]; tools?: unknown };
const WINDOW = 16_384;
const words = (tokens: number) => "word ".repeat(tokens * 0.8);
const PASTE = `START ${words(8000)}END`;
const OK = { text: "ok" };
const ONLY_THINKS = { think: "hmm", cutOff: true };
const BROKEN_CALL = { error: "error parsing tool call: raw='{', err=unexpected end of JSON input" };

/** The model gives `replies` in order and repeats the last one. */
async function chat(replies: Reply[], { engine = "ollama", strict = false, tools = true, window = WINDOW } = {}) {
  const requests: Request[] = [];
  const summaries: Request[] = [];
  let limit = window;
  const server = createServer(async (req, res) => {
    const body: Request = JSON.parse(Buffer.concat(await req.toArray()).toString());
    const tokens = Math.ceil(JSON.stringify([body.messages, body.tools]).length / 4);
    const summary = JSON.stringify(body.messages[0]).includes("context summarization assistant");
    (summary ? summaries : requests).push(body);
    const refuse = (message: string) => res.writeHead(400).end(JSON.stringify({ error: { code: 400, message } }));
    if (tokens > limit) return refuse(`request (${tokens} tokens) exceeds the available context size (${limit} tokens)`);
    if (!tools && body.tools) return refuse("m does not support tools");
    if (strict && body.messages.some(({ role }, i) => role === "user" && body.messages[i - 1]?.role === role))
      return refuse("Conversation roles must alternate user/assistant/user/assistant");
    const { text = "", think, tool, error, cutOff, hang }: Reply = summary ? OK : replies[Math.min(requests.length, replies.length) - 1]!;
    if (hang) return;
    const tool_calls = tool && [{ index: 0, id: "call", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: tool }) } }];
    const delta = { role: "assistant", content: text, reasoning_content: think, tool_calls };
    const usage = { prompt_tokens: tokens, completion_tokens: cutOff ? Math.min(limit / 2, limit - tokens) : Math.ceil(text.length / 4) };
    const choices = [{ index: 0, delta, finish_reason: cutOff ? "length" : tool ? "tool_calls" : "stop" }];
    res.end(`data: ${JSON.stringify(error ? { error: { message: error } } : { choices, usage })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const model = { id: "m", name: "m", reasoning: true, tools, input: ["text"], cost, contextWindow: window, maxTokens: window / 2 };
  local.providers = JSON.stringify([{ id: engine, baseUrl, apiKey: "x", models: [model] }]);

  const bridge = await startFakePiBridge({ prefix: "real-pi-", initialize: false });
  close = async () => {
    await bridge.teardown();
    server.closeAllConnections();
    server.close();
  };
  vi.stubEnv("ROOM_PI_BRIDGE_ARGS", JSON.stringify([fileURLToPath(new URL(".bundled-runtimes/pi/dist/bundle/cli.js", desktop))]));
  vi.stubEnv("HOME", bridge.workspaceDir);
  vi.stubEnv("PI_OFFLINE", "1");
  let id = 0;
  const ask = async (method: string, text = "") => {
    const response = await bridge.request((id += 1), method, {
      protocolVersion: 2, client: { name: "test", version: "0" }, grammarVersions: [3, 3],
      threadId: "t", providerThreadId: "t", cwd: bridge.workspaceDir, instructionMode: "append",
      options: { ...FULL_PERMISSION_OPTIONS, model: `${engine}/m` }, intent: "interrupt", activeTurnId: null,
      clientRequestId: "creq_abcdefghij", expectedTurnId: "turn", input: [{ type: "text", text, mentions: [] }],
    });
    expect(response.error).toBeUndefined();
  };
  await ask("initialize");
  await ask("thread/start");
  return {
    ask,
    requests,
    summaries,
    shrink(next: number) {
      limit = next;
      local.cap = next;
    },
    asked: (count: number) => bridge.waitFor(() => requests.length === count, `request ${count}`),
    /** Sends a message and returns the errors that ended the turn. */
    async say(text: string) {
      const since = bridge.deltasOf("t").length;
      await ask("turn/start", text);
      await bridge.waitForTurnBoundary("t", since);
      return bridge.deltasOf("t").slice(since).flatMap((delta) => (delta.settlesTurn ? [delta.detail] : []));
    },
  };
}

it.each([false, true])("a long chat keeps working (strict model: %s)", async (strict) => {
  const { say, summaries } = await chat([{ text: words(400) }], { strict });
  for (let i = 0; i < 25; i++) expect(await say(words(400))).toEqual([]);
  expect(summaries).not.toHaveLength(0);
});

it.each([
  ["after a long reply", [{ text: words(8000) }, OK]],
  ["whose reply a full chat cut off", [{ text: words(3000) }, { text: words(3000), cutOff: true }, OK]],
])("a big paste %s is read whole", async (_, replies) => {
  const { say, requests } = await chat(replies);
  await say("write a lot");
  expect(await say(PASTE)).toEqual([]);
  expect(JSON.stringify(requests.at(-1))).toContain(PASTE);
});

it("a big paste sent while a tool runs is read whole", async () => {
  const { ask, asked, say, requests } = await chat([{ text: words(8000) }, { tool: "sleep 1" }, OK]);
  await say("write a lot");
  const turn = say("run it");
  await asked(2);
  await ask("turn/steer", PASTE);
  expect(await turn).toEqual([]);
  expect(JSON.stringify(requests.at(-1))).toContain(PASTE);
});

it.each([
  ["ollama", { reasoning_effort: "none" }],
  ["lmstudio", { reasoning_effort: "none" }],
  ["llamacpp", { chat_template_kwargs: { enable_thinking: false } }],
])("%s answers without thinking after a reply that only thought", async (engine, off) => {
  const { say, requests } = await chat([ONLY_THINKS, OK], { engine });
  expect(await say("hi")).toEqual([]);
  expect(requests[1]).toMatchObject(off);
});

it("Stop during the try without thinking turns thinking back on", async () => {
  const { ask, asked, say, requests } = await chat([ONLY_THINKS, { hang: true }, OK]);
  await ask("turn/start", "hi");
  await asked(2);
  await ask("thread/stop");
  await ask("thread/resume");
  expect(await say("hi")).toEqual([]);
  expect(requests[2]).not.toHaveProperty("reasoning_effort");
});

it("every message gets one retry after a broken tool call, also on a strict model", async () => {
  const { say, requests } = await chat([BROKEN_CALL, BROKEN_CALL, BROKEN_CALL, OK], { strict: true });
  expect(await say("list")).toEqual([expect.stringContaining("returned invalid tool call arguments")]);
  expect(await say("again")).toEqual([]);
  expect(requests).toHaveLength(4);
});

it("a chat-only model gets no tools", async () => {
  const { say } = await chat([OK], { tools: false });
  expect(await say("hi")).toEqual([]);
});

it.each([
  ["a follow-up turn", "continue after step-down"],
  ["/compact", "/compact"],
])("an existing llama.cpp chat recovers on %s after the server steps down from 16K to 8K (#4372)", async (_label, next) => {
  const { say, shrink, summaries } = await chat([{ text: words(1050) }], { engine: "llamacpp" });
  for (let i = 0; i < 5; i++) expect(await say(words(1050))).toEqual([]);
  expect(summaries).toHaveLength(0);
  shrink(8_192);
  expect(await say(next)).toEqual([]);
  expect(summaries.length).toBeGreaterThan(0);
  if (next === "/compact") expect(await say("continue after compact")).toEqual([]);
});

it("an unchanged 32K Ollama chat keeps the original user request during compaction (#4372)", async () => {
  const { say, summaries } = await chat([{ text: words(3000) }], { engine: "ollama", window: 32_768 });
  expect(await say(`ORIGINAL_TASK_CONSTRAINT ${words(3000)}`)).toEqual([]);
  for (let i = 0; i < 4; i++) expect(await say(words(3000))).toEqual([]);
  expect(summaries.length).toBeGreaterThan(0);
  expect(JSON.stringify(summaries[0])).toContain("ORIGINAL_TASK_CONSTRAINT");
});
