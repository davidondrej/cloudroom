import { describe, expect, it, vi } from "vitest";
import type { Host } from "@cloudroom/domain";
import type { HostProviderCliInstallEvent } from "@cloudroom/server-contract";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { createCliRoomSdk } from "../../client.js";
import {
  formatMachineLastSeen,
  registerMachineCommands,
  resolveMachineHostId,
  resolveMachineId,
} from "../../commands/machine.js";
import { registerCloudCommands } from "../../commands/cloudroom.js";
import { registerListCommand } from "../../commands/thread/list.js";
import { makeThread } from "../helpers/command-output-fixtures.js";

const hosts: Host[] = [
  {
    id: "host-primary",
    name: "workstation",
    type: "persistent",
    status: "connected",
    machineProviderId: null,
    lifecycle: {
      phase: "active",
      suspendedAt: null,
      message: null,
      pendingLog: "",
      teardown: null,
    },
    maxPermissionMode: "full",
    lastSeenAt: 1_700_000_000_000,
    lastRejectedProtocolVersion: null,
    createdAt: 1,
    updatedAt: 2,
  },
  {
    id: "host-remote",
    name: "laptop",
    type: "persistent",
    status: "disconnected",
    machineProviderId: "ssh",
    lifecycle: {
      phase: "active",
      suspendedAt: null,
      message: null,
      pendingLog: "",
      teardown: null,
    },
    maxPermissionMode: "full",
    lastSeenAt: null,
    lastRejectedProtocolVersion: null,
    createdAt: 1,
    updatedAt: 2,
  },
];

const creating: Host = {
  ...hosts[1]!,
  lifecycle: {
    ...hosts[1]!.lifecycle,
    phase: "creating",
    message: "Creating SSH machine…",
  },
};

