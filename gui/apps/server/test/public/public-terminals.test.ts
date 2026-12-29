import {
  createThread,
  findTerminals,
  getAppSettings,
  heartbeatSession,
  insertTerminal,
  setAppSettings,
  updateHost,
} from "@cloudroom/db";
import {
  type HostDaemonOnlineRpcCommand,
  type HostDaemonServerWsMessage,
  hostDaemonServerWsMessageSchema,
} from "@cloudroom/host-daemon-contract";
import {
  type TerminalClientMessage,
  type TerminalServerMessage,
  type TerminalSession,
  terminalServerMessageSchema,
  terminalSessionSchema,
} from "@cloudroom/server-contract";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { replaceMachineEnvironment } from "../../src/services/machines/environment-settings.js";
import * as gitCredentials from "../../src/services/machines/git-credentials.js";
import { maintainMachine } from "../../src/services/machines/lifecycle.js";
import {
  onDaemonSocketClose,
  onDaemonSocketMessage,
  onDaemonSocketOpen,
} from "../../src/ws/daemon-protocol.js";
import { terminalSocket } from "../../src/ws/terminal-socket.js";
import {
  seedEnvironment,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedSession,
  seedThread,
} from "../helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

type Command = Extract<
  HostDaemonOnlineRpcCommand,
  { type: `terminal.${string}` }
>;
type OneWay = Exclude<HostDaemonServerWsMessage, { type: "host-rpc.request" }>;

const FOLDER = "/tmp/terminal-workspace";
const base64 = (text: string) => Buffer.from(text).toString("base64");
const chunk = (seq: number) => ({ seq, dataBase64: base64(`line ${seq}\n`) });

let harness: TestAppHarness;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await harness.cleanup();
});

/** A server with one computer that answers like the real one, and a project with a thread on it. */
async function setup() {
  harness = await createTestAppHarness();
  const { db, deps } = harness;
  let { host, session } = seedHostSession(deps, { id: "terminal-host" });
  const { project } = seedProjectWithSource(deps, { hostId: host.id });
  const environment = seedEnvironment(deps, {
    hostId: host.id,
    path: FOLDER,
    projectId: project.id,
    status: "ready",
  });
  const thread = seedThread(deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: "idle",
  });

  const computer = {
    /** What it runs, and what ended there: how many lines each printed, and the exit code. */
    terminals: new Map<string, { exitCode?: number; lines: number }>(),
    commands: [] as Command[],
    messages: [] as OneWay[],
    /** Replaces an answer. `undefined` keeps the usual one. */
    answer: (_command: Command): unknown => undefined,
    socket: {
      close() {},
      send(data: string) {
        const message = hostDaemonServerWsMessageSchema.parse(JSON.parse(data));
        if (message.type !== "host-rpc.request") {
          if (message.type.startsWith("terminal."))
            computer.messages.push(message);
          return;
        }
        const command = message.command as Command;
        if (!command.type.startsWith("terminal.")) return;
        computer.commands.push(command);
        const reply = {
          type: "host-rpc.response",
          requestId: message.requestId,
          commandType: command.type,
        };
        void Promise.resolve(computer.answer(command) ?? usual(command)).then(
          (result) => report({ ...reply, ok: true, result }),
          ({ code, message: errorMessage }) =>
            report({ ...reply, ok: false, errorCode: code, errorMessage }),
        );
      },
    },
  };
  const { socket, terminals } = computer;
  function usual(command: Command): unknown {
    if (command.type === "terminal.open") {
      terminals.set(command.terminalId, { lines: 0 });
      return { title: "zsh", initialCwd: FOLDER };
    }
    if (command.type === "terminal.list")
      return {
        terminals: [...terminals].map(([terminalId, { exitCode }]) => ({
          terminalId,
          exitCode,
        })),
      };
    const found = terminals.get(command.terminalId);
    if (!found) return refusal("terminal_not_found");
    const chunks = Array.from({ length: found.lines }, (_, seq) => chunk(seq));
    return { chunks: chunks.slice(command.sinceSeq), nextSeq: found.lines };
  }
  /** A message from the computer. */
  function report(message: object, from = { host, session }) {
    onDaemonSocketMessage(deps, {
      hostId: from.host.id,
      sessionId: from.session.id,
      socket,
      raw: JSON.stringify(message),
    });
  }

  harness.hub.registerDaemon(session.id, host.id, socket);
  return {
    ...computer,
    computer,
    db,
    deps,
    environment,
    host,
    report,
    session,
    thread,
    /** The computer prints one more line. */
    print(terminalId: string) {
      const seq = terminals.get(terminalId)!.lines++;
      report({ type: "terminal.output", terminalId, chunk: chunk(seq) });
    },
    disconnect: () => onDaemonSocketClose(deps, session.id),
    async reconnect() {
      session = seedSession(deps, host.id);
      onDaemonSocketOpen(deps, {
        hostId: host.id,
        sessionId: session.id,
        socket,
      });
      await vi.waitFor(() =>
        expect(find({ status: ["disconnected"] })).toEqual([]),
      );
    },
    find,
    /** A terminal that already runs in the thread. */
    running(row: Partial<TerminalSession> = {}, lines = 0): string {
      const { id } = insertTerminal(db, {
        cols: 80,
        environmentId: environment.id,
        hostId: host.id,
        initialCwd: FOLDER,
        rows: 24,
        status: "running",
        threadId: thread.id,
        title: "Terminal",
        ...row,
      });
      terminals.set(id, { lines });
      return id;
    },
  };
  function find(filter: Parameters<typeof findTerminals>[1]) {
    return findTerminals(db, filter);
  }
}

