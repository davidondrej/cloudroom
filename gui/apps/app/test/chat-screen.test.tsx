// The real chat screen on the real server, daemon and scripted agent, which answers `Response to: <text>`
// (tests/scripted-echo-provider). Nothing in the app is mocked, so its rewrite must pass these unchanged (David,
// 2026-12-28: tests first, then rewrite the chat screen from scratch). From gui/, with @cloudroom/plugin-sdk built:
//   CLOUDROOM_HELPER_BINARY=$(which cloudroom) pnpm --filter @cloudroom/app exec vitest run --config vitest.chat-screen.config.ts
import { Blob, File } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CALLER_TOKEN_HEADER, callerTokenFor, createCallerProofFetch } from "@cloudroom/config/caller-proof";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

const server = JSON.parse(process.env.APP_SERVER!) as Record<"serverUrl" | "hostId" | "repoDir" | "agentLog", string>;
(globalThis as unknown as { jsdom: { reconfigure(options: object): void } }).jsdom.reconfigure({ url: server.serverUrl });
configure({ asyncUtilTimeout: 15_000, getElementError: (message) => new Error(message ?? "") });
Element.prototype.scrollTo ??= () => {};

// The desktop app adds this proof to its window's requests and sockets.
const proven = createCallerProofFetch(globalThis.fetch);
let broken: RegExp | null = null;
type FetchForward = (url: string, init?: RequestInit) => Promise<Response>;
let intercept: ((url: string, init: RequestInit | undefined, forward: FetchForward) => Promise<Response | undefined>) | null = null;
const forwardFetch: FetchForward = (url, init) => {
  const headers = new Headers(init?.headers);
  headers.set("origin", server.serverUrl);
  return proven(new URL(url, server.serverUrl), { ...init, headers });
};
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (broken?.test(url)) return Response.json({ message: "Broken on purpose" }, { status: 500 });
  if (intercept) {
    const custom = await intercept(url, init, forwardFetch);
    if (custom) return custom;
  }
  return forwardFetch(url, init);
};
// Node's fetch only sends Node's own files and forms, not jsdom's.
Object.assign(globalThis, { Blob, File, FormData: (await new Response(new URLSearchParams()).formData()).constructor });
const { WebSocket: NodeSocket } = createRequire(import.meta.resolve("@cloudroom/sdk/node-websocket"))("ws");
const socketOptions = { origin: server.serverUrl, headers: { [CALLER_TOKEN_HEADER]: await callerTokenFor(server.serverUrl) } };
globalThis.WebSocket = class extends NodeSocket {
  constructor(url: string) {
    super(url, [], socketOptions);
  }
} as unknown as typeof WebSocket;

const { sdk } = await import("@/lib/net/sdk");
const { App } = await import("@/App");
const { AppBrowserRouter } = await import("@/components/ui/app-route-anchor");
const { appQueryClient } = await import("@/lib/net/app-query");
const { ThreadChat } = (await import("@/lib/plugins/sdk-app")).pluginSdkAppImplementation;
const { TooltipProvider } = await import("@cloudroom/shared-ui/tooltip");

const project = await sdk.projects.create({
  name: "Project",
  source: { type: "local_path", hostId: server.hostId, path: server.repoDir },
});
const isIdle = (threadId: string) =>
  waitFor(async () => expect((await sdk.threads.get({ threadId })).status).toBe("idle"));

/** A thread whose agent already answered this text. */
async function startThread(text = "hello"): Promise<string> {
  const workspace = { type: "unmanaged", path: server.repoDir } as const;
  const { id } = await sdk.threads.spawn({
    projectId: project.id,
    providerId: "fake",
    model: "fake-model",
    origin: "app",
    originKind: null,
    startedOnBehalfOf: null,
    input: [{ type: "text", text, mentions: [] }],
    environment: { type: "host", hostId: server.hostId, workspace },
  });
  await isIdle(id);
  return id;
}