describe("room-cli machine command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerMachineCommands(program, () => "http://server");

  it("polls the creating host until it becomes active", async () => {
    const get = vi.fn(async () => hosts[1]);
    stubServerApi({
      "v1.hosts.$post": vi.fn(async () => creating),
      "v1.hosts.:id.enrollment-command.$get": vi.fn(async () => null),
      "v1.hosts.:id.$get": get,
    });
    await runCommand(["machine", "create", "--provider", "ssh"], register);
    expect(get).toHaveBeenCalledOnce();
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Machine laptop created",
    ]);
  });

  it("prints the host from --no-wait without polling", async () => {
    const get = vi.fn(async () => hosts[1]);
    stubServerApi({
      "v1.hosts.$post": vi.fn(async () => creating),
      "v1.hosts.:id.$get": get,
    });
    await runCommand(
      ["machine", "create", "--provider", "ssh", "--no-wait", "--json"],
      register,
    );
    expect(get).not.toHaveBeenCalled();
    expect(JSON.parse(collectLogPayloads(vi.mocked(console.log))[0])).toEqual(
      creating,
    );
  });

  it("prints the manual enrollment command while following", async () => {
    const command = "curl -fsSL https://machine.example/install.sh | sh";
    stubServerApi({
      "v1.hosts.$post": vi.fn(async () => creating),
      "v1.hosts.:id.enrollment-command.$get": vi.fn(async () => ({
        command,
        expiresAt: Date.now() + 60_000,
      })),
      "v1.hosts.:id.$get": vi.fn(async () => hosts[1]),
    });
    await runCommand(["machine", "create", "--provider", "manual"], register);
    expect(collectLogPayloads(vi.mocked(console.error))).toContain(command);
  });

  it("waits for delayed manual enrollment readiness and prints the command once", async () => {
    const command = "curl -fsSL https://machine.example/install.sh | sh";
    const enrollment = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ command, expiresAt: Date.now() + 60_000 });
    const get = vi
      .fn()
      .mockResolvedValueOnce(creating)
      .mockResolvedValueOnce(creating)
      .mockResolvedValue(hosts[1]);
    stubServerApi({
      "v1.hosts.$post": vi.fn(async () => creating),
      "v1.hosts.:id.enrollment-command.$get": enrollment,
      "v1.hosts.:id.$get": get,
    });
    await runCommand(["machine", "create", "--provider", "manual"], register);
    expect(
      collectLogPayloads(vi.mocked(console.error)).filter(
        (value) => value === command,
      ),
    ).toEqual([command]);
    expect(enrollment).toHaveBeenCalledTimes(2);
  });

  it("rejects malformed JSON without submitting inputs", async () => {
    const create = vi.fn(async () => creating);
    stubServerApi({ "v1.hosts.$post": create });
    await expect(
      runCommand(
        [
          "machine",
          "create",
          "--provider",
          "ssh",
          "--inputs",
          '{"credential":"secret"',
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(create).not.toHaveBeenCalled();
  });

  it("aborts the create request on SIGINT", async () => {
    const create = vi.fn(
      async (_request: object, options: { init: { signal: AbortSignal } }) => {
        process.emit("SIGINT");
        expect(options.init.signal.aborted).toBe(true);
        throw new Error("aborted");
      },
    );
    stubServerApi({ "v1.hosts.$post": create });
    await expect(
      runCommand(["machine", "create", "--provider", "ssh"], register),
    ).rejects.toThrow("process.exit:130");
    expect(collectLogPayloads(vi.mocked(console.error))).toEqual([
      "Error: Stopped following; creation continues. Use room-cli machine remove <host-id> to cancel.",
    ]);
  });

  it.each(["list", "show", "remove"] as const)(
    "can %s a machine before its first enrollment",
    async (command) => {
      const pending = { ...creating, id: "host-pending", name: "pending" };
      const get = vi.fn(async () => pending);
      const remove = vi.fn(async () => ({ ok: true, removal: "removed" }));
      stubServerApi({
        "v1.hosts.$get": vi.fn(
          async ({ query }: { query: { includeCreating?: string } }) =>
            query.includeCreating === "true" ? [...hosts, pending] : hosts,
        ),
        "v1.hosts.:id.$get": get,
        "v1.hosts.:id.$delete": remove,
      });

      await runCommand(
        command === "list"
          ? ["machine", "list", "--json"]
          : command === "show"
            ? ["machine", "show", pending.id, "--json"]
            : ["machine", "remove", pending.name, "--yes"],
        register,
      );

      if (command === "remove") {
        expect(remove).toHaveBeenCalledWith({ param: { id: pending.id } });
      } else {
        expect(
          JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
        ).toEqual(command === "list" ? [...hosts, pending] : pending);
        if (command === "show")
          expect(get).toHaveBeenCalledWith({ param: { id: pending.id } });
      }
    },
  );

  it("room-cli machine list renders names, IDs, status, and relative last seen", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_700_000_120_000);
    stubServerApi({ "v1.hosts.$get": vi.fn(async () => hosts) });

    await runCommand(["machine", "list"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "",
      "Name         ID            Type        Status        Provider       Last seen\n-----------  ------------  ----------  ------------  -------------  ---------\nworkstation  host-primary  persistent  connected     user-enrolled  2m ago\nlaptop       host-remote   persistent  disconnected  ssh            never",
      "",
    ]);
  });

  it("room-cli machine list and --machine name a rejected daemon protocol", async () => {
    const offline = hosts[1]!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input) =>
      String(input).endsWith("/install/version")
        ? Response.json({ protocolVersion: 241 })
        : Response.json({}, { status: 404 }),
    );
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        { ...offline, name: "old-mac", lastRejectedProtocolVersion: 240 },
        { ...offline, id: "host-new", lastRejectedProtocolVersion: 242 },
      ]),
    });

    await runCommand(["machine", "list"], register);
    const out = collectLogPayloads(vi.mocked(console.log)).join("\n");
    expect(out).toContain(
      "disconnected: daemon needs update (daemon protocol 240, server 241)",
    );
    expect(out).toContain(
      "disconnected: server needs update (daemon protocol 242, server 241)",
    );
    expect(out).toContain("room-cli updates");

    await expect(
      resolveMachineHostId({
        requireConnected: true,
        serverUrl: "http://server",
        target: "old-mac",
      }),
    ).rejects.toThrow(
      "Machine 'old-mac' is disconnected: daemon needs update (daemon protocol 240, server 241). Retry on the server's computer: room-cli machine retry-update host-remote",
    );
  });

  it("room-cli machine list keeps the daemon protocol when the server version lookup stalls", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (!String(input).endsWith("/install/version")) {
        return Response.json({}, { status: 404 });
      }
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new Error("aborted")),
        ),
      );
    });
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        { ...hosts[1]!, lastRejectedProtocolVersion: 240 },
      ]),
    });

    const started = Date.now();
    await runCommand(["machine", "list"], register);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "disconnected: protocol mismatch (daemon protocol 240)",
    );
  });

  it("hides disposable sandboxes from room-cli machine list until --all", async () => {
    const sandbox: Host = {
      ...hosts[0]!,
      id: "host-sandbox",
      name: "sandbox",
      type: "ephemeral",
      machineProviderId: "modal-sandbox",
    };
    stubServerApi({ "v1.hosts.$get": vi.fn(async () => [...hosts, sandbox]) });

    await runCommand(["machine", "list", "--json"], register);
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual(hosts);

    vi.mocked(console.log).mockClear();
    await runCommand(["machine", "list", "--all", "--json"], register);
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual([...hosts, sandbox]);
  });

  // `slow`: the VPS missed the website's 5 s health probe, so the list must wait longer than that for the answer.
  it.each([
    [["machine", "list"], true, false],
    [["machine", "list"], false, false],
    [["machine", "list"], true, true],
    [["machine", "show", "vps", "--json"], true, false],
    [["machine", "show", "srv1"], true, false],
  ])(
    "room-cli %j finds a connected VPS (%s, slow: %s)",
    async (args, connected, slow) => {
      const vps = {
        connected,
        name: connected ? "srv1.example.cloud" : null,
        health: slow ? null : { running: 2 },
      };
      stubServerApi({ "v1.hosts.$get": vi.fn(async () => hosts) });
      vi.mocked(globalThis.fetch).mockResolvedValue(Response.json(vps));
      vi.mocked(createCliRoomSdk).mockClear();

      await runCommand(args, register);

      const output = collectLogPayloads(vi.mocked(console.log));
      if (args[1] === "show") expect(JSON.parse(output[0]!)).toEqual(vps);
      else if (connected)
        expect(output.at(-1)).toBe(
          `VPS: srv1.example.cloud (${slow ? "offline" : "online, 2 agents running"}). Start threads on it from the app's new-thread picker; \`room-cli machine show vps\` shows it.`,
        );
      else expect(output.join("\n")).not.toContain("VPS");
      if (slow)
        expect(
          vi
            .mocked(createCliRoomSdk)
            .mock.calls.some(([, ms]) => (ms ?? 0) > 5_000),
        ).toBe(true);
    },
  );

  it("reports a Cloud start still retrying after a failed wake, then confirms a successful retry (#574)", async () => {
    const retry = async (status: object) => {
      vi.mocked(globalThis.fetch).mockImplementation(async (url) =>
        Response.json(String(url).endsWith("/retry-start") ? { ok: true } : status),
      );
      await runCommand(["cloud", "retry-start", "thr_child"], (program) =>
        registerCloudCommands(program, () => "http://server"),
      );
      return collectLogPayloads(vi.mocked(console.log)).at(-1);
    };
    const pending = { starting: true, sessionId: null };
    const notice = "Cloud start is still pending. Cloudroom will retry automatically.";
    expect(await retry({ ...pending, error: "Sandbox wake failed" })).toBe(notice);
    expect(await retry({ ...pending, reconnecting: true })).toBe(notice);
    const confirmed = "Cloud start retried with the original request ID.";
    expect(await retry(pending)).toBe(confirmed);
    expect(await retry({ starting: true, sessionId: "cr_started", reconnecting: true })).toBe(confirmed);
  });

  it("shows Free's thread cap on status, retry and list only while blocked (#5262)", async () => {
    const register: CommandRegistrar = (program) => {
      registerCloudCommands(program, () => "http://server");
      registerListCommand(program.command("thread"), () => "http://server");
    };
    const thread = makeThread({ id: "thr_new", projectId: "proj", providerId: "codex", executionTarget: "cloud", status: "pending" });
    stubServerApi({
      "v1.threads.$get": async () => [thread, { ...thread, id: "thr_other" }],
      "v1.projects.$get": async () => [],
    });
    const output = async (...args: string[]) => {
      vi.mocked(console.log).mockClear();
      await runCommand(args, register);
      return collectLogPayloads(vi.mocked(console.log)).join("\n");
    };
    for (const capped of [true, false]) {
      vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
        if (String(url).endsWith("/thr_new")) return Response.json({ launchCap: capped });
        if (String(url).endsWith("/account")) return Response.json({ ready: true, cloudLimit: capped ? { kind: "threads", resetsAt: null } : null });
        return Response.json({ ok: true });
      });
      const status = await output("cloud", "status");
      const retry = await output("cloud", "retry-start", thread.id);
      const list = await output("thread", "list");
      expect(status).toContain("Cloud connected");
      expect(status.includes("cloudroom.dev/billing")).toBe(capped);
      expect(retry).toContain(capped ? "cloudroom.dev/billing" : "Cloud start retried with the original request ID.");
      expect(list).toContain("pending");
      expect(list.includes("@thread:thr_new You reached the Free plan")).toBe(capped);
      expect(list).not.toContain("@thread:thr_other You reached");
    }
    vi.mocked(globalThis.fetch).mockImplementation(async (url) => {
      if (String(url).endsWith("/thr_new")) return Response.json({ waiting: "You started 10 new cloud threads this month, the Free plan's limit. It resets on Jan 31, or upgrade or buy credits at cloudroom.dev/billing.", launchCap: true });
      if (String(url).endsWith("/account")) return Response.json({ ready: true, cloudLimit: { kind: "credits", resetsAt: null } });
      return Response.json({ ok: true });
    });
    expect(await output("cloud", "status")).toContain("out of Cloud Credits");
    expect(await output("cloud", "retry-start", thread.id)).toContain("It resets on Jan 31");
    expect(await output("thread", "list")).toContain("@thread:thr_new You started 10 new cloud threads this month");
  });

  it("room-cli cloud status shows the VPS's disk and why it takes no new threads (#1512)", async () => {
    const disk = { used: 91 * 1024 ** 3, total: 100 * 1024 ** 3 };
    const vps = {
      connected: true,
      name: "srv1",
      fallback: true,
      busy: "disk 91%",
      health: { running: 1, disk },
    };
    vi.mocked(globalThis.fetch).mockImplementation(async (url) =>
      Response.json(
        String(url).endsWith("/vps") ? vps : { ready: true, storage: null },
      ),
    );
    const cloud: CommandRegistrar = (program) =>
      registerCloudCommands(program, () => "http://server");
    await runCommand(["cloud", "status"], cloud);
    await runCommand(["cloud", "status", "--json"], cloud);
    const [text, json] = collectLogPayloads(vi.mocked(console.log));
    expect(text).toContain(
      "VPS: srv1 (busy: disk 91%), 91 of 100 GB disk used. Over 95% CPU, 85% memory or 90% disk, it takes no new threads: they start in Cloud instead.",
    );
    expect(JSON.parse(json!)).toMatchObject({ storage: null, vps });
  });

  it("room-cli cloud uncensored status says whether this account can use Uncensored, never its token (#5181)", async () => {
    const cloud: CommandRegistrar = (program) =>
      registerCloudCommands(program, () => "http://server");
    const bodies: unknown[] = [];
    let answers: object[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
      expect(String(url)).toBe(
        "http://server/api/v1/cloudroom/account/uncensored",
      );
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(answers.shift());
    });
    const run = async (...given: object[]) => {
      answers = given;
      bodies.length = 0;
      vi.mocked(console.log).mockClear();
      await runCommand(["cloud", "uncensored", "status", "--json"], cloud);
      return JSON.parse(collectLogPayloads(vi.mocked(console.log))[0]!);
    };
    const denied = { eligible: false, accepted: false };
    // A cached denial is read once more, so credits bought a moment ago count.
    expect(
      await run(denied, {
        eligible: true,
        accepted: true,
        token: "unc_secret",
      }),
    ).toEqual({ state: "ready", message: null });
    expect(bodies).toEqual([{}, { action: "refresh" }]);
    expect(await run(denied, denied)).toEqual({
      state: "not-eligible",
      message: expect.stringContaining("paid Cloudroom plan"),
    });
    // So does a notice confirmed a moment ago.
    expect(
      await run(
        { eligible: true, accepted: false },
        { eligible: true, accepted: true },
      ),
    ).toEqual({ state: "ready", message: null });
    expect(bodies).toEqual([{}, { action: "refresh" }]);
    const unconfirmed = { eligible: true, accepted: false };
    expect(await run(unconfirmed, unconfirmed)).toEqual({
      state: "not-accepted",
      message: expect.stringContaining("one-time Uncensored notice"),
    });
  });

  it("room-cli cloud vps handles code, settings, disconnect, and status --wait", async () => {
    const cloud: CommandRegistrar = (program) =>
      registerCloudCommands(program, () => "http://server");
    const bodies: unknown[] = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (_url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      bodies.push(body);
      if (body?.action === "code") {
        return Response.json({
          code: "ABCD-EFGH",
          expiresAt: 1,
          command: "curl -fsSL https://www.cloudroom.dev/vps | sudo sh -s ABCD-EFGH",
        });
      }
      if (body?.action === "settings") {
        return Response.json({
          connected: true,
          name: "srv1",
          useForCloud: body.useForCloud,
          fallback: body.fallback,
          busy: null,
          health: null,
        });
      }
      return Response.json({ ok: true });
    });

    await runCommand(["cloud", "vps", "code"], cloud);
    await runCommand(["cloud", "vps", "settings", "--default", "on", "--fallback", "off"], cloud);
    await runCommand(["cloud", "vps", "disconnect"], cloud);

    expect(bodies).toEqual([
      { action: "code" },
      { action: "settings", useForCloud: true, fallback: false },
      { action: "disconnect" },
    ]);
    const outputs = collectLogPayloads(vi.mocked(console.log));
    expect(outputs[0]).toContain("sudo sh -s ABCD-EFGH");
    expect(outputs[1]).toBe("Saved. Default for Cloud: on · Cloud fallback: off.");
    expect(outputs[2]).toContain("VPS disconnected.");

    // `status --wait` survives a transient poll error and exits once healthy.
    vi.useFakeTimers();
    try {
      let poll = 0;
      vi.mocked(globalThis.fetch).mockImplementation(async () => {
        poll += 1;
        if (poll === 1) return Response.json({ connected: false, name: null, useForCloud: true, fallback: true, busy: null, health: null });
        if (poll === 2) throw new Error("temporary network error");
        return Response.json({
          connected: true,
          name: "srv1",
          useForCloud: true,
          fallback: true,
          busy: null,
          health: { cpu: 0.1, memory: { used: 1, total: 2 }, disk: { used: 10 * 1024 ** 3, total: 100 * 1024 ** 3 }, running: 0 },
        });
      });
      const waitRun = runCommand(["cloud", "vps", "status", "--wait", "--json"], cloud);
      await vi.advanceTimersByTimeAsync(10_000);
      await waitRun;
      const last = collectLogPayloads(vi.mocked(console.log)).at(-1);
      expect(JSON.parse(last!)).toMatchObject({ connected: true, name: "srv1" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("room-cli cloud antigravity handles status, Google login/complete/cancel, API key, and disconnect (#4094)", async () => {
    const cloud: CommandRegistrar = (program) =>
      registerCloudCommands(program, () => "http://server");
    const bodies: Array<Record<string, unknown>> = [];
    let statusConnected = false;
    let completeRestart = false;
    let keyRestart = false;
    vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
      expect(String(url)).toBe("http://server/api/v1/cloudroom/account/antigravity");
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      if (body.action === "status") {
        return Response.json(
          statusConnected
            ? { connected: true, email: "user@example.com", catalog: "gemini-4-neon\tNeon\thigh\thigh", refreshDue: false }
            : { connected: false, email: null, catalog: null, refreshDue: false },
        );
      }
      if (body.action === "begin") {
        return Response.json({ url: "https://accounts.google.com/o/oauth2/auth?x=1", ticket: "sealedTicket==" });
      }
      if (body.action === "complete") {
        return Response.json(completeRestart ? { restart: true } : { connected: true, email: "user@example.com", catalog: "gemini-4-neon\tNeon\thigh\thigh" });
      }
      if (body.action === "cancel") return Response.json({ cancelled: true });
      if (body.action === "key") {
        return Response.json(keyRestart ? { restart: true } : { connected: true, email: null, catalog: "gemini-4-neon\tNeon\thigh\thigh" });
      }
      if (body.action === "disconnect") return Response.json({ connected: false, catalog: null });
      return Response.json({ ok: true });
    });

    const withPipedStdin = async (input: string, fn: () => Promise<void>) => {
      const ttyDesc = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
      const iter = vi.spyOn(process.stdin, Symbol.asyncIterator).mockImplementation(async function* () {
        yield Buffer.from(input);
      });
      try {
        await fn();
      } finally {
        iter.mockRestore();
        if (ttyDesc) Object.defineProperty(process.stdin, "isTTY", ttyDesc);
      }
    };

    try {
      await runCommand(["cloud", "antigravity", "status"], cloud);
      statusConnected = true;
      await runCommand(["cloud", "antigravity", "status"], cloud);
      await runCommand(["cloud", "antigravity", "status", "--json"], cloud);

      // Explicit uppercase UUID is lowercased for the website's lowercase UUID check.
      await runCommand(["cloud", "antigravity", "login", "--request-id", "11111111-1111-4111-8111-11111111111A"], cloud);
      await withPipedStdin("4/google-oauth-code\n", () =>
        runCommand(["cloud", "antigravity", "complete", "sealedTicket=="], cloud),
      );
      await runCommand(["cloud", "antigravity", "cancel", "sealedTicket=="], cloud);
      await withPipedStdin("AIzaSy-test-key\n", () =>
        runCommand(["cloud", "antigravity", "key", "--request-id", "22222222-2222-4222-8222-222222222222"], cloud),
      );
      await runCommand(["cloud", "antigravity", "disconnect"], cloud);

      const outputs = collectLogPayloads(vi.mocked(console.log));
      expect(outputs[0]).toContain("not connected");
      expect(outputs[0]).toContain("Settings → Agents → Harness → Antigravity");
      expect(outputs[1]).toBe("connected · user@example.com");
      expect(JSON.parse(outputs[2]!)).toMatchObject({ connected: true, email: "user@example.com" });
      expect(outputs[3]).toContain("Open https://accounts.google.com/o/oauth2/auth?x=1");
      expect(outputs[3]).toContain("Ticket: sealedTicket==");
      expect(outputs[3]).toContain("room-cli cloud antigravity complete sealedTicket==");
      expect(outputs[4]).toBe("connected · user@example.com");
      expect(outputs[5]).toBe("Sign-in cancelled.");
      expect(outputs[6]).toBe("connected");
      expect(outputs[7]).toBe("Antigravity disconnected in Cloud.");
      expect(bodies).toEqual([
        { action: "status" },
        { action: "status" },
        { action: "status" },
        { action: "begin", requestId: "11111111-1111-4111-8111-11111111111a" },
        { action: "complete", ticket: "sealedTicket==", code: "4/google-oauth-code" },
        { action: "cancel", ticket: "sealedTicket==" },
        { action: "key", requestId: "22222222-2222-4222-8222-222222222222", apiKey: "AIzaSy-test-key" },
        { action: "disconnect" },
      ]);

      // Rejects invalid --request-id, TTY stdin, empty stdin, and overlong stdin without calling the server.
      const beforeRejects = bodies.length;
      await expect(runCommand(["cloud", "antigravity", "login", "--request-id", "not-a-uuid"], cloud)).rejects.toThrow("process.exit:1");
      await expect(runCommand(["cloud", "antigravity", "key"], cloud)).rejects.toThrow("process.exit:1");
      await expect(runCommand(["cloud", "antigravity", "complete", "sealedTicket=="], cloud)).rejects.toThrow("process.exit:1");
      await withPipedStdin("   \n", async () => {
        await expect(runCommand(["cloud", "antigravity", "key"], cloud)).rejects.toThrow("process.exit:1");
      });
      await withPipedStdin("x".repeat(4200), async () => {
        await expect(runCommand(["cloud", "antigravity", "complete", "sealedTicket=="], cloud)).rejects.toThrow("process.exit:1");
      });
      expect(bodies.length).toBe(beforeRejects);

      // Server `restart: true` reports failure and exits non-zero.
      completeRestart = true;
      await withPipedStdin("4/bad-code\n", () =>
        runCommand(["cloud", "antigravity", "complete", "sealedTicket=="], cloud),
      );
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;

      keyRestart = true;
      await withPipedStdin("bad-key\n", () =>
        runCommand(["cloud", "antigravity", "key", "--json"], cloud),
      );
      expect(process.exitCode).toBe(1);
      expect(JSON.parse(collectLogPayloads(vi.mocked(console.log)).at(-1)!)).toEqual({ restart: true });
    } finally {
      process.exitCode = undefined;
    }
  });

  it("room-cli machine retry-update resolves the machine and requests a retry", async () => {
    const retryUpdate = vi.fn(async () => ({ ok: true as const }));
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.retry-update.$post": retryUpdate,
    });

    await runCommand(["machine", "retry-update", "laptop"], register);

    expect(retryUpdate).toHaveBeenCalledOnce();
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Machine host-remote update retry requested",
    ]);
  });

  it("room-cli machine provider-cli install runs the action status offers", async () => {
    const install = vi.fn(async () =>
      Response.json({ type: "completed", provider: "pi", success: true, exitCode: 0, signal: null }),
    );
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () => ({
        pi: { installAction: { kind: "update" } },
      })),
      "v1.hosts.:id.provider-clis.install.$post": install,
    });

    await runCommand(
      ["machine", "provider-cli", "install", "laptop", "pi"],
      register,
    );

    expect(install).toHaveBeenCalledWith(
      expect.objectContaining({
        json: { provider: "pi", actionKind: "update" },
      }),
    );
  });

  it("fails a timed-out provider install unless the fallback succeeds", async () => {
    const provider = "acp-cursor";
    const events: HostProviderCliInstallEvent[] = [
      { type: "started", provider, command: "install" },
      { type: "error", provider, message: "Provider installation timed out." },
    ];
    const args = ["machine", "provider-cli", "install", "laptop", provider, "--action", "install"];
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.install.$post": vi.fn(async () =>
        new Response(events.map((event) => JSON.stringify(event)).join("\n")),
      ),
    });

    try {
      process.exitCode = 0;
      await runCommand([...args, "--json"], register);
      expect(JSON.parse(collectLogPayloads(vi.mocked(console.log))[0]!)).toEqual(events);
      expect(process.exitCode).toBe(1);

      events.push(
        { type: "started", provider, command: "fallback" },
        { type: "completed", provider, success: true, exitCode: 0, signal: null },
      );
      process.exitCode = 0;
      await runCommand(args, register);
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = undefined;
    }
  });

  it.each([
    ["suspend", "v1.hosts.:id.suspend.$post", "suspended"],
    ["resume", "v1.hosts.:id.resume.$post", "resumed"],
    ["retry-cleanup", "v1.hosts.:id.retry-cleanup.$post", "cleanup retried"],
  ] as const)(
    "room-cli machine %s resolves the machine and invokes the lifecycle action",
    async (command, route, message) => {
      const lifecycleAction = vi.fn(async () =>
        command === "retry-cleanup"
          ? { ok: true as const }
          : {
              ...hosts[1]!,
              lifecycle: {
                ...hosts[1]!.lifecycle,
                phase:
                  command === "suspend"
                    ? ("suspended" as const)
                    : ("active" as const),
              },
            },
      );
      stubServerApi({
        "v1.hosts.$get": vi.fn(async () => hosts),
        [route]: lifecycleAction,
      });

      await runCommand(["machine", command, "laptop"], register);

      expect(lifecycleAction).toHaveBeenCalledWith({
        param: { id: "host-remote" },
      });
      expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
        `Machine host-remote ${message}`,
      ]);
    },
  );

  it("polls the host phase before reporting lifecycle completion", async () => {
    vi.useFakeTimers();
    const suspend = vi.fn(async () => ({
      ...hosts[1]!,
      lifecycle: { ...hosts[1]!.lifecycle, phase: "suspending" as const },
    }));
    const get = vi.fn(async () => ({
      ...hosts[1]!,
      lifecycle: { ...hosts[1]!.lifecycle, phase: "suspended" as const },
    }));
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.$get": get,
      "v1.hosts.:id.suspend.$post": suspend,
    });

    const command = runCommand(["machine", "suspend", "laptop"], register);
    await vi.waitFor(() => expect(suspend).toHaveBeenCalledOnce());
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    await command;

    expect(get).toHaveBeenCalledWith({ param: { id: "host-remote" } });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Machine host-remote suspended",
    ]);
  });

  it("room-cli machine remove resolves and removes a provider machine", async () => {
    const remove = vi.fn(async () => ({ ok: true, removal: "removed" }));
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.$delete": remove,
    });

    await runCommand(["machine", "remove", "laptop", "--yes"], register);

    expect(remove).toHaveBeenCalledWith({ param: { id: "host-remote" } });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Machine host-remote removed",
    ]);
  });

  it("room-cli machine remove says when cleanup is still in progress", async () => {
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.$delete": vi.fn(async () => ({
        ok: true,
        removal: "pending",
        message: "Machine cleanup is still in progress.",
      })),
    });

    await runCommand(["machine", "remove", "laptop", "--yes"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Machine host-remote is being removed. Check progress with: room-cli machine list",
    ]);
  });
});

describe("machine selection", () => {
  it("resolves an ID before names", () => {
    expect(resolveMachineId(hosts, "host-primary")).toBe("host-primary");
  });

  it("resolves an unambiguous name", () => {
    expect(resolveMachineId(hosts, "laptop")).toBe("host-remote");
  });

  it("lists matching IDs for an ambiguous name", () => {
    expect(() =>
      resolveMachineId(
        [...hosts, { ...hosts[0], id: "host-other" }],
        "workstation",
      ),
    ).toThrow(
      "Machine name 'workstation' is ambiguous. Matches: workstation (host-primary), workstation (host-other).",
    );
  });

  it("lists available machines for an unknown selector", () => {
    expect(() => resolveMachineId(hosts, "desktop")).toThrow(
      "Machine 'desktop' was not found. Available machines: workstation (host-primary), laptop (host-remote).",
    );
    expect(() => resolveMachineId(hosts, "vps")).toThrow(
      "use VPS in the app's new-thread picker for now.",
    );
  });

  it("formats future clock skew as just now", () => {
    expect(formatMachineLastSeen(101, 100)).toBe("just now");
  });
});
