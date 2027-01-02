import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import {
  CALLER_PROOF_REQUIRED_CODE,
  CALLER_PROOF_REQUIRED_MESSAGE,
  LOOP_GRANT_ENV,
  LOOP_GRANT_HEADER,
} from "@cloudroom/config/caller-proof";
import { RESERVED_ROOM_CLI_COMMANDS } from "@cloudroom/domain/plugin-cli";

import { CLI_READ_TIMEOUT_MS, cliFetch } from "../client.js";
import {
  CORE_COMMAND_GROUPS,
  pluginProxyCandidate,
} from "../command-groups.js";
import {
  describeUnreachableServer,
  fetchPluginCliContributions,
  findPluginStatusForCommand,
  findPluginCliCommand,
  PLUGIN_CLI_HEADERS_TIMEOUT_MS,
  runPluginCliCommand,
  type PluginCliContributionEntry,
} from "../plugin-cli-proxy.js";

describe("pluginProxyCandidate", () => {
  const known = new Set(["thread", "plugin", "help"]);

  it("returns unknown command names", () => {
    expect(pluginProxyCandidate("linear", known)).toBe("linear");
  });

  it("proxies the builtin plugin commands the kernel no longer owns", () => {
    const names = new Set(CORE_COMMAND_GROUPS.map((group) => group.name));
    names.add("help");
    for (const moved of ["automation", "connect"]) {
      expect(RESERVED_ROOM_CLI_COMMANDS).not.toContain(moved);
      expect(pluginProxyCandidate(moved, names)).toBe(moved);
    }
  });

  it("never proxies flags, empty args, or core commands", () => {
    expect(pluginProxyCandidate(undefined, known)).toBeNull();
    expect(pluginProxyCandidate("", known)).toBeNull();
    expect(pluginProxyCandidate("--version", known)).toBeNull();
    expect(pluginProxyCandidate("-h", known)).toBeNull();
    expect(pluginProxyCandidate("thread", known)).toBeNull();
    expect(pluginProxyCandidate("help", known)).toBeNull();
  });
});

describe("fetchPluginCliContributions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("distinguishes an unreachable server from an old/invalid one", async () => {
    const thrown = new Error("ECONNREFUSED");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw thrown;
      }),
    );
    await expect(
      fetchPluginCliContributions("http://localhost"),
    ).resolves.toEqual({
      outcome: "unreachable",
      cause: thrown,
      attempts: 1,
      lastTimeoutMs: 2000,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("not found", { status: 404 })),
    );
    await expect(
      fetchPluginCliContributions("http://localhost"),
    ).resolves.toEqual({
      outcome: "invalid",
      detail: "did not return the plugin command list (HTTP 404)",
    });

    // A refused discovery says why, instead of "unknown command" (#1494).
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: CALLER_PROOF_REQUIRED_CODE,
              message: CALLER_PROOF_REQUIRED_MESSAGE,
            }),
            { status: 401 },
          ),
      ),
    );
    await expect(
      fetchPluginCliContributions("http://localhost"),
    ).resolves.toEqual({
      outcome: "invalid",
      detail: `did not return the plugin command list (HTTP 401 ${CALLER_PROOF_REQUIRED_CODE}): ${CALLER_PROOF_REQUIRED_MESSAGE}`,
    });
  });

  it("returns validated contribution entries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              cliCommands: [
                {
                  pluginId: "connect",
                  name: "connect",
                  summary: "s",
                  commands: [],
                },
                { bogus: true },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    const result = await fetchPluginCliContributions("http://localhost");
    expect(result).toEqual({
      outcome: "ok",
      contributions: [
        { pluginId: "connect", name: "connect", summary: "s", commands: [] },
      ],
    });
  });
});