const refusal = (code: string) =>
  Promise.reject(Object.assign(new Error("spawn failed"), { code }));

async function api(method: string, path: string, body?: object) {
  const response = await harness.app.request(`/api/v1${path}`, {
    method,
    ...(body && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  return { status: response.status, body: await response.json() };
}
const open = (target: object, rest: object = {}) =>
  api("POST", "/terminals", { cols: 100, rows: 30, target, ...rest });

/** A window that shows a terminal. */
function openWindow(terminalId: string, sinceSeq = 0) {
  const messages: TerminalServerMessage[] = [];
  const socket = {
    close: vi.fn(),
    raw: { bufferedAmount: 0 },
    send: (data: string) =>
      void messages.push(terminalServerMessageSchema.parse(JSON.parse(data))),
  };
  const { onClose, onMessage, onOpen } = terminalSocket(
    harness.deps,
    terminalId,
    sinceSeq,
  );
  onOpen({}, socket);
  return {
    close: onClose,
    messages,
    say: (message: TerminalClientMessage) =>
      onMessage({ data: JSON.stringify(message) }, socket),
    socket,
    /** What it shows: output as its number, anything else as its type, with the status it says. */
    shows: () =>
      messages.map((message) => {
        if (message.type === "output") return message.chunk.seq;
        return "session" in message
          ? `${message.type}: ${message.session.status}`
          : message.type;
      }),
  };
}

describe("opening", () => {
  it("opens in a thread, an environment, a folder or the home folder", async () => {
    const { commands, environment, host, session, thread } = await setup();
    const threadId = thread.id;
    const environmentId = environment.id;
    const hostId = host.id;
    const workspace = {
      kind: "workspace",
      environmentId,
      workspaceContext: { workspacePath: FOLDER },
    };
    const start = { mode: "command", command: "pnpm dev" };

    const inThread = await open({ kind: "thread", threadId }, { start });
    expect(inThread.status).toBe(201);
    expect(terminalSessionSchema.strict().parse(inThread.body)).toMatchObject({
      cols: 100,
      environmentId,
      hostId,
      rows: 30,
      status: "running",
      threadId,
      title: "zsh",
    });
    expect(commands.at(-1)).toEqual({
      type: "terminal.open",
      terminalId: inThread.body.id,
      cols: 100,
      rows: 30,
      contributedEnv: expect.any(Array),
      projectId: thread.projectId,
      start,
      target: workspace,
      threadId,
      threadStoragePath: `${session.dataDir}/thread-storage/${threadId}`,
    });

    for (const [target, sent, row] of [
      [{ kind: "environment", environmentId }, workspace, { environmentId }],
      [
        { kind: "host_path", hostId, cwd: "/srv" },
        { kind: "host_path", cwd: "/srv" },
        { environmentId: null },
      ],
      [
        { kind: "host_path", hostId, cwd: null },
        { kind: "host_path", cwd: null },
        { environmentId: null },
      ],
    ] as const) {
      const opened = await open(target, { title: "Mine" });
      expect(opened).toMatchObject({
        status: 201,
        body: { ...row, initialCwd: FOLDER, threadId: null, title: "Mine" },
      });
      expect(commands.at(-1)).toMatchObject({
        start: { mode: "shell" },
        target: sent,
      });
      expect(commands.at(-1)).not.toHaveProperty("threadId");
    }
  });

  it("opens a Cloud thread's terminal in its sandbox, through this computer", async () => {
    const { commands, db, deps, host, thread } = await setup();
    const sandbox = {
      url: "https://sandbox.example.test",
      token: "core-token",
      session: "ses",
    };
    const connect = vi
      .spyOn(cloudroom(deps), "terminalConnection")
      .mockResolvedValue(sandbox);
    const { id: threadId } = createThread(db, deps.hub, {
      executionTarget: "cloud",
      projectId: thread.projectId,
      providerId: "codex",
      status: "idle",
    });
    const opened = await open({ kind: "thread", threadId });
    expect(opened.body).toMatchObject({
      hostId: host.id,
      status: "running",
      threadId,
    });
    expect(connect).toHaveBeenCalledWith(threadId);
    expect(commands.at(-1)).toMatchObject({
      contributedEnv: [],
      target: { kind: "cloud", ...sandbox },
    });
    expect(commands.at(-1)).not.toHaveProperty("threadStoragePath");
  });

  it("gives a joined machine its variables and Git login, this computer none, and stores neither", async () => {
    const { commands, db, deps, find, host, thread } = await setup();
    const login = {
      name: "GH_TOKEN",
      value: "terminal-secret",
      source: { core: "machine-git" as const },
      reason: "Server gh login",
    };
    vi.spyOn(gitCredentials, "resolveGitCredentials").mockResolvedValue([
      login,
    ]);
    setAppSettings(db, {
      ...getAppSettings(db),
      stripAiCoAuthorsEnabled: false,
    });
    await replaceMachineEnvironment(db, deps.config.dataDir, {
      variables: [{ name: "CUSTOM", value: "terminal-value", note: null }],
    });
    const target = { kind: "thread", threadId: thread.id };
    await open(target);
    expect(commands.at(-1)).toMatchObject({ contributedEnv: [] });
    updateHost(db, deps.hub, host.id, { machineProviderId: "manual" });
    await open(target);
    expect(commands.at(-1)).toMatchObject({
      contributedEnv: [login, { name: "CUSTOM", value: "terminal-value" }],
    });
    expect(JSON.stringify(find({}))).not.toMatch(/terminal-(secret|value)/);
  });

  it("refuses a thread that never got an environment", async () => {
    const { deps, thread } = await setup();
    const { id: threadId } = seedThread(deps, {
      environmentId: null,
      projectId: thread.projectId,
      status: "idle",
    });
    expect(await open({ kind: "thread", threadId })).toMatchObject({
      status: 409,
      body: {
        code: "thread_environment_unavailable",
        details: { reason: "never_attached" },
      },
    });
  });

  it("names the computer that is offline, refuses or never answers, and leaves nothing behind", async () => {
    const { computer, deps, find, host, messages, session, thread } =
      await setup();
    const target = { kind: "thread", threadId: thread.id };
    const hostId = host.id;
    const live = () => api("GET", `/terminals?threadId=${thread.id}`);

    computer.answer = () => refusal("terminal_open_failed");
    expect(await open(target)).toMatchObject({
      status: 502,
      body: { code: "terminal_open_failed", message: "spawn failed" },
    });

    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    computer.answer = () => new Promise(() => {});
    const unanswered = open(target);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await unanswered).toMatchObject({
      status: 504,
      body: {
        code: "terminal_open_timeout",
        message: expect.stringContaining("Test Host did not open the terminal"),
      },
    });
    const failed = find({ hostId });
    expect(failed).toHaveLength(2);
    expect(messages).toEqual(
      failed.map(({ id }) => ({
        type: "terminal.close",
        terminalId: id,
        reason: "open-timeout",
      })),
    );

    onDaemonSocketClose(deps, session.id);
    expect(await open(target)).toMatchObject({
      status: 502,
      body: {
        code: "host_unavailable",
        message: expect.stringContaining("Test Host is not connected"),
      },
    });
    expect((await live()).body.sessions).toEqual([]);
  });

  it.each([
    ["stays silent", 502, "host_unavailable"],
    ["speaks again", 201, undefined],
    [
      "speaks again, but the thread is archived",
      409,
      "terminal_open_cancelled",
    ],
  ])("a silent computer that %s", async (what, status, code) => {
    const { commands, db, messages, session, thread } = await setup();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    heartbeatSession(db, session.id, Date.now() - 1);
    const opening = open({ kind: "thread", threadId: thread.id });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(commands).toEqual([]);
    if (what.includes("archived"))
      await api("POST", `/threads/${thread.id}/archive-all`);
    if (what.includes("speaks"))
      heartbeatSession(db, session.id, Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const opened = await opening;
    expect(opened.status).toBe(status);
    expect(opened.body.code).toBe(code);
    // Whatever opened there is closed again.
    expect(messages.at(-1)?.type).toBe(code && "terminal.close");
  });

  it.each(["thread deleted", "environment destroyed", "connection dropped"])(
    "does not bring back a terminal that ended while it opened: %s",
    async (what) => {
      const {
        computer,
        disconnect,
        environment,
        find,
        host,
        messages,
        thread,
      } = await setup();
      const asked = createDeferredPromise<void>();
      const answer = createDeferredPromise<object>();
      computer.answer = ({ type }) => {
        if (type !== "terminal.open") return undefined;
        asked.resolve();
        return answer.promise;
      };
      const inEnvironment = what === "environment destroyed";
      if (inEnvironment) await api("POST", `/threads/${thread.id}/archive-all`);
      const opening = open(
        inEnvironment
          ? { kind: "environment", environmentId: environment.id }
          : { kind: "host_path", hostId: host.id, cwd: null },
      );
      await asked.promise;
      const [{ id }] = find({ status: ["starting"] }) as [TerminalSession];
      if (inEnvironment) await api("DELETE", `/environments/${environment.id}`);
      else if (what === "connection dropped") disconnect();
      else
        await api("POST", `/terminals/${id}/close`, {
          mode: "force",
          reason: "user",
        });
      answer.resolve({ title: "zsh", initialCwd: FOLDER });
      expect((await opening).status).toBe(
        what === "connection dropped" ? 502 : 409,
      );
      expect(find({ id })[0]?.status).toBe("exited");
      if (what !== "connection dropped")
        expect(messages.at(-1)).toMatchObject({
          type: "terminal.close",
          terminalId: id,
        });
    },
  );

  it("returns a command that ended before its open was answered", async () => {
    const { computer, host, report } = await setup();
    computer.answer = (command) => {
      if (command.type === "terminal.open")
        queueMicrotask(() =>
          report({
            type: "terminal.exited",
            terminalId: command.terminalId,
            exitCode: 3,
            closeReason: "process-exit",
          }),
        );
      return undefined;
    };
    expect(
      await open({ kind: "host_path", hostId: host.id, cwd: null }),
    ).toMatchObject({ status: 201, body: { exitCode: 3, status: "exited" } });
  });
});

describe("using", () => {
  it("lists the live terminals of one place, and finds and renames one", async () => {
    const { environment, host, running, thread } = await setup();
    const threadId = null;
    const inThread = running();
    running({ status: "exited" });
    const starting = running({ status: "starting" });
    const inEnvironment = running({ threadId, status: "disconnected" });
    const inFolder = running({
      threadId,
      environmentId: null,
      initialCwd: "/a",
    });
    const elsewhere = running({
      threadId,
      environmentId: null,
      initialCwd: "/b",
    });
    const list = async (query: string) => {
      const { body } = await api("GET", `/terminals?${query}`);
      return body.sessions.map(({ id }: TerminalSession) => id).sort();
    };
    expect(await list(`threadId=${thread.id}`)).toEqual(
      [inThread, starting].sort(),
    );
    expect(await list(`environmentId=${environment.id}`)).toEqual([
      inEnvironment,
    ]);
    expect(await list(`hostId=${host.id}`)).toEqual(
      [inFolder, elsewhere].sort(),
    );
    expect(await list(`hostId=${host.id}&cwd=/b`)).toEqual([elsewhere]);
    for (const query of ["", `threadId=${thread.id}&hostId=${host.id}`])
      expect((await api("GET", `/terminals?${query}`)).status).toBe(400);
    expect(await api("GET", "/terminals?hostId=unknown")).toMatchObject({
      status: 404,
      body: { code: "host_not_found" },
    });

    const window = openWindow(inThread);
    const renamed = await api("PATCH", `/terminals/${inThread}`, {
      title: "Build",
    });
    expect(renamed.body.title).toBe("Build");
    expect((await api("GET", `/terminals/${inThread}`)).body).toEqual(
      renamed.body,
    );
    expect(window.messages).toContainEqual({
      type: "session-updated",
      session: renamed.body,
    });
    for (const [method, body] of [["GET"], ["PATCH", { title: "x" }]] as const)
      expect(await api(method, "/terminals/unknown", body)).toMatchObject({
        status: 404,
        body: { code: "terminal_not_found" },
      });
  });

  it("types, and remembers when the user first did", async () => {
    const { disconnect, messages, running } = await setup();
    const id = running();
    const type = (text: string) =>
      api("POST", `/terminals/${id}/input`, { dataBase64: base64(text) });
    const first = await type("pwd\n");
    expect(first.body.lastUserInputAt).toEqual(expect.any(Number));
    expect((await type("ls\n")).body).toEqual(first.body);
    expect(messages).toEqual(
      ["pwd\n", "ls\n"].map((text) => ({
        type: "terminal.input",
        terminalId: id,
        dataBase64: base64(text),
      })),
    );
    disconnect();
    expect(await type("lost")).toMatchObject({
      status: 502,
      body: { code: "host_disconnected" },
    });
    await api("POST", `/terminals/${id}/close`, {
      mode: "force",
      reason: "user",
    });
    expect(await type("late")).toMatchObject({
      status: 409,
      body: { code: "terminal_not_running" },
    });
  });

  it("reads output, and says when it is cut or complete", async () => {
    const { commands, report, running, terminals } = await setup();
    const id = running({}, 3);
    const read = (query = "") => api("GET", `/terminals/${id}/output${query}`);
    expect((await read()).body).toEqual({
      chunks: [chunk(0), chunk(1), chunk(2)],
      nextSeq: 3,
      truncated: false,
    });
    expect((await read("?sinceSeq=1&tailBytes=99")).body).toMatchObject({
      chunks: [chunk(1), chunk(2)],
      truncated: false,
    });
    expect(commands.at(-1)).toMatchObject({ sinceSeq: 1, tailBytes: 99 });
    expect((await read("?limitChunks=1")).body).toMatchObject({
      chunks: [chunk(2)],
      truncated: true,
    });
    const closeReason = "process-exit";
    report({
      type: "terminal.exited",
      terminalId: id,
      exitCode: 7,
      closeReason,
    });
    expect((await read("?sinceSeq=3")).body).toEqual({
      chunks: [],
      exitCode: 7,
      nextSeq: 3,
      truncated: false,
    });
    terminals.delete(id);
    expect(await read()).toMatchObject({
      status: 409,
      body: { code: "terminal_output_unavailable" },
    });
  });

  it("restarts once when asked twice, and keeps the old one until the new one opened", async () => {
    const { commands, computer, find, messages, running } = await setup();
    const id = running({ title: "Mine" });
    const restart = () => api("POST", `/terminals/${id}/restart`, {});

    computer.answer = () => refusal("terminal_open_failed");
    expect((await restart()).status).toBe(502);
    expect(find({ id })[0]?.status).toBe("running");

    computer.answer = () => {
      expect(find({ id })[0]?.status).toBe("running");
      return undefined;
    };
    commands.length = 0;
    const [first, second] = await Promise.all([restart(), restart()]);
    expect(first).toEqual(second);
    expect(first).toMatchObject({
      status: 201,
      body: { cols: 80, title: "Mine" },
    });
    expect(commands).toHaveLength(1);
    expect(find({ id })[0]).toMatchObject({
      status: "exited",
      closeReason: "user",
    });
    expect(messages.at(-1)).toMatchObject({
      type: "terminal.close",
      terminalId: id,
    });
  });
});

describe("closing", () => {
  it("closes at once, and spares a used terminal when asked to", async () => {
    const { messages, running } = await setup();
    const close = (id: string, mode: string) =>
      api("POST", `/terminals/${id}/close`, { mode, reason: "user" });
    const used = running({ lastUserInputAt: 10 });
    expect((await close(used, "if-clean")).body.status).toBe("running");
    expect(messages).toEqual([]);
    for (const [id, mode] of [
      [used, "force"],
      [running(), "if-clean"],
    ] as const) {
      expect(await close(id, mode)).toMatchObject({
        status: 200,
        body: { closeReason: "user", status: "exited" },
      });
      expect(messages.at(-1)).toEqual({
        type: "terminal.close",
        terminalId: id,
        reason: "user",
      });
    }
  });

  it.each([
    ["thread-deleted", "the thread is deleted"],
    ["thread-archived", "the thread is archived"],
    ["environment-destroyed", "the environment is destroyed"],
    ["user", "the machine is about to be saved"],
    ["daemon-disconnect", "the machine is removed"],
  ])("ends terminals with %s when %s", async (closeReason) => {
    const { deps, environment, host, messages, running, thread } =
      await setup();
    if (closeReason === "environment-destroyed")
      await api("POST", `/threads/${thread.id}/archive-all`);
    const id = running(
      closeReason === "environment-destroyed" ? { threadId: null } : {},
    );
    const window = openWindow(id);
    await vi.waitFor(() =>
      expect(window.shows()).toEqual(["attached: running"]),
    );

    if (closeReason === "thread-deleted")
      await api("DELETE", `/threads/${thread.id}`, {
        childThreadsConfirmed: false,
      });
    else if (closeReason === "thread-archived")
      await api("POST", `/threads/${thread.id}/archive-all`);
    else if (closeReason === "environment-destroyed")
      await api("DELETE", `/environments/${environment.id}`);
    else if (closeReason === "user") {
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      const save = vi.fn(async () => {});
      const saved = maintainMachine(deps, host.id, "operation", save);
      // Not while the process may still write to the disk.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(500);
      await saved;
      expect(save).toHaveBeenCalledOnce();
    } else {
      seedPrimaryHost(deps, seedHostSession(deps, { id: "mine" }).host.id);
      const removed = await api("DELETE", `/hosts/${host.id}`);
      expect(removed.status).toBe(200);
    }

    expect(messages).toEqual([
      { type: "terminal.close", terminalId: id, reason: closeReason },
    ]);
    expect(window.messages.at(-1)).toMatchObject({
      type: "exited",
      session: { id, closeReason, status: "exited" },
    });
  });
});

describe("windows", () => {
  it("shows what was printed before, then what comes, then the end", async () => {
    const { computer, commands, print, report, running } = await setup();
    const id = running({}, 2);
    let answer = () => {};
    computer.answer = () =>
      new Promise((resolve) => {
        const result = { chunks: [chunk(0), chunk(1), chunk(2)], nextSeq: 3 };
        answer = () => resolve(result);
      });
    const window = openWindow(id);
    expect(commands).toEqual([
      {
        type: "terminal.read",
        terminalId: id,
        sinceSeq: 0,
        tailBytes: 512 * 1024,
      },
    ]);
    // Both arrive before the read is answered. The read already has the first.
    print(id);
    print(id);
    expect(window.shows()).toEqual([]);
    answer();
    await vi.waitFor(() =>
      expect(window.shows()).toEqual(["attached: running", 0, 1, 2, 3]),
    );
    expect(window.messages[0]).toMatchObject({ replayStartSeq: 0, nextSeq: 3 });
    print(id);
    const closeReason = "process-exit";
    report({
      type: "terminal.exited",
      terminalId: id,
      exitCode: 0,
      closeReason,
    });
    print(id);
    expect(window.shows().slice(5)).toEqual([4, "exited: exited"]);
  });

  it("shows the last output of a terminal that ended before or while the window opened", async () => {
    const { computer, disconnect, report, running, terminals } = await setup();
    const id = running({}, 2);
    computer.answer = () => {
      const closeReason = "process-exit";
      report({
        type: "terminal.exited",
        terminalId: id,
        exitCode: 7,
        closeReason,
      });
      return undefined;
    };
    const all = ["attached: exited", 0, 1, "exited: exited"];
    for (const window of [openWindow(id), openWindow(id)])
      await vi.waitFor(() => expect(window.shows()).toEqual(all));
    const missedOne = openWindow(id, 1);
    await vi.waitFor(() =>
      expect(missedOne.shows()).toEqual([
        "attached: exited",
        1,
        "exited: exited",
      ]),
    );
    terminals.delete(id);
    const tooLate = openWindow(id);
    disconnect();
    const away = openWindow(id);
    for (const window of [tooLate, away])
      await vi.waitFor(() =>
        expect(window.shows()).toEqual(["attached: exited", "exited: exited"]),
      );
  });

  it("types, resizes from the newest window only, answers pings and closes", async () => {
    const { messages, running } = await setup();
    const id = running();
    const older = openWindow(id);
    const newer = openWindow(id);
    older.say({ type: "resize", cols: 1, rows: 1 });
    newer.say({ type: "resize", cols: 120, rows: 40 });
    newer.say({ type: "resize", cols: 120, rows: 40 });
    newer.close();
    older.say({ type: "resize", cols: 90, rows: 20 });
    older.say({ type: "input", dataBase64: base64("pwd\n") });
    older.say({ type: "ping" });
    older.say({ type: "close", reason: "user" });
    older.say({ type: "input", dataBase64: base64("late") });
    expect(messages).toEqual([
      { type: "terminal.resize", terminalId: id, cols: 120, rows: 40 },
      { type: "terminal.resize", terminalId: id, cols: 90, rows: 20 },
      { type: "terminal.input", terminalId: id, dataBase64: base64("pwd\n") },
      { type: "terminal.close", terminalId: id, reason: "user" },
    ]);
    expect(older.messages).toContainEqual({ type: "pong" });
    expect(older.messages).toContainEqual(
      expect.objectContaining({ type: "error", code: "terminal_not_running" }),
    );
  });

  it("turns away a window of an unknown terminal, and cuts off one that is far behind", async () => {
    const { print, running } = await setup();
    const unknown = openWindow("unknown");
    expect(unknown.messages).toMatchObject([
      { type: "error", code: "terminal_not_found" },
    ]);
    expect(unknown.socket.close).toHaveBeenCalledWith(
      1008,
      "terminal_not_found",
    );

    const id = running();
    const [slow, healthy] = [openWindow(id), openWindow(id)];
    await vi.waitFor(() => expect(healthy.shows()).toHaveLength(1));
    slow.socket.raw.bufferedAmount = 33 * 1024 * 1024;
    print(id);
    print(id);
    expect(slow.socket.close).toHaveBeenCalledExactlyOnceWith(
      1013,
      "terminal-backpressure",
    );
    expect(slow.shows()).toEqual(["attached: running"]);
    expect(healthy.shows()).toEqual(["attached: running", 0, 1]);
  });

  it("ignores what another computer says about a terminal", async () => {
    const { deps, find, report, running, socket } = await setup();
    const id = running();
    const window = openWindow(id);
    await vi.waitFor(() => expect(window.shows()).toHaveLength(1));
    const other = seedHostSession(deps, { id: "other-host" });
    harness.hub.registerDaemon(other.session.id, other.host.id, socket);
    report({ type: "terminal.output", terminalId: id, chunk: chunk(0) }, other);
    const closeReason = "process-exit";
    report(
      { type: "terminal.exited", terminalId: id, exitCode: 0, closeReason },
      other,
    );
    expect(window.shows()).toHaveLength(1);
    expect(find({ id })[0]?.status).toBe("running");
  });
});

describe("a dropped connection", () => {
  it("goes on where each window left off, with the size it has now", async () => {
    const {
      commands,
      disconnect,
      messages,
      print,
      reconnect,
      running,
      terminals,
    } = await setup();
    const id = running({}, 2);
    const window = openWindow(id);
    await vi.waitFor(() => expect(window.shows()).toHaveLength(3));
    disconnect();
    expect(window.shows().at(-1)).toBe("session-updated: disconnected");
    const joinedMeanwhile = openWindow(id);
    await vi.waitFor(() =>
      expect(joinedMeanwhile.shows()).toEqual(["attached: disconnected"]),
    );
    joinedMeanwhile.say({ type: "resize", cols: 120, rows: 40 });
    terminals.get(id)!.lines = 5;
    window.messages.length = 0;
    joinedMeanwhile.messages.length = 0;

    await reconnect();
    print(id);
    const shownOutput = (shows: unknown[]) =>
      shows.filter((shown) => typeof shown === "number");
    await vi.waitFor(() => {
      expect(shownOutput(window.shows())).toEqual([2, 3, 4, 5]);
      expect(shownOutput(joinedMeanwhile.shows())).toEqual([0, 1, 2, 3, 4, 5]);
    });
    expect(window.shows()).toContain("session-updated: running");
    expect(commands).toContainEqual({
      type: "terminal.read",
      terminalId: id,
      sinceSeq: 2,
      tailBytes: 512 * 1024,
    });
    expect(messages).toEqual([
      { type: "terminal.resize", terminalId: id, cols: 120, rows: 40 },
    ]);
  });

  it("ends what ended meanwhile, and stops what was closed meanwhile", async () => {
    const { disconnect, find, messages, reconnect, running, terminals } =
      await setup();
    const [finished, lost, closed] = [running({}, 1), running(), running()];
    const window = openWindow(finished);
    await vi.waitFor(() => expect(window.shows()).toHaveLength(2));
    disconnect();
    terminals.set(finished, { exitCode: 7, lines: 2 });
    terminals.delete(lost);
    terminals.set("never-heard-of", { lines: 0 });
    await api("POST", `/terminals/${closed}/close`, {
      mode: "force",
      reason: "user",
    });

    await reconnect();
    expect(find({ id: finished })[0]).toMatchObject({
      closeReason: "process-exit",
      exitCode: 7,
    });
    expect(find({ id: lost })[0]).toMatchObject({
      closeReason: "daemon-disconnect",
    });
    await vi.waitFor(() =>
      expect(window.shows().slice(-2)).toEqual([1, "exited: exited"]),
    );
    expect(
      messages.map((message) => "terminalId" in message && message.terminalId),
    ).toEqual([closed, "never-heard-of"]);
  });

  it("covers a drop nobody saw too, as after a crash of this server", async () => {
    const { db, deps, find, host, reconnect, running, terminals } =
      await setup();
    const [kept, lost] = [running(), running()];
    terminals.delete(lost);
    // A machine that was paused connects before it counts as active.
    updateHost(db, deps.hub, host.id, { phase: "resuming" });
    await reconnect();
    expect(find({ id: kept })[0]?.status).toBe("running");
    expect(find({ id: lost })[0]?.status).toBe("exited");
  });
});
