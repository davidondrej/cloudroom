import { once } from "node:events";
import { createServer } from "node:http";
import { getThread, listEvents, setAppSettings, getAppSettings } from "@cloudroom/db";
import {
  encodeClientTurnRequestIdNumber,
  NEVER_STOP_DEFAULT_MODEL,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_IMPORT_OPERATION,
  threadScope,
  turnScope,
  type PromptInput,
  type ProviderErrorInfo,
} from "@cloudroom/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudroom } from "../../../src/services/cloudroom/commands.js";
import { firstMessageFailure } from "../../../src/services/threads/first-message.js";
import { applyLoggedThreadLifecycleEvent } from "../../../src/services/threads/lifecycle-outcome.js";
import { toThreadResponseFromThread } from "../../../src/services/threads/thread-runtime-display.js";
import { buildTurnFailedEvent, loadFailedTurn } from "../../../src/services/threads/turn-failed.js";
import { registerHostRpcResponder } from "../../helpers/host-rpc.js";
import { catalogAnswer, healthAnswer, modelList } from "../../helpers/provider-model-catalogs.js";
import { seedEnvironment, seedEvent, seedHostSession, seedProjectWithSource, seedThread } from "../../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../../helpers/test-app.js";

const CLOUDROOM_AGENT = {
  pluginId: "provider-cloudroom-agent",
  declaration: {
    id: "cloudroom-agent",
    displayName: "Cloudroom",
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "none" as const,
      supportsManualCompaction: false,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full" as const],
      reasoningLevels: ["medium" as const],
    },
    reasoningLevels: [{ id: "medium" as const, label: "Medium" }],
    composerActions: [],
    deriveProviderOptions: () => ({}),
  },
};
const LOGIN = "Not logged in · Please run /login";
const UNAUTHORIZED: ProviderErrorInfo = { category: "unauthorized", providerCode: null, httpStatusCode: 401 };
const ASKED: PromptInput[] = [
  { type: "text", text: "What is in this picture?", mentions: [] },
  { type: "localImage", path: "/tmp/cat.png" },
];

/** A first message to Claude Code that failed the way a signed-out Claude fails: its error also comes as a reply. */
function seedFailure(
  harness: TestAppHarness,
  options: {
    model?: string;
    permissionMode?: string;
    appSurface?: string;
    error?: string;
    info?: ProviderErrorInfo;
    item?: Record<string, unknown>;
    at?: number;
    status?: "active" | "error";
    turnStatus?: "failed" | "completed";
    /** An import or a switch after the turn: another app or agent ran it. */
    then?: string;
    ids?: ReturnType<typeof seedPlace>;
  } = {},
) {
  const ids = options.ids ?? seedPlace(harness);
  const thread = seedThread(harness.deps, {
    projectId: ids.project.id,
    environmentId: ids.environment.id,
    providerId: "claude-code",
    status: options.status ?? "error",
  });
  const { error = LOGIN, info = UNAUTHORIZED } = options;
  const base = { threadId: thread.id, environmentId: ids.environment.id, createdAt: options.at ?? Date.now() };
  const turn = { ...base, providerThreadId: "claude-1", scope: turnScope("turn_1") };
  seedEvent(harness.deps, {
    ...base, sequence: 1, type: "client/turn/requested", scope: threadScope(),
    data: {
      direction: "outbound", requestId: encodeClientTurnRequestIdNumber({ value: 1 }), input: ASKED,
      target: { kind: "thread-start" }, source: "spawn", initiator: "user", senderThreadId: null,
      appSurface: options.appSurface ?? "desktop", request: { method: "thread/start", params: {} },
      execution: {
        model: options.model ?? "claude-opus-5-6", serviceTier: "default", reasoningLevel: "medium",
        permissionMode: options.permissionMode ?? "full", source: "client/turn/requested",
      },
    } as never,
  });
  seedEvent(harness.deps, { ...turn, sequence: 2, type: "turn/started", data: { providerThreadId: "claude-1" } });
  seedEvent(harness.deps, {
    ...turn, sequence: 3, type: "item/completed",
    data: { item: options.item ?? { type: "agentMessage", id: "item_1", text: error } } as never,
  });
  seedEvent(harness.deps, { ...turn, sequence: 4, type: "provider/error", data: { message: "Claude Code failed", detail: error, errorInfo: info } as never });
  seedEvent(harness.deps, { ...turn, sequence: 5, type: "turn/completed", data: { status: options.turnStatus ?? "failed" } as never });
  if (options.then)
    seedEvent(harness.deps, {
      ...base, sequence: 6, type: "system/operation", scope: threadScope(),
      data: { operation: options.then, operationId: "op_1", status: "completed", message: "Another ran it" },
    });
  return { ...ids, thread };
}