describe("fetchPluginCliContributions retries", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const okResponse = () =>
    new Response(JSON.stringify({ cliCommands: [] }), { status: 200 });

  function timeoutError(): Error {
    return Object.assign(
      new Error("The operation was aborted due to timeout"),
      {
        name: "TimeoutError",
      },
    );
  }

  function connectError(code: string): Error {
    return new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ${code} 127.0.0.1:38886`), {
        code,
      }),
    });
  }

  function recordingSleep() {
    const slept: number[] = [];
    return {
      slept,
      sleep: async (ms: number) => {
        slept.push(ms);
      },
    };
  }

  it("recovers when a busy server answers on a later attempt", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(timeoutError())
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    await expect(
      fetchPluginCliContributions("http://localhost", 2000, { sleep }),
    ).resolves.toEqual({ outcome: "ok", contributions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([150]);
  });

  it("retries when the response body transport fails", async () => {
    const bodyFailedResponse = new Response("{}");
    vi.spyOn(bodyFailedResponse, "json").mockRejectedValue(
      connectError("UND_ERR_SOCKET"),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(bodyFailedResponse)
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    await expect(
      fetchPluginCliContributions("http://localhost", 2000, { sleep }),
    ).resolves.toEqual({ outcome: "ok", contributions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([150]);
  });

  it("does not retry malformed response JSON", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response("not json", {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    await expect(
      fetchPluginCliContributions("http://localhost", 2000, { sleep }),
    ).resolves.toEqual({
      outcome: "invalid",
      detail: "sent a malformed plugin command list",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(slept).toEqual([]);
  });

  it("widens the probe window on each retry before giving up", async () => {
    const fetchMock = vi.fn().mockRejectedValue(timeoutError());
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    const result = await fetchPluginCliContributions("http://localhost", 2000, {
      sleep,
    });
    // The last try waits as long as a core read (#1533).
    expect(result).toMatchObject({
      outcome: "unreachable",
      attempts: 3,
      lastTimeoutMs: CLI_READ_TIMEOUT_MS,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(slept).toEqual([150, 500]);
  });

  it("waits out its window when nothing is listening, then says so (#4495)", async () => {
    const fetchMock = vi.fn().mockRejectedValue(connectError("ECONNREFUSED"));
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    // cliFetch sends a refused request again; the 600 ms window ends that, and no wider window follows.
    const result = await fetchPluginCliContributions("http://localhost", 600, {
      sleep,
    });
    expect(result).toMatchObject({ outcome: "unreachable", attempts: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(slept).toEqual([]);
  });

  it("fails fast when the shell is sandboxed", async () => {
    for (const code of ["EPERM", "EACCES"]) {
      const fetchMock = vi.fn().mockRejectedValue(connectError(code));
      vi.stubGlobal("fetch", fetchMock);
      const { slept, sleep } = recordingSleep();

      const result = await fetchPluginCliContributions(
        "http://localhost",
        2000,
        { sleep },
      );
      expect(result).toMatchObject({ outcome: "unreachable", attempts: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(slept).toEqual([]);
    }
  });

  it("retries a gateway's 502/503/504, waiting up to 5 s of its Retry-After (#3506)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("bad gateway", { status: 502 }))
      .mockResolvedValueOnce(
        new Response("busy", { status: 503, headers: { "retry-after": "60" } }),
      )
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { slept, sleep } = recordingSleep();

    await expect(
      fetchPluginCliContributions("http://localhost", 2000, { sleep }),
    ).resolves.toEqual({ outcome: "ok", contributions: [] });
    expect(slept).toEqual([150, 5000]);
  });

  it("reports the gateway status once every try failed, and never retries an offline computer", async () => {
    const busy = vi.fn(async () => new Response("busy", { status: 503 }));
    vi.stubGlobal("fetch", busy);
    await expect(
      fetchPluginCliContributions("http://localhost", 2000, recordingSleep()),
    ).resolves.toEqual({
      outcome: "invalid",
      detail: "did not return the plugin command list (HTTP 503)",
    });
    expect(busy).toHaveBeenCalledTimes(3);

    const offline = vi.fn(
      async () =>
        new Response("offline", {
          status: 503,
          headers: { "x-room-tunnel-offline": "1" },
        }),
    );
    vi.stubGlobal("fetch", offline);
    await fetchPluginCliContributions(
      "http://localhost",
      2000,
      recordingSleep(),
    );
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it("retries a dropped socket", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(connectError("ECONNRESET"))
      .mockResolvedValueOnce(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    const { sleep } = recordingSleep();

    await expect(
      fetchPluginCliContributions("http://localhost", 2000, { sleep }),
    ).resolves.toEqual({ outcome: "ok", contributions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("lets a command outlast a restart that outlasts its first window (#4495)", async () => {
    // Refused past the 600 ms window, as `wake` was past 2 s; a fresh copy owns its refused window.
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(connectError("ECONNREFUSED"))
      .mockRejectedValueOnce(connectError("ECONNREFUSED"))
      .mockRejectedValueOnce(connectError("ECONNREFUSED"))
      .mockResolvedValue(okResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.resetModules();
    const fresh = await import("../plugin-cli-proxy.js");
    const { slept, sleep } = recordingSleep();

    await expect(
      fresh.fetchPluginCliContributions("http://localhost", 600, {
        sleep,
        waitOutRefusals: true,
      }),
    ).resolves.toEqual({ outcome: "ok", contributions: [] });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(slept).toEqual([150]);
  });
});

describe("cliFetch on a refused connection (#4495)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const url = "http://cloudroom.invalid/api/v1/system/version";
  const refused = () =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    });
  // A fresh copy: the refused window is the process's own.
  async function freshCliFetch() {
    vi.resetModules();
    return (await import("../client.js")).cliFetch;
  }

  it("sends again until a restarting server answers, for 5 s at most", async () => {
    vi.useFakeTimers();
    const cliFetch = await freshCliFetch();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(refused())
      .mockRejectedValueOnce(refused())
      .mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const answered = cliFetch(url);
    await vi.advanceTimersByTimeAsync(750);
    expect((await answered).ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // The answer reset the window: a server that stays down gets a new one.
    fetchMock.mockReset().mockRejectedValue(refused());
    const failed = cliFetch(url).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await failed).toMatchObject({ message: "fetch failed" });
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it.runIf(process.platform === "linux")(
    "fails at once inside Claude Code's Linux sandbox, which refuses every connection",
    async () => {
      vi.stubEnv("SANDBOX_RUNTIME", "1");
      const cliFetch = await freshCliFetch();
      const fetchMock = vi.fn().mockRejectedValue(refused());
      vi.stubGlobal("fetch", fetchMock);
      await expect(cliFetch(url)).rejects.toThrow("fetch failed");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("never sends a body it can't replay again", async () => {
    const cliFetch = await freshCliFetch();
    const fetchMock = vi.fn().mockRejectedValue(refused());
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      cliFetch(url, {
        method: "POST",
        body: new ReadableStream(),
        duplex: "half",
      } as RequestInit),
    ).rejects.toThrow("fetch failed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("describeUnreachableServer", () => {
  const url = "http://127.0.0.1:38886";

  function fetchFailed(code: string): Error {
    return new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ${code} 127.0.0.1:38886`), {
        code,
      }),
    });
  }

  function aggregateFetchFailed(codes: string[]): Error {
    const errors = codes.map((code, index) =>
      Object.assign(new Error(`connect ${code} address-${index + 1}:38886`), {
        code,
      }),
    );
    return new TypeError("fetch failed", {
      cause: Object.assign(new AggregateError(errors), {
        code: errors[0]?.code,
      }),
    });
  }

  it("says room is not running only on ECONNREFUSED", () => {
    expect(describeUnreachableServer(url, fetchFailed("ECONNREFUSED"))).toBe(
      `Cloudroom is not running at ${url} — open the Cloudroom app, then re-run this command.`,
    );
  });

  it("requires every aggregate connection attempt to be refused", () => {
    expect(
      describeUnreachableServer(
        url,
        aggregateFetchFailed(["ECONNREFUSED", "ECONNREFUSED"]),
      ),
    ).toBe(
      `Cloudroom is not running at ${url} — open the Cloudroom app, then re-run this command.`,
    );

    const mixedMessage = describeUnreachableServer(
      url,
      aggregateFetchFailed(["ECONNREFUSED", "EPERM"]),
    );
    expect(mixedMessage).toContain(`Cannot reach Cloudroom at ${url}: EPERM`);
    expect(mixedMessage).toContain("Cloudroom may still be running");
    expect(mixedMessage).not.toContain("not running at");
  });

  it("reports a blocked connection without declaring Cloudroom down", () => {
    for (const code of ["EPERM", "EACCES"]) {
      const message = describeUnreachableServer(url, fetchFailed(code));
      expect(message).toContain(`Cannot reach Cloudroom at ${url}: ${code}`);
      expect(message).toContain("Cloudroom may still be running");
      expect(message).not.toContain("not running at");
    }
  });

  it("reports a timeout with the probe window", () => {
    const timeout = Object.assign(new Error("The operation timed out"), {
      name: "TimeoutError",
    });
    const message = describeUnreachableServer(url, timeout, 2000);
    expect(message).toContain(`Cloudroom did not respond at ${url} within 2000ms`);
    expect(message).toContain("it may be busy or temporarily unreachable");
    expect(message).not.toContain("not running at");
    expect(message).not.toContain("Cloudroom is running");
    expect(message).toContain("re-run it");
  });

  it("names the attempt count once the probe was retried", () => {
    const timeout = Object.assign(new Error("The operation timed out"), {
      name: "TimeoutError",
    });
    const message = describeUnreachableServer(url, timeout, 4000, 3);
    expect(message).toContain("after 3 attempts (last window 4000ms)");
    expect(message).not.toContain("not running at");
  });

  it("falls back to the unwrapped cause chain", () => {
    const err = new TypeError("fetch failed", {
      cause: new Error("getaddrinfo ENOTFOUND example.invalid"),
    });
    expect(describeUnreachableServer(url, err)).toBe(
      `Cannot reach Cloudroom at ${url}: fetch failed: getaddrinfo ENOTFOUND example.invalid`,
    );
  });
});