/** What really reached the agent, in order. */
const agentGot = (threadId: string): string[] =>
  readFileSync(server.agentLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter(({ method, params }) => /^turn\/(start|steer)$/.test(method) && params.threadId === threadId)
    .map(({ params }) => params.input.map((part: { text?: string; path?: string }) => part.text ?? part.path).join("\n"));

/** Opens a new window at an address, with a side chat beside it if asked. */
function openWindow(address: string, sideChat?: string) {
  history.replaceState(null, "", address);
  render(
    <QueryClientProvider client={appQueryClient}>
      <AppBrowserRouter>
        <App />
        <TooltipProvider>
          <div data-testid="side">{sideChat && <ThreadChat threadId={sideChat} variant="compact" />}</div>
        </TooltipProvider>
      </AppBrowserRouter>
    </QueryClientProvider>,
  );
}
function closeWindow() {
  cleanup();
  appQueryClient.clear();
}
afterEach(() => {
  closeWindow();
  broken = null;
  intercept = null;
  localStorage.clear();
  sessionStorage.clear();
});

type Chat = ReturnType<typeof within>;
async function openChat(threadId: string, place = "main chat"): Promise<Chat> {
  const isSide = place === "side chat";
  openWindow(isSide ? "/" : `/projects/${project.id}/threads/${threadId}`, isSide ? threadId : undefined);
  const chat = within(isSide ? screen.getByTestId("side") : document.body);
  await chat.findAllByText(/^Response to: /);
  await chat.findByLabelText(/^Submit/);
  return chat;
}

const BOX = /^(Ask Cloudroom|Reply…)$/;
/** Enters text as a paste, since jsdom has no real typing. */
const type = (text: string, box: Element) =>
  fireEvent.paste(box, { clipboardData: { files: [], items: [], types: ["text/plain"], getData: (kind: string) => (kind === "text/plain" ? text : "") } });
async function say(chat: Chat, text: string, keys = {}) {
  const box = await chat.findByLabelText(BOX);
  type(text, box);
  fireEvent.keyDown(box, { key: "Enter", ...keys });
}
/** Clicks what has this label or text, once it is there and on. */
const click = (chat: Chat, name: string | RegExp) =>
  waitFor(() => {
    const target = chat.queryByLabelText(name) ?? chat.getByText(name);
    expect(target.closest(":disabled")).toBeNull();
    fireEvent.click(target);
  });

// Today these are two copies of one chat. The rewrite makes them one.
describe.each(["main chat", "side chat"])("%s", (place) => {
  it("sends, steers and queues, each message once and in order", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    await say(chat, "delay:6000 work");
    await waitFor(() => expect(agentGot(id)).toHaveLength(2));
    await say(chat, "go left", { ctrlKey: true });
    await waitFor(() => expect(agentGot(id)).toHaveLength(3));
    await say(chat, "queued A");
    await chat.findByLabelText("Edit queued message 1");
    await say(chat, "queued B");
    await chat.findByText("Response to: queued B");
    expect(agentGot(id)).toEqual(["hello", "delay:6000 work", "go left", "queued A", "queued B"]);
    expect(chat.getByLabelText(BOX).textContent).toBe("");
  });

  it("stops, and the queue then waits for the person", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    await say(chat, "hold_turn");
    await waitFor(() => expect(agentGot(id)).toHaveLength(2));
    await say(chat, "queued A");
    await chat.findByLabelText("Edit queued message 1");
    await say(chat, "queued B");
    await click(chat, "Delete queued message 2");
    await click(chat, "Stop run");
    await isIdle(id);
    expect(agentGot(id)).toEqual(["hello", "hold_turn"]);
    await click(chat, "Send queued message 1 now");
    await chat.findByText("Response to: queued A");
    expect(agentGot(id)).toEqual(["hello", "hold_turn", "queued A"]);
  });

  it("keeps the text when a send fails, then sends it once", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    broken = /\/send$/;
    await say(chat, "do not lose me");
    await click(chat, "Restore failed message");
    broken = null;
    await waitFor(() => expect(chat.getByLabelText(BOX).textContent).toBe("do not lose me"));
    await say(chat, "");
    await chat.findByText("Response to: do not lose me");
    expect(agentGot(id)).toEqual(["hello", "do not lose me"]);
  });

  it("keeps the draft when the window closes", async () => {
    const id = await startThread();
    type("half a thought", (await openChat(id, place)).getByLabelText(BOX));
    closeWindow();
    expect((await openChat(id, place)).getByLabelText(BOX).textContent).toBe("half a thought");
  });

  it("shows the agent's question and sends the answer", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    await say(chat, "ask_user");
    await click(chat, "Staging");
    await click(chat, /^(Submit|Send|Answer)$/);
    await chat.findByText(/^Question answered: staging/);
  });

  it("stops a message that is still being sent", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    let sendStarted!: () => void;
    let releaseSend!: () => void;
    let secondStopDone!: () => void;
    let released = false;
    const sendInFlight = new Promise<void>((resolve) => { sendStarted = resolve; });
    const sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    const secondStop = new Promise<void>((resolve) => { secondStopDone = resolve; });
    intercept = async (url, init, forward) => {
      if (/\/send$/.test(url) && init?.method === "POST") {
        sendStarted();
        await sendGate;
        return forward(url, init);
      }
      if (/\/stop$/.test(url) && init?.method === "POST") {
        const res = await forward(url, init);
        if (!released) {
          released = true;
          releaseSend();
        } else {
          secondStopDone();
        }
        return res;
      }
      return undefined;
    };
    await say(chat, "hold_turn");
    await sendInFlight;
    await click(chat, "Stop run");
    await secondStop;
    await isIdle(id);
    expect(chat.queryByText("Response to: hold_turn")).toBeNull();
  });

  it("keeps a message queued when Stop follows right after it", async () => {
    const id = await startThread();
    const chat = await openChat(id, place);
    await say(chat, "hold_turn");
    await waitFor(() => expect(agentGot(id)).toHaveLength(2));
    let queueStarted!: () => void;
    let releaseQueue!: () => void;
    let stopFiredWhileQueuing = false;
    let queueReleased = false;
    const queueInFlight = new Promise<void>((resolve) => { queueStarted = resolve; });
    const queueGate = new Promise<void>((resolve) => { releaseQueue = resolve; });
    intercept = async (url, init) => {
      if (/\/queued-messages$/.test(url) && init?.method === "POST") {
        queueStarted();
        await queueGate;
        return undefined;
      }
      if (/\/stop$/.test(url) && init?.method === "POST" && !queueReleased) {
        stopFiredWhileQueuing = true;
      }
      return undefined;
    };
    await say(chat, "queued A");
    await queueInFlight;
    await click(chat, "Stop run");
    await waitFor(() => expect(chat.queryByLabelText("Stop run")).toBeNull());
    expect(stopFiredWhileQueuing).toBe(false);
    queueReleased = true;
    releaseQueue();
    await isIdle(id);
    expect(agentGot(id)).toEqual(["hello", "hold_turn"]);
    await click(chat, "Send queued message 1 now");
    await chat.findByText("Response to: queued A");
    expect(agentGot(id)).toEqual(["hello", "hold_turn", "queued A"]);
  });
});