function seedPlace(harness: TestAppHarness) {
  const { host, session } = seedHostSession(harness.deps, { id: "host-first-message" });
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  return { host, session, project, environment: seedEnvironment(harness.deps, { hostId: host.id, projectId: project.id }) };
}

function decide(harness: TestAppHarness, options: Parameters<typeof seedFailure>[1] = {}) {
  const { thread } = seedFailure(harness, options);
  return firstMessageFailure(harness.db, thread, loadFailedTurn(harness.db, thread.id)!, buildTurnFailedEvent(harness.db, thread.id)!);
}

describe("firstMessageFailure", () => {
  it("names why the agent never answered", async () => {
    await withTestHarness(async (harness) => {
      const ids = seedPlace(harness);
      const unknown: ProviderErrorInfo = { category: "unknown", providerCode: null, httpStatusCode: null };
      const kind = (error: string, info = unknown) => decide(harness, { ids, error, info })?.kind;
      expect(decide(harness, { ids })).toEqual({ kind: "signed_out", detail: LOGIN });
      expect(kind("No API key found for anthropic.")).toBe("signed_out");
      expect(kind("Cloudroom could not find the Claude Code CLI on this machine.")).toBe("missing");
      expect(kind("You've hit your session limit · resets 3pm")).toBe("limit");
      expect(kind("There's an issue with the selected model (claude-fable-5-2).")).toBe("failed");
    });
  });

  it("leaves everything else to its own card", async () => {
    await withTestHarness(async (harness) => {
      const ids = seedPlace(harness);
      expect(decide(harness, { ids, model: "ollama/qwen3.8:9b" })).toBeNull();
      expect(decide(harness, { ids, model: "llamacpp:Solo" })).toBeNull();
      expect(decide(harness, { ids, model: "custom:acme/their-model" })).toBeNull();
      expect(decide(harness, { ids, appSurface: "api" })).toBeNull();
      expect(decide(harness, { ids, at: Date.now() - 2 * 60 * 60_000 })).toBeNull();
      expect(decide(harness, { ids, info: { category: "policy", providerCode: null, httpStatusCode: null } })).toBeNull();
      expect(decide(harness, { ids, item: { type: "agentMessage", id: "item_1", text: "I'll start with the tests." } })).toBeNull();
      expect(decide(harness, { ids, item: { type: "commandExecution", id: "item_1", command: "ls", cwd: "/tmp", status: "completed", approvalStatus: null } })).toBeNull();
      // Still the first message: another app or agent answered these.
      for (const then of [THREAD_IMPORT_OPERATION, THREAD_HARNESS_SWITCH_OPERATION]) seedFailure(harness, { ids, turnStatus: "completed", then });
      expect(decide(harness, { ids })?.kind).toBe("signed_out");
      // Claude Code worked here once, so its cards come back.
      seedFailure(harness, { ids, turnStatus: "completed" });
      expect(decide(harness, { ids })).toBeNull();
    });
  });
});