describe("findPluginStatusForCommand", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("matches an installed-but-disabled plugin by id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              plugins: [
                { id: "automations", enabled: true },
                { id: "connect", enabled: false },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(
      findPluginStatusForCommand("http://localhost", "connect"),
    ).resolves.toMatchObject({ id: "connect", status: "disabled" });
    await expect(
      findPluginStatusForCommand("http://localhost", "automations"),
    ).resolves.toMatchObject({ status: "running" });
    await expect(
      findPluginStatusForCommand("http://localhost", "linear"),
    ).resolves.toBeNull();
  });

  it("matches a disabled plugin by runtime status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              plugins: [
                {
                  id: "automations",
                  enabled: true,
                  status: "disabled",
                  statusDetail: "plugin failed to load",
                },
              ],
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(
      findPluginStatusForCommand("http://localhost", "automations"),
    ).resolves.toMatchObject({ id: "automations", status: "disabled" });
  });

  it("maps a command to its plugin's status (#1930)", async () => {
    let status = "starting";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              plugins: [{ id: "automations", enabled: true, status }],
            }),
            { status: 200 },
          ),
      ),
    );
    await expect(
      findPluginStatusForCommand("http://localhost", "loop"),
    ).resolves.toEqual({ id: "automations", status: "starting", detail: null });
    status = "running";
    await expect(
      findPluginStatusForCommand("http://localhost", "loop"),
    ).resolves.toMatchObject({ status: "running" });
  });

  it("returns null on any fetch failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    );
    await expect(
      findPluginStatusForCommand("http://localhost", "connect"),
    ).resolves.toBeNull();
  });
});