it("gives a Cloud message sent again from a side chat its first request ID, so it can't run twice", async () => {
  const id = await startThread();
  const sentRequestIds: string[] = [];
  let failSend = true;
  let markCloudLoaded!: () => void;
  const cloudLoaded = new Promise<void>((resolve) => { markCloudLoaded = resolve; });
  const markCloud = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(markCloud);
    if (!value || typeof value !== "object") return value;
    const record = value as Record<string, unknown>;
    if (record.id === id) return { ...record, executionTarget: "cloud" };
    if (record.thread && typeof record.thread === "object") {
      return { ...record, thread: markCloud(record.thread) };
    }
    if (Array.isArray(record.threads)) {
      return { ...record, threads: record.threads.map(markCloud) };
    }
    return value;
  };
  intercept = async (url, init, forward) => {
    if (url.includes(`/cloudroom/threads/${encodeURIComponent(id)}`)) {
      markCloudLoaded();
      return Response.json({
        sessionId: "sess_1",
        paused: false,
        model: "fake-model",
        reasoning: "medium",
        error: null,
        awake: true,
        pendingDelivery: 0,
      });
    }
    if (
      ((!init?.method || init.method === "GET") && /\/threads(\/|\?|$)/.test(url)) ||
      (init?.method === "POST" && /\/threads\/[^/]+\/read(?:\?|$)/.test(url))
    ) {
      const res = await forward(url, init);
      if (!res.ok) return res;
      return Response.json(markCloud(await res.json()), { status: res.status });
    }
    if (/\/send$/.test(url) && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body ?? "{}")) as { requestId?: string };
      if (parsed.requestId) sentRequestIds.push(parsed.requestId);
      if (failSend) return Response.json({ message: "Broken on purpose" }, { status: 500 });
    }
    return undefined;
  };
  const chat = await openChat(id, "side chat");
  await cloudLoaded;
  await say(chat, "run once");
  await click(chat, "Restore failed message");
  failSend = false;
  await waitFor(() => expect(chat.getByLabelText(BOX).textContent).toBe("run once"));
  await say(chat, "");
  await chat.findByText("Response to: run once");
  expect(sentRequestIds).toHaveLength(2);
  expect(sentRequestIds[0]).toBeTruthy();
  expect(sentRequestIds[1]).toBe(sentRequestIds[0]);
  expect(agentGot(id)).toEqual(["hello", "run once"]);
});

