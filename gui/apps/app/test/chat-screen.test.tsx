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
globalThis.fetch = async (input, init) => {
  if (broken?.test(String(input))) return Response.json({ message: "Broken on purpose" }, { status: 500 });
  const headers = new Headers(init?.headers);
  headers.set("origin", server.serverUrl);
  return proven(new URL(String(input), server.serverUrl), { ...init, headers });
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

  // Wrong today, seen on 2026-12-28. The rewrite fixes them.
  it.todo("stops a message that is still being sent");
  it.todo("keeps a message queued when Stop follows right after it");
});
it.todo("gives a Cloud message sent again from a side chat its first request ID, so it can't run twice");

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
  fireEvent.change(document.querySelector("input[type='file']")!, { target: { files: [new File(["some notes"], "notes.txt")] } });
  await chat.findByLabelText("Remove notes.txt");
  await say(chat, "read this");
  await chat.findByText("Response to: read this");
  expect(agentGot(id)[1]).toMatch(/^read this\n.*notes.*\.txt$/);
  await click(chat, /^Provider and model/);
  await click(chat, "fake-alpha");
  await waitFor(() => expect(chat.getAllByText("Fake Model")).toHaveLength(2)); // On the picker's button and in its list.
  fireEvent.click(chat.getAllByText("Fake Model")[1]!);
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