describe("findPluginCliCommand", () => {
  const contributions: PluginCliContributionEntry[] = [
    { pluginId: "linear", name: "linear", summary: "Linear", commands: [] },
    { pluginId: "acme", name: "acme-tools", summary: "Acme", commands: [] },
  ];

  it("matches on the registered command name, not the plugin id", () => {
    expect(findPluginCliCommand(contributions, "acme-tools")?.pluginId).toBe(
      "acme",
    );
    expect(findPluginCliCommand(contributions, "acme")).toBeUndefined();
    expect(findPluginCliCommand(contributions, "linear")?.pluginId).toBe(
      "linear",
    );
  });

  it.each([
    ["loop", "loop"],
    ["loop", "automation"],
    ["automation", "loop"],
    ["automation", "automation"],
  ])("routes %s to a server contributing %s", (typed, contributed) => {
    const entries = [
      { pluginId: "automations", name: contributed, summary: "", commands: [] },
    ];
    expect(findPluginCliCommand(entries, typed)?.pluginId).toBe("automations");
  });
});

describe("runPluginCliCommand", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("sends its thread's loop grant only to this computer's Cloudroom, with a loop report or its own archive (#5023)", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thr_a");
    vi.stubEnv(LOOP_GRANT_ENV, "grant-a");
    const fetchMock = vi.fn(async (url: unknown) =>
      String(url).endsWith("/cli")
        ? Response.json({ exitCode: 0 })
        : new Response("{}", { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const sent = async (send: () => Promise<unknown>) => {
      fetchMock.mockClear();
      await send();
      const [, init] = fetchMock.mock.calls.at(-1) as unknown as [
        unknown,
        RequestInit?,
      ];
      return new Headers(init?.headers).get(LOOP_GRANT_HEADER);
    };
    const sink = new Writable({ write: (_chunk, _enc, cb) => cb() });
    const report =
      (baseUrl: string, argv = ["report", "--outcome", "done"]) =>
      () =>
        runPluginCliCommand(baseUrl, "automations", argv, {
          stdout: sink,
          stderr: sink,
        });
    const post = (path: string) => () =>
      cliFetch(`http://127.0.0.1:9${path}`, { method: "POST" });

    expect(await sent(report("http://127.0.0.1:9"))).toBe("grant-a");
    expect(await sent(post("/api/v1/threads/thr_a/archive-all"))).toBe(
      "grant-a",
    );
    expect(await sent(report("http://cloudroom.invalid"))).toBeNull();
    for (const argv of [["runs", "loop_1"], ["wake", "15m"], ["list"]])
      expect(await sent(report("http://127.0.0.1:9", argv))).toBeNull();
    expect(await sent(post("/api/v1/threads/thr_b/archive-all"))).toBeNull();
    expect(await sent(post("/api/v1/threads"))).toBeNull();
  });

  it("says a wake may already exist when a gateway loses its answer (#3414)", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown) =>
        new Response("<html>504</html>", { status: 504 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["wake", "5m", "hi"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).toContain(
      "may already exist. Check room-cli wake list before",
    );
    // A wake is never sent twice, so a lost answer can't create a second one (#3506).
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/cli")),
    ).toHaveLength(1);
  });

  it("does not say a wake may exist when the request was refused, and shows the reason", async () => {
    // Connect answers a machine credential on a route it does not allow with this text and a 403.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (_url: unknown) =>
          new Response("Machine not authorized\n", { status: 403 }),
      ),
    );
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["wake", "5m", "hi"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).not.toContain("may already exist");
    expect(err).toBe("Machine not authorized (HTTP 403)\n");
  });

  it("keeps a refusal's HTML page out of the terminal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (_url: unknown) =>
          new Response("<html><body>Forbidden</body></html>", { status: 403 }),
      ),
    );
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["wake", "5m", "hi"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).toBe(
      "Unexpected response from the plugin CLI endpoint (HTTP 403)\n",
    );
  });

  it("prints a long refusal as one line, without control characters, cut at 200 characters", async () => {
    // The 200th character is an emoji, which a cut by UTF-16 units would split in half.
    const body = `Denied\n\u001b[31mby relay\u001b[0m\r\n${"x".repeat(175)}\u{1F600}and more`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: unknown) => new Response(body, { status: 403 })),
    );
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["wake", "5m", "hi"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).not.toContain("\u001b");
    expect(err.split("\n")).toHaveLength(2);
    expect(err).toBe(
      `Denied [31mby relay [0m ${"x".repeat(175)}\u{1F600} (HTTP 403)\n`,
    );
  });

  it("still says a wake may exist when a 200 answer cannot be read", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (_url: unknown) => new Response('{"exitCode":', { status: 200 }),
      ),
    );
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["wake", "5m", "hi"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).toBe(
      "Unexpected response from the plugin CLI endpoint (HTTP 200)\nThe wake event may already exist. Check room-cli wake list before you send it again.\n",
    );
  });

  it("asks a read-only command again after a dropped socket or a gateway's 504 (#3506)", async () => {
    const answers = [
      () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
          }),
        ),
      () => Promise.resolve(new Response("<html>504</html>", { status: 504 })),
      () => Promise.resolve(Response.json({ exitCode: 0, stdout: "loops\n" })),
    ];
    const fetchMock = vi.fn(async (url: unknown) =>
      String(url).endsWith("/cli")
        ? answers.shift()!()
        : new Response("{}", { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let out = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((out += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["list", "--project", "p"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(0);
    expect(out).toBe("loops\n");
    expect(answers).toHaveLength(0);
  });

  it("never retries Connect's own deadline 504: the list still runs on the computer (#3506)", async () => {
    const fetchMock = vi.fn(
      async (_url: unknown) =>
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
          headers: { "x-cloudroom-tunnel-error": "1" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    let err = "";
    const sink = new Writable({
      write: (chunk, _enc, cb) => ((err += chunk.toString()), cb()),
    });
    expect(
      await runPluginCliCommand(
        "http://x",
        "automations",
        ["list", "--project", "p"],
        { stdout: sink, stderr: sink },
      ),
    ).toBe(1);
    expect(err).toBe(
      "Unexpected response from the plugin CLI endpoint (HTTP 504)\n",
    );
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/cli")),
    ).toHaveLength(1);
  });

  it("waits for output larger than 64 KiB to flush before returning", async () => {
    const stdout = "x".repeat(1024 * 1024);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ exitCode: 0, stdout, stderr: "warning" }),
            { status: 200 },
          ),
      ),
    );
    const writes: Array<{ channel: "stdout" | "stderr"; value: string }> = [];
    let pendingWrites = 0;
    const outputStream = (channel: "stdout" | "stderr") =>
      new Writable({
        write(chunk, _encoding, callback) {
          const value = chunk.toString();
          pendingWrites += 1;
          setTimeout(() => {
            writes.push({ channel, value });
            pendingWrites -= 1;
            callback();
          }, 0);
        },
      });

    const exitCode = await runPluginCliCommand(
      "http://localhost",
      "fixture",
      [],
      { stdout: outputStream("stdout"), stderr: outputStream("stderr") },
    );

    expect(exitCode).toBe(0);
    expect(pendingWrites).toBe(0);
    expect(writes).toEqual([
      { channel: "stdout", value: `${stdout}\n` },
      { channel: "stderr", value: "warning\n" },
    ]);
  });

  it.each(["stdout", "stderr"] as const)(
    "handles %s write errors without leaking listeners or masking failures",
    async (channel) => {
      for (const code of ["EPIPE", "ENOSPC", undefined]) {
        const error = Object.assign(new Error(`write ${code ?? "failed"}`), {
          code,
        });
        vi.stubGlobal(
          "fetch",
          vi.fn(
            async () =>
              new Response(
                JSON.stringify({ exitCode: 7, [channel]: "output" }),
              ),
          ),
        );
        let callbackCompleted = false;
        const stream = new Writable({
          write(_chunk, _encoding, callback) {
            setImmediate(() => {
              callback(error);
              callbackCompleted = true;
            });
          },
        });
        const observed: Error[] = [];
        const observer = (error: Error) => {
          observed.push(error);
        };
        stream.on("error", observer);
        const result = runPluginCliCommand("http://localhost", "fixture", [], {
          stdout: stream,
          stderr: stream,
        });
        if (code === "EPIPE") await expect(result).resolves.toBe(7);
        else await expect(result).rejects.toBe(error);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(callbackCompleted).toBe(true);
        expect(observed).toEqual([error]);
        expect(stream.listeners("error")).toEqual([observer]);
        stream.off("error", observer);
      }
    },
  );

  it("observes a real Writable's paired EPIPE event without an existing listener", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ exitCode: 0, stdout: "output" })),
      ),
    );
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    await expect(
      runPluginCliCommand("http://localhost", "fixture", [], {
        stdout: stream,
        stderr: stream,
      }),
    ).resolves.toBe(0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stream.listenerCount("error")).toBe(0);
  });

  it("keeps the error listener until delayed destruction finishes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ exitCode: 0, stdout: "output", stderr: "output" }),
          ),
      ),
    );
    let finishDestroy: ((error: Error | null) => void) | undefined;
    const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        callback(error);
      },
      destroy(_error, callback) {
        finishDestroy = callback;
      },
    });
    let settled = false;
    const result = runPluginCliCommand("http://localhost", "fixture", [], {
      stdout: stream,
      stderr: stream,
    }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(finishDestroy).toBeDefined());
    expect(settled).toBe(false);
    expect(stream.listenerCount("error")).toBe(1);
    finishDestroy!(error);
    await expect(result).resolves.toBe(0);
    expect(stream.listenerCount("error")).toBe(0);
    expect(stream.listenerCount("close")).toBe(0);
  });

  it("removes listeners after repeated successful writes and still flushes stderr after EPIPE", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              exitCode: 0,
              stdout: "output",
              stderr: "warning",
            }),
          ),
      ),
    );
    const writes: string[] = [];
    const healthy = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString());
        callback();
      },
    });
    const broken = new Writable({
      write(_chunk, _encoding, callback) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      },
    });
    for (let i = 0; i < 12; i += 1) {
      await expect(
        runPluginCliCommand("http://localhost", "fixture", [], {
          stdout: i === 0 ? broken : healthy,
          stderr: healthy,
        }),
      ).resolves.toBe(0);
      expect(healthy.listenerCount("error")).toBe(0);
      expect(healthy.listenerCount("close")).toBe(0);
    }
    expect(writes).toEqual([
      "warning\n",
      ...Array.from({ length: 11 }, () => ["output\n", "warning\n"]).flat(),
    ]);
  });

  it("rejects synchronous write failures without leaving listeners", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ exitCode: 0, stdout: "output" })),
      ),
    );
    const error = new Error("synchronous write failed");
    const stream = new Writable({
      write() {
        throw error;
      },
    });
    await expect(
      runPluginCliCommand("http://localhost", "fixture", [], {
        stdout: stream,
        stderr: stream,
      }),
    ).rejects.toBe(error);
    expect(stream.listenerCount("error")).toBe(0);
    expect(stream.listenerCount("close")).toBe(0);
    stream.destroy();
  });

  it("rejects a stream closed while output is pending", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ exitCode: 0, stdout: "output" })),
      ),
    );
    const stream = new Writable({
      write(_chunk, _encoding, callback) {
        this.destroy();
        callback(new Error("write interrupted"));
      },
    });
    await expect(
      runPluginCliCommand("http://localhost", "fixture", [], {
        stdout: stream,
        stderr: stream,
      }),
    ).rejects.toThrow("write interrupted");
    expect(stream.listenerCount("error")).toBe(0);
    expect(stream.listenerCount("close")).toBe(0);
  });

  it("prints the API's refusal message and code, not a bare HTTP status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              code: CALLER_PROOF_REQUIRED_CODE,
              message: CALLER_PROOF_REQUIRED_MESSAGE,
            }),
            { status: 401 },
          ),
      ),
    );
    const writes: Array<{ channel: string; value: string }> = [];
    const output = (channel: string) =>
      new Writable({
        write(chunk, _encoding, callback) {
          writes.push({ channel, value: chunk.toString() });
          callback();
        },
      });

    await expect(
      runPluginCliCommand("http://localhost", "loops", ["report"], {
        stdout: output("stdout"),
        stderr: output("stderr"),
      }),
    ).resolves.toBe(1);
    expect(writes).toEqual([
      {
        channel: "stderr",
        value: `${CALLER_PROOF_REQUIRED_MESSAGE} (HTTP 401 ${CALLER_PROOF_REQUIRED_CODE})\n`,
      },
    ]);
  });

  it("materializes an arbitrary stdin flag only in the proxied request", async () => {
    const requests: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, init: RequestInit | undefined) => {
        const parsed = JSON.parse(String(init?.body)) as { argv: string[] };
        requests.push(parsed.argv);
        return new Response(JSON.stringify({ exitCode: 0 }), { status: 200 });
      }),
    );
    const writes: string[] = [];
    const output = new Writable({
      write(chunk, _encoding, callback) {
        writes.push(chunk.toString());
        callback();
      },
    });
    const input = {
      isTTY: false,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("opaque-credential\n");
      },
    };
    const argv = ["deploy", "--credential-stdin", "--format", "json"];

    await expect(
      runPluginCliCommand(
        "http://localhost",
        "fixture",
        argv,
        { stdout: output, stderr: output },
        input,
      ),
    ).resolves.toBe(0);
    expect(argv).toEqual(["deploy", "--credential-stdin", "--format", "json"]);
    expect(requests).toEqual([
      ["deploy", "--credential", "opaque-credential", "--format", "json"],
    ]);
    expect(writes).toEqual([]);

    // Tasks renders its own help: a help request passes through untouched and never reads stdin (#5886).
    const unread = {
      isTTY: false,
      [Symbol.asyncIterator]: () => {
        throw new Error("stdin was read");
      },
    };
    for (const help of ["--help", "-h"]) {
      const tasksArgv = ["comment", "TST-1", "--body-stdin", "--author-stdin", help];
      await expect(
        runPluginCliCommand("http://localhost", "tasks", tasksArgv, { stdout: output, stderr: output }, unread),
      ).resolves.toBe(0);
      expect(requests.at(-1)).toEqual(tasksArgv);
    }
    const piped = {
      isTTY: false,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from("--help\n");
      },
    };
    await expect(
      runPluginCliCommand("http://localhost", "tasks", ["comment", "TST-1", "--body-stdin"], { stdout: output, stderr: output }, piped),
    ).resolves.toBe(0);
    expect(requests.at(-1)).toEqual(["comment", "TST-1", "--body=--help"]);
    expect(writes).toEqual([]);
  });

  it("outlives the global fetch headers timeout while a plugin command waits on a human", async () => {
    const RESPONSE_DELAY_MS = 1500;
    const server: Server = createServer((request, response) => {
      setTimeout(() => {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            exitCode: 0,
            stdout: `${request.method} ${request.url}`,
          }),
        );
      }, RESPONSE_DELAY_MS);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const previousDispatcher = getGlobalDispatcher();
    setGlobalDispatcher(new Agent({ headersTimeout: 200 }));
    try {
      await expect(
        fetch(`${baseUrl}/api/v1/plugins/secrets/cli`, { method: "POST" }),
      ).rejects.toMatchObject({
        message: "fetch failed",
        cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
      });

      const writes: string[] = [];
      const stream = new Writable({
        write(chunk, _encoding, callback) {
          writes.push(chunk.toString());
          callback();
        },
      });
      const exitCode = await runPluginCliCommand(
        baseUrl,
        "secrets",
        ["request", "--purpose", "Testing the transport \u2014 an em dash"],
        { stdout: stream, stderr: stream },
      );

      expect(exitCode).toBe(0);
      expect(writes).toEqual(["POST /api/v1/plugins/secrets/cli\n"]);
      expect(PLUGIN_CLI_HEADERS_TIMEOUT_MS).toBeGreaterThan(60 * 60 * 1000);
      expect(PLUGIN_CLI_HEADERS_TIMEOUT_MS).toBeLessThanOrEqual(
        2 * 60 * 60 * 1000,
      );
    } finally {
      setGlobalDispatcher(previousDispatcher);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