it("edits a sent message and restarts from there", async () => {
  const id = await startThread();
  const chat = await openChat(id);
  await say(chat, "second");
  await chat.findByText("Response to: second");
  await isIdle(id);
  fireEvent.click(chat.getAllByLabelText("Edit message")[0]!);
  const editor = await chat.findByLabelText("Edit message", { selector: "[role='textbox']" });
  type(" again", editor);
  await click(chat, /^Submit edit/);
  await chat.findByText("Response to: hello again");
  expect(chat.queryByText("Response to: second")).toBeNull();
  expect(agentGot(id)).toEqual(["hello", "second", "hello again"]);
});

it("asks for approval", async () => {
  const id = await startThread();
  const chat = await openChat(id);
  await say(chat, "approve:command");
  await click(chat, "Show details");
  await click(chat, "Deny");
  await chat.findByText("Denied");
});

it("sends an attached file, and switches the agent in the same thread", async () => {
  const id = await startThread();
  const chat = await openChat(id);
  const composer = (await chat.findByLabelText(BOX)).closest("form")!;
  fireEvent.change(composer.querySelector("input[type='file']")!, { target: { files: [new File(["some notes"], "notes.txt")] } });
  await chat.findByLabelText("Remove notes.txt");
  await say(chat, "read this");
  await chat.findByText("Response to: read this");
  expect(agentGot(id)[1]).toMatch(/^read this\n.*notes.*\.txt$/);
  await click(within(composer), /^Provider and model/);
  const picker = within(await chat.findByRole("dialog"));
  await click(picker, "fake-alpha");
  await click(picker, "Fake Model");
  await waitFor(async () => expect((await sdk.threads.get({ threadId: id })).providerId).toBe("fake-alpha"));
  await say(chat, "who are you");
  await waitFor(() => expect(agentGot(id)[2]).toMatch(/hello[^]*who are you$/));
});

it("starts one thread from the new thread page", async () => {
  openWindow(`/projects/${project.id}`);
  await click(screen, "New thread in Project");
  const box = await screen.findByLabelText(/^Build anything/);
  type("start here", box);
  await click(screen, /^Submit/);
  await screen.findByText("Response to: start here");
  const started = (await sdk.threads.list({ projectId: project.id })).filter(({ titleFallback }) => titleFallback === "start here");
  expect(started.map(({ id }) => `/projects/${project.id}/threads/${id}`)).toEqual([location.pathname]);
});

it("shows a linked file and the changes in the side panel", async () => {
  writeFileSync(`${server.repoDir}/plan.md`, "Build it.\n");
  const chat = await openChat(await startThread("see [the plan](plan.md)"));
  fireEvent.click(chat.getAllByText("the plan").at(-1)!);
  await chat.findByText("Build it.");
  await click(chat, "Close plan.md");
  await click(chat, /^Show diff panel/);
  await chat.findByText(/^1 file/);
});