describe("a failed first message", () => {
  afterEach(() => vi.restoreAllMocks());

  async function fail(options: Parameters<typeof seedFailure>[1], website: boolean, check: (harness: TestAppHarness, id: string, started: { providerId: string; input: unknown; permissionMode: string }[]) => Promise<void>) {
    await withTestHarness({ extraProviders: [CLOUDROOM_AGENT] }, async (harness) => {
      const { host, session, thread } = seedFailure(harness, { status: "active", ...options });
      // Any built bridge will do: the fake computer below never runs it.
      harness.deps.pluginHostArtifacts.set(CLOUDROOM_AGENT.pluginId, harness.deps.pluginHostArtifacts.get("provider-pi")!);
      const started: { providerId: string; input: unknown; permissionMode: string }[] = [];
      registerHostRpcResponder(harness, {
        hostId: host.id, sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models") return catalogAnswer(modelList(NEVER_STOP_DEFAULT_MODEL));
          if (command.type === "host.list_files") return { ok: true, result: { files: [], truncated: false } };
          if (command.type === "thread.stop") return { ok: true, result: { providerCheckpointId: null } };
          if (command.type === "thread.start") {
            started.push({ providerId: command.providerId, input: command.input, permissionMode: command.options.permissionMode });
            return { ok: true, result: { providerThreadId: "pi-1" } };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });
      vi.spyOn(cloudroom(harness.deps).sandboxes, "firstMessageFallback").mockResolvedValue(website);
      applyLoggedThreadLifecycleEvent(harness.deps, { event: { type: "run.failed" }, threadId: thread.id });
      await check(harness, thread.id, started);
    });
  }
  const shown = (harness: TestAppHarness, id: string) =>
    toThreadResponseFromThread(harness.deps, { thread: getThread(harness.db, id)! }).runtime.displayStatus;

  it("goes to DeepSeek as it was sent, picture included, with no error status in between", async () => {
    await fail({}, true, async (harness, id, started) => {
      expect(shown(harness, id)).toBe("starting");
      await vi.waitFor(() => expect(started).toHaveLength(1));
      expect(started[0]).toMatchObject({ providerId: "cloudroom-agent", input: ASKED });
      await vi.waitFor(() => expect(getThread(harness.db, id)).toMatchObject({ providerId: "cloudroom-agent", status: "active" }));
      const op = listEvents(harness.db, { threadId: id }).find((event) => event.type === "system/operation");
      expect(JSON.parse(op!.data).metadata).toMatchObject({
        seed: [],
        neverStop: { fromProvider: "claude-code", toModel: NEVER_STOP_DEFAULT_MODEL, firstFailure: { kind: "signed_out", detail: LOGIN } },
      });
      // It stays: no Never Stop pill, no return to Claude Code.
      expect(toThreadResponseFromThread(harness.deps, { thread: getThread(harness.db, id)! }).neverStopBridge).toBeNull();
    });
  });

  it("stays with its agent when the website says no, or the thread asks before it acts", async () => {
    for (const [options, website] of [[{}, false], [{ permissionMode: "accept-edits" }, true]] as const)
      await fail(options, website, async (harness, id, started) => {
        await vi.waitFor(() => expect(shown(harness, id)).toBe("error"));
        expect(getThread(harness.db, id)).toMatchObject({ providerId: "claude-code", status: "error" });
        expect(started).toEqual([]);
      });
  });

  it("continues, instead of starting over, when the user switches after the agent ran commands", async () => {
    const ran = { type: "commandExecution", id: "item_1", command: "ls", cwd: "/tmp", status: "completed", approvalStatus: null };
    await fail({ item: ran }, true, async (harness, id, started) => {
      expect(getThread(harness.db, id)).toMatchObject({ providerId: "claude-code", status: "error" });
      const switched = await harness.app.request(`/api/v1/threads/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "cloudroom-agent", model: NEVER_STOP_DEFAULT_MODEL, resend: true }),
      });
      expect(switched.status).toBe(200);
      expect(JSON.stringify(started[0]?.input)).toContain("Continue the conversation");
    });
  });

  it("gives DeepSeek full access only when the click says so", async () => {
    await fail({ permissionMode: "accept-edits" }, true, async (harness, id, started) => {
      const click = (extra: object) => harness.app.request(`/api/v1/threads/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId: "cloudroom-agent", model: NEVER_STOP_DEFAULT_MODEL, resend: true, ...extra }),
      });
      expect((await click({})).status).toBe(400);
      expect(started).toEqual([]);
      expect((await click({ permissionMode: "full" })).status).toBe(200);
      expect(started).toMatchObject([{ providerId: "cloudroom-agent", input: ASKED, permissionMode: "full" }]);
    });
  });

  it("stays with its agent when the user turned it off", async () => {
    await withTestHarness({ extraProviders: [CLOUDROOM_AGENT] }, async (harness) => {
      setAppSettings(harness.db, { ...getAppSettings(harness.db), firstMessageFallback: false });
      const { thread } = seedFailure(harness, { status: "active" });
      const website = vi.spyOn(cloudroom(harness.deps).sandboxes, "firstMessageFallback");
      applyLoggedThreadLifecycleEvent(harness.deps, { event: { type: "run.failed" }, threadId: thread.id });
      expect(shown(harness, thread.id)).toBe("error");
      expect(website).not.toHaveBeenCalled();
    });
  });

  // Cloud refuses the login at the start, or the agent starts, its first turn fails, and the thread goes idle.
  it.each(["start", "turn"] as const)("goes to DeepSeek in Cloud when the agent's %s fails", async (fails) => {
    await withTestHarness({ extraProviders: [CLOUDROOM_AGENT] }, async (harness) => {
      const { project } = seedPlace(harness);
      const service = cloudroom(harness.deps);
      vi.spyOn(service.sandboxes, "firstMessageFallback").mockResolvedValue(true);
      const starts: string[] = [];
      const prompts: string[] = [];
      const records = new Map<string, object[]>();
      const core = createServer(async (req, res) => {
        const json = (body: unknown, status = 200) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
        const session_id = req.url!.split(/[/?]/)[3] ?? "";
        const record = (id: string, kind: string, data: object) => records.set(id, [...(records.get(id) ?? []), { sequence: (records.get(id)?.length ?? 0) + 1, timestamp_ms: Date.now(), session_id: id, kind, data }]);
        // DeepSeek runs on Core's Pi.
        const harnesses = [["claude-code", "claude-opus-5-6"], ["pi", NEVER_STOP_DEFAULT_MODEL]].map(([id, model]) => ({ id, model, provider_selection: true, models: [{ model, reasoning_levels: ["medium"] }] }));
        if (req.url === "/v1/health") return json({});
        if (req.url === "/v1/ready") return json({ ready: true });
        if (req.url?.startsWith("/v1/capabilities")) return json({ version: 1, repository: "/code/test", stop: true, resume: true, launch_settings: true, direct_workspaces: true, harnesses });
        if (req.url?.includes("/stream?")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          let sent = Number(new URL(req.url, "http://core").searchParams.get("after"));
          const push = () => { for (const value of (records.get(session_id) ?? []).slice(sent)) res.write(`id: ${++sent}\nevent: record\ndata: ${JSON.stringify(value)}\n\n`); };
          push(); const timer = setInterval(push, 20); res.on("close", () => clearInterval(timer)); return;
        }
        const workspace = { id: "ws", path: "/code/test" };
        if (req.method === "GET") return json({ session: { session_id, harness: "claude-code", state: "idle", native_id: "n", current_request: null, last_sequence: records.get(session_id)?.length ?? 0, queue: [], receipts: { start: { request_id: "start", command: "start", state: "completed", input: {}, workspace } } }, saving: {} });
        let text = "";
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text);
        if (req.url !== "/v1/sessions") {
          const receipt = { request_id: body.request_id, command: "prompt", state: "accepted", input: { text: body.text } };
          if (!req.url!.endsWith("/prompts")) return json({ session_id, receipt: { ...receipt, command: req.url!.split("/").at(-1), input: {} }, saving: {} }, 202);
          record(session_id, "receipt", receipt);
          record(session_id, "state", { state: "starting_turn", request_id: body.request_id });
          if (starts.at(-1) === "claude-code") {
            record(session_id, "receipt", { ...receipt, state: "failed", error: LOGIN });
            record(session_id, "state", { state: "idle" });
          } else prompts.push(body.text);
          return json({ session_id, receipt, saving: {} }, 202);
        }
        starts.push(body.harness);
        if (body.harness === "claude-code" && fails === "start") return json({ code: "claude_auth_required", error: "Sign in" }, 409);
        const id = `cr_${body.request_id}`;
        record(id, "native_identity", { id: "n" });
        record(id, "state", { state: "idle" });
        return json({ session_id: id, receipt: { request_id: body.request_id, command: "start", state: "accepted", input: {} }, saving: {} }, 202);
      });
      core.listen(0, "127.0.0.1");
      await once(core, "listening");
      try {
        await service.configure({ url: `http://127.0.0.1:${(core.address() as { port: number }).port}`, token: "x".repeat(40), projectId: project.id });
        const created = await harness.app.request("/api/v1/threads", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ executionTarget: "cloud", projectId: project.id, providerId: "claude-code", origin: "app", model: "claude-opus-5-6", reasoningLevel: "medium", environment: { type: "project-default" }, input: [{ type: "text", text: "Introduce yourself", mentions: [] }] }),
        });
        const { id } = (await created.json()) as { id: string };
        await vi.waitFor(() => expect(prompts).toHaveLength(1), 8_000);
        expect(starts).toEqual(["claude-code", "pi"]);
        expect(prompts[0]).toContain("Introduce yourself");
        expect(getThread(harness.db, id)?.providerId).toBe("cloudroom-agent");
        // The chat shows the message, who took over, and the new start, but no failed start.
        const { rows } = (await (await harness.app.request(`/api/v1/threads/${id}/timeline`)).json()) as { rows: { kind: string; title?: string; firstFailure?: object }[] };
        expect(rows[0]).toMatchObject({ kind: "conversation", text: "Introduce yourself" });
        expect(rows.find((row) => row.firstFailure)).toMatchObject({ firstFailure: { provider: "claude-code", kind: "signed_out" } });
        expect(rows.map((row) => row.title)).not.toContain("Provisioning thread failed");
      } finally {
        service.stop();
        core.closeAllConnections();
        await new Promise<void>((resolve) => core.close(() => resolve()));
      }
    });
  }, 15_000);
});
