import { spawnSync } from "node:child_process";
import { CALLER_TOKEN_HEADER, callerTokenFor } from "@cloudroom/config/caller-proof";
import type { TerminalServerMessage } from "@cloudroom/server-contract";
import { expect, it, vi } from "vitest";
import { type IntegrationHarness, withHarness } from "../../helpers/harness.js";

const until = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 10_000, interval: 25 });
const isAlive = (pid: number) => spawnSync("ps", ["-p", String(pid)]).status === 0;

/** A real terminal on the real computer process, and one window that watches it. */
async function withTerminal(command: string, test: (terminal: Awaited<ReturnType<typeof open>>, harness: IntegrationHarness) => Promise<void>) {
  await withHarness(async (harness) => {
    const terminal = await open(harness, command);
    await test(terminal, harness).finally(() => terminal.socket.close());
  });
}

async function open(harness: IntegrationHarness, command: string) {
  const { terminals } = harness.api;
  const created = await terminals.$post({
    json: {
      cols: 80,
      rows: 24,
      start: { mode: "command", command: `echo PID=$$; ${command}` },
      target: { kind: "host_path", hostId: harness.hostId, cwd: harness.repoDir },
    },
  });
  const param = { terminalId: ((await created.json()) as { id: string }).id };
  const headers = { [CALLER_TOKEN_HEADER]: await callerTokenFor(harness.serverUrl) };
  const socket = new WebSocket(`${harness.serverUrl.replace("http", "ws")}/ws/terminals/${param.terminalId}`, { headers } as never);
  let shown = "";
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data)) as TerminalServerMessage;
    if (message.type === "output") shown += Buffer.from(message.chunk.dataBase64, "base64").toString();
  };
  return {
    socket,
    shown: () => shown,
    pid: Number(await until(() => /PID=(\d+)/.exec(shown)![1])),
    get: async () => (await terminals[":terminalId"].$get({ param })).json(),
    close: async () => (await terminals[":terminalId"].close.$post({ param, json: { mode: "force", reason: "user" } })).json(),
  };
}

/** Cuts the connection between server and computer, as a network blip does. The computer connects again by itself. */
async function dropConnection({ hub, hostId }: IntegrationHarness, whileAway: () => unknown = () => {}) {
  Reflect.get(hub, "daemons").getActiveSessionForHost(hostId).socket.raw.terminate();
  await until(() => expect(hub.hasDaemonForHost(hostId)).toBe(false));
  await whileAway();
  await until(() => expect(hub.hasDaemonForHost(hostId)).toBe(true));
}

it("types into a real shell, resizes it and closes it", () =>
  withTerminal("exec sh", async (terminal) => {
    terminal.socket.send(JSON.stringify({ type: "resize", cols: 101, rows: 31 }));
    terminal.socket.send(JSON.stringify({ type: "input", dataBase64: Buffer.from("stty size\n").toString("base64") }));
    await until(() => expect(terminal.shown()).toContain("31 101"));
    expect(await terminal.close()).toMatchObject({ status: "exited", closeReason: "user" });
    await until(() => expect(isAlive(terminal.pid)).toBe(false));
  }));

it("keeps a command running through a dropped connection, and misses none of its output", () =>
  withTerminal("for n in $(seq 1 1000); do echo tick $n; sleep 0.05; done", async (terminal, harness) => {
    await dropConnection(harness);
    await until(async () => expect(await terminal.get()).toMatchObject({ status: "running" }));
    const { length } = terminal.shown();
    await until(() => expect(terminal.shown().length).toBeGreaterThan(length + 200));
    const ticks = [...terminal.shown().matchAll(/tick (\d+)\r/g)].map(([, n]) => Number(n));
    expect(ticks).toEqual(ticks.map((_, index) => index + 1));
    expect(isAlive(terminal.pid)).toBe(true);
  }));

it("shows the last output and the exit code of a command that ended during the drop", () =>
  withTerminal("sleep 0.5; echo last words; exit 7", async (terminal, harness) => {
    await dropConnection(harness, () => until(() => expect(isAlive(terminal.pid)).toBe(false)));
    await until(async () => expect(await terminal.get()).toMatchObject({ status: "exited", exitCode: 7, closeReason: "process-exit" }));
    expect(terminal.shown()).toContain("last words");
  }));

it("ends a terminal that was closed during the drop", () =>
  withTerminal("sleep 1000", async (terminal, harness) => {
    await dropConnection(harness, terminal.close);
    expect(await terminal.get()).toMatchObject({ status: "exited", closeReason: "user" });
    await until(() => expect(isAlive(terminal.pid)).toBe(false));
  }));
