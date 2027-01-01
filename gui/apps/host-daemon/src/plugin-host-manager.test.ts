import { createHash, randomUUID } from "node:crypto";
import fs, {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { HostDaemonOnlineRpcCommand } from "@cloudroom/host-daemon-contract";
import type { WatchPathRootArgs } from "@cloudroom/host-watcher";
import { sanitizeInheritedChildProcessEnv } from "@cloudroom/process-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureCachedPluginHostArtifact } from "./plugin-host-artifact-cache.js";
import { PluginHostManager } from "./plugin-host-manager.js";
import * as safeFs from "./safe-fs-remove.js";
import { ServerResponseError } from "./server-client.js";

type PluginCall = Extract<
  HostDaemonOnlineRpcCommand,
  { type: "plugin.host.call" }
>;

const artifactSource = Buffer.from(`
const anySchema = { "~standard": { validate(value) { return { value }; } } };
const stringSchema = { "~standard": { validate(value) { return typeof value === "string" ? { value } : { issues: [{ message: "expected string" }] }; } } };
let lastPaths;
let retainedLease;
let hangOnDispose = false;
export default {
  experimental_apiVersion: 1,
  contract: {
    environment: { input: anySchema, output: anySchema },
    secretProbe: { input: anySchema, output: anySchema },
    echo: { input: anySchema, output: anySchema },
    wait: { input: anySchema, output: anySchema },
    crash: { input: anySchema, output: anySchema },
    stringEcho: { input: stringSchema, output: stringSchema },
    invalidOutput: { input: anySchema, output: stringSchema },
    large: { input: anySchema, output: anySchema },
    pathsAndSignal: { input: anySchema, output: anySchema },
    watch: { input: anySchema, output: anySchema },
    retain: { input: anySchema, output: anySchema },
    hangDispose: { input: anySchema, output: anySchema },
  },
  experimental_signals: { changed: { payload: anySchema } },
  handlers: {
    async secretProbe(input, context) {
      const secret = process.env.TEST_SECRET ?? null;
      if (input.chunks) {
        for (const chunk of input.chunks) {
          await new Promise((resolve) => process.stderr.write(Buffer.from(chunk), resolve));
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      if (input.fail) throw new Error(secret);
      const payload = { type: secret, true: true, ok: true, nested: [{ text: secret }] };
      await context.experimental_emitSignal("changed", payload);
      return payload;
    },
    async environment(input, context) {
      const before = process.env.GATE_VALUE;
      if (input.id) await context.experimental_emitSignal("changed", { id: input.id, pid: process.pid });
      await new Promise((resolve) => {
        if (input.hang) return;
        const finish = () => {
          clearTimeout(timer);
          context.signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, input.delay ?? 0);
        context.signal.addEventListener("abort", finish, { once: true });
        if (context.signal.aborted) finish();
      });
      return { before: before ?? null, after: process.env.GATE_VALUE ?? null, token: process.env.GH_TOKEN ?? null };
    },
    echo(input) { return { input, pid: process.pid }; },
    wait(_input, context) {
      return new Promise((resolve) => {
        context.signal.addEventListener("abort", () => resolve({ aborted: true }), { once: true });
      });
    },
    crash() { process.exit(17); },
    stringEcho(input) { return input; },
    invalidOutput() { return { nope: true }; },
    large() { return "x".repeat(8 * 1024 * 1024); },
    async pathsAndSignal(_input, context) {
      lastPaths = context.experimental_paths;
      await context.experimental_emitSignal("changed", { reason: "test" });
      return context.experimental_paths;
    },
    async watch(input, context) {
      await context.experimental_watch(
        {
          rootPath: input.rootPath,
          ignoredPaths: [],
          debounceMs: 10,
          maxWaitMs: 100,
        },
        async (event) => {
          await context.experimental_emitSignal("changed", event);
          if (input.listenerDelayMs) {
            await new Promise((resolve) => setTimeout(resolve, input.listenerDelayMs));
          }
        },
      );
      return { watching: true };
    },
    async retain(input, context) {
      if (input.enabled) {
        retainedLease ??= context.experimental_retainWorker();
      } else {
        await retainedLease?.dispose();
        retainedLease = undefined;
      }
      return { retained: retainedLease !== undefined, pid: process.pid };
    },
    hangDispose() {
      hangOnDispose = true;
      return { enabled: true };
    },
  },
  async dispose() {
    if (hangOnDispose) await new Promise(() => {});
    await retainedLease?.dispose();
    retainedLease = undefined;
    if (lastPaths) {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(lastPaths.dataDir + "/disposed", "yes");
    }
  },
};
`);

function callCommand(overrides: Partial<PluginCall> = {}): PluginCall {
  return {
    type: "plugin.host.call",
    contributedEnv: [],
    pluginId: "fixture",
    generation: "generation-1",
    artifact: {
      digest: createHash("sha256").update(artifactSource).digest("hex"),
      byteLength: artifactSource.byteLength,
    },
    callId: randomUUID(),
    method: "echo",
    input: { value: "hello" },
    timeoutMs: 10_000,
    ...overrides,
  };
}

describe("PluginHostManager", () => {
  const tempDirs: string[] = [];
  const managers: PluginHostManager[] = [];

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function createManager(
    overrides: Partial<ConstructorParameters<typeof PluginHostManager>[0]> = {},
  ): Promise<PluginHostManager> {
    return (await createManagerFixture(overrides)).manager;
  }

  async function createManagerFixture(
    overrides: Partial<ConstructorParameters<typeof PluginHostManager>[0]> = {},
  ): Promise<{ dataDir: string; manager: PluginHostManager }> {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-plugin-host-test-"));
    tempDirs.push(dataDir);
    const manager = new PluginHostManager({
      dataDir,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
      fetchArtifact: vi.fn(async () => artifactSource),
      ...overrides,
    });
    managers.push(manager);
    return { dataDir, manager };
  }

  it("verifies, caches, and reuses one worker for an artifact generation", async () => {
    const fetchArtifact = vi.fn(async () => artifactSource);
    const manager = await createManager({ fetchArtifact });

    const [first, second] = await Promise.all([
      manager.call(callCommand()),
      manager.call(callCommand()),
    ]);

    expect(first.output).toMatchObject({ input: { value: "hello" } });
    expect(Reflect.get(Object(first.output), "pid")).toBe(
      Reflect.get(Object(second.output), "pid"),
    );
    expect(fetchArtifact).toHaveBeenCalledOnce();
  });

  it("scopes setup env, rotates while idle, and returns worker output as-is", async () => {
    const manager = await createManager({
      shellEnv: () => ({ npm_config_user_agent: "test" }),
    });
    const contribution = (value: string) => [
      {
        name: "GATE_VALUE",
        value,
        reason: "Gate",
        source: { core: "machine-environment" as const },
      },
      {
        name: "GH_TOKEN",
        value: 'worker-secret\nwith"quotes',
        reason: "Git",
        source: { core: "machine-git" as const },
      },
    ];
    const [first, rotated] = [
      await manager.call(
        callCommand({
          method: "environment",
          input: { delay: 100 },
          contributedEnv: contribution("first"),
        }),
      ),
      await manager.call(
        callCommand({
          method: "environment",
          input: {},
          contributedEnv: contribution("rotated"),
        }),
      ),
    ];
    expect(first.output).toEqual({
      before: "first",
      after: "first",
      token: 'worker-secret\nwith"quotes',
    });
    expect(rotated.output).toEqual({
      before: "rotated",
      after: "rotated",
      token: 'worker-secret\nwith"quotes',
    });
    expect(
      (await manager.call(callCommand({ method: "environment", input: {} })))
        .output,
    ).toEqual({ before: null, after: null, token: null });
  });

  describe("environment reuse across active calls", () => {
    async function fixture() {
      const onSignal = vi.fn();
      const onWorkerExit = vi.fn();
      const manager = await createManager({
        shellEnv: () => ({ GATE_VALUE: "base" }),
        onSignal,
        onWorkerExit,
      });
      const command = (id: string, value: string, delay = 0) =>
        callCommand({
          callId: id,
          method: "environment",
          input: { id, delay },
          timeoutMs: 15_000,
          contributedEnv: [
            {
              name: "GATE_VALUE",
              value,
              reason: "test",
              source: { core: "machine-environment" },
            },
          ],
        });
      const cancel = (callId: string) =>
        manager.cancel({
          type: "plugin.host.cancel",
          pluginId: "fixture",
          generation: "generation-1",
          callId,
        });
      const started = (id: string) =>
        expect.objectContaining({
          payload: expect.objectContaining({ id }),
        });
      const waitForStart = (id: string) =>
        vi.waitFor(() => expect(onSignal).toHaveBeenCalledWith(started(id)));
      return {
        manager,
        command,
        cancel,
        started,
        waitForStart,
        onSignal,
        onWorkerExit,
      };
    }

    it.each(["cancel", "deadline", "same-value"])(
      "preserves a long running call and its PID after %s",
      async (mode) => {
        const {
          manager,
          command,
          cancel,
          started,
          waitForStart,
          onSignal,
          onWorkerExit,
        } = await fixture();
        const initial = await manager.call(callCommand());
        const running = Promise.allSettled([
          manager.call(command("a", "first", 6500)),
        ]);
        await waitForStart("a");
        const b = command(
          "b",
          mode === "same-value" ? "first" : "second",
          10_000,
        );
        const cancelled = manager
          .call({
            ...b,
            timeoutMs: mode === "deadline" ? 200 : b.timeoutMs,
          })
          .catch((error: unknown) => error);
        await waitForStart("b");
        if (mode !== "deadline") {
          expect(cancel("b")).toEqual({ cancelled: true });
          cancel("b");
        }
        const error = await cancelled;
        if (mode === "deadline")
          expect(error).toMatchObject({
            message: expect.stringMatching(/deadline/u),
          });
        else expect(error).toMatchObject({ name: "AbortError" });
        expect(await running).toMatchObject([
          {
            status: "fulfilled",
            value: { output: { before: "first", after: "first" } },
          },
        ]);
        expect(onSignal).toHaveBeenCalledWith(started("b"));
        expect(
          (await manager.call(command("c", "third"))).output,
        ).toMatchObject({ before: "third", after: "third" });
        expect(
          (
            await manager.call(
              callCommand({ method: "environment", input: {} }),
            )
          ).output,
        ).toMatchObject({ before: "base", after: "base" });
        expect((await manager.call(callCommand())).output).toEqual(
          initial.output,
        );
        expect(onWorkerExit).not.toHaveBeenCalled();
      },
    );

    it("keeps the first values until every overlapping call finishes", async () => {
      const { manager, command, cancel, waitForStart } = await fixture();
      const a = manager
        .call(command("a", "first", 10_000))
        .catch((error: unknown) => error);
      await waitForStart("a");
      const b = manager
        .call(command("b", "second", 10_000))
        .catch((error: unknown) => error);
      await waitForStart("b");
      cancel("a");
      await expect(a).resolves.toMatchObject({ name: "AbortError" });
      await expect(manager.call(command("c", "third"))).resolves.toMatchObject({
        output: { before: "first", after: "first" },
      });
      cancel("b");
      await expect(b).resolves.toMatchObject({ name: "AbortError" });
      await expect(manager.call(command("d", "fourth"))).resolves.toMatchObject(
        {
          output: { before: "fourth", after: "fourth" },
        },
      );
    });

    it("disposes with overlapping calls and starts a fresh generation", async () => {
      const { manager, command, waitForStart } = await fixture();
      const a = manager
        .call(command("a", "first", 10_000))
        .catch((error: unknown) => error);
      await waitForStart("a");
      const b = manager
        .call(command("b", "second", 10_000))
        .catch((error: unknown) => error);
      await waitForStart("b");
      await manager.dispose({
        type: "plugin.host.dispose",
        pluginId: "fixture",
        generation: "generation-1",
      });
      expect(await a).toBeInstanceOf(Error);
      expect(await b).toBeInstanceOf(Error);
      await expect(
        manager.call({ ...command("c", "third"), generation: "generation-2" }),
      ).resolves.toMatchObject({ output: { before: "third", after: "third" } });
    });

    it("still force-kills a started handler that ignores cancellation", async () => {
      const { manager, command, cancel, waitForStart, onWorkerExit } =
        await fixture();
      const initial = await manager.call(callCommand());
      const hung = manager
        .call({
          ...command("hung", "first"),
          input: { id: "hung", hang: true },
        })
        .catch((error: unknown) => error);
      await waitForStart("hung");
      cancel("hung");
      await expect(hung).resolves.toMatchObject({ name: "AbortError" });
      expect(onWorkerExit).toHaveBeenCalledOnce();
      expect((await manager.call(callCommand())).output).not.toEqual(
        initial.output,
      );
    });
  });

  it.each(["type", "true", "changed"])(
    "preserves worker RPC structure and identifiers when the secret is %s",
    async (secret) => {
      const onSignal = vi.fn();
      const manager = await createManager({ onSignal });
      const command = callCommand({
        callId: secret,
        method: "secretProbe",
        input: {},
        contributedEnv: [
          {
            name: "TEST_SECRET",
            value: secret,
            reason: "Probe",
            source: { core: "machine-environment" },
          },
        ],
      });
      const payload = {
        type: secret,
        true: true,
        ok: true,
        nested: [{ text: secret }],
      };
      expect(await manager.call(command)).toEqual({ output: payload });
      expect(onSignal).toHaveBeenCalledWith({
        pluginId: "fixture",
        generation: "generation-1",
        signal: "changed",
        payload,
      });
      await expect(
        manager.call({ ...command, input: { fail: true } }),
      ).rejects.toThrow(secret);
    },
  );

  it.each([
    "first-line\nsecond-line",
    "first-line\r\nsecond-line",
    "π-first\nsecond-line",
  ])("frames worker stderr as-is across byte chunks: %j", async (secret) => {
    const warn = vi.fn();
    const manager = await createManager({
      logger: { debug: vi.fn(), info: vi.fn(), warn },
    });
    const command = callCommand({
      method: "secretProbe",
      input: {},
      contributedEnv: [
        {
          name: "TEST_SECRET",
          value: secret,
          reason: "Probe",
          source: { core: "machine-environment" },
        },
      ],
    });
    await manager.call(command);
    const bytes = Buffer.from(
      secret.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n") + "\n",
    );
    await manager.call({
      ...command,
      contributedEnv: [],
      input: { chunks: [...bytes].map((byte) => [byte]) },
    });
    await vi.waitFor(() =>
      expect(warn).toHaveBeenCalledWith(
        {
          pluginId: "fixture",
          origin: "host",
          stderr: secret.replaceAll("\r\n", "\n").split("\n")[0],
        },
        "Host plugin stderr",
      ),
    );
    const pendingPrefix = Buffer.from(secret.slice(0, 5));
    await manager.call({
      ...command,
      contributedEnv: [],
      input: { chunks: [[...pendingPrefix]] },
    });
    await manager.shutdown();
    const records = warn.mock.calls.filter(
      ([, message]) => message === "Host plugin stderr",
    );
    expect(records.map(([record]) => record.stderr)).toEqual([
      ...secret.replaceAll("\r\n", "\n").split("\n"),
      secret.slice(0, 5),
    ]);
  });

  it("migrates a verified legacy host.js cache entry without downloading", async () => {
    const fetchArtifact = vi.fn(async () => artifactSource);
    const { dataDir, manager } = await createManagerFixture({ fetchArtifact });
    const command = callCommand();
    const digestDirectory = join(
      dataDir,
      "plugin-host-artifacts",
      command.pluginId,
      command.artifact.digest,
    );
    await mkdir(digestDirectory, { recursive: true });
    await writeFile(join(digestDirectory, "host.js"), artifactSource);

    const result = await manager.call(command);

    expect(result.output).toMatchObject({ input: { value: "hello" } });
    expect(fetchArtifact).not.toHaveBeenCalled();
    await expect(readdir(digestDirectory)).resolves.toEqual(["host.mjs"]);
    await expect(readFile(join(digestDirectory, "host.mjs"))).resolves.toEqual(
      artifactSource,
    );
  });

  it("logs artifact and worker lifecycle transitions", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const { dataDir, manager } = await createManagerFixture({ logger });
    await writeFile(join(dataDir, "package.json"), '{"private":true}\n');
    const command = callCommand();

    await manager.call(command);

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ digest: expect.any(String) }),
      "Downloading host artifact",
    );
    expect(logger.info).toHaveBeenCalledWith(
      {
        pluginId: "fixture",
        startupDurationMs: expect.any(Number),
      },
      "Host plugin worker ready",
    );

    await manager.dispose({
      type: "plugin.host.dispose",
      pluginId: command.pluginId,
      generation: command.generation,
    });

    expect(logger.info).toHaveBeenCalledWith(
      {
        pluginId: "fixture",
        reason: "plugin disposed",
        uptimeMs: expect.any(Number),
        exitCode: 0,
        signal: null,
        forceKilled: false,
      },
      "Host plugin worker stopped",
    );
    expect(logger.info).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("bounds call count and input bytes while worker startup is pending", async () => {
    let resolveCountFetch!: (bytes: Uint8Array) => void;
    const countFetch = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          resolveCountFetch = resolve;
        }),
    );
    const countManager = await createManager({
      fetchArtifact: countFetch,
      maxActiveCallsPerPlugin: 1,
    });
    const firstCountCall = countManager.call(callCommand({ timeoutMs: 20 }));
    const firstDeadline = expect(firstCountCall).rejects.toThrow(
      /deadline before dispatch/u,
    );
    await vi.waitFor(() => expect(countFetch).toHaveBeenCalledOnce());
    await firstDeadline;
    await expect(countManager.call(callCommand())).rejects.toThrow(
      /too many active calls/u,
    );
    resolveCountFetch(artifactSource);

    const input = { value: "1234567890" };
    const inputByteLength = Buffer.byteLength(JSON.stringify(input));
    let resolveByteFetch!: (bytes: Uint8Array) => void;
    const byteFetch = vi.fn(
      () =>
        new Promise<Uint8Array>((resolve) => {
          resolveByteFetch = resolve;
        }),
    );
    const byteManager = await createManager({
      fetchArtifact: byteFetch,
      maxActiveCallsPerPlugin: 2,
      maxActiveCallInputBytesPerPlugin: inputByteLength * 2 - 1,
    });
    const firstByteCall = byteManager.call(callCommand({ input }));
    await vi.waitFor(() => expect(byteFetch).toHaveBeenCalledOnce());
    await expect(byteManager.call(callCommand({ input }))).rejects.toThrow(
      /active call inputs exceed/u,
    );
    resolveByteFetch(artifactSource);
    await firstByteCall;
  });

  it("keeps only the active artifact digest in each plugin cache", async () => {
    const versionedArtifact = (index: number): Buffer =>
      Buffer.concat([artifactSource, Buffer.from(`\n// version ${index}\n`)]);
    const sources = [
      versionedArtifact(1),
      versionedArtifact(2),
      versionedArtifact(3),
    ] satisfies [Buffer, Buffer, Buffer];
    const sourceByDigest = new Map(
      sources.map((source) => [
        createHash("sha256").update(source).digest("hex"),
        source,
      ]),
    );
    const { dataDir, manager } = await createManagerFixture({
      fetchArtifact: vi.fn(async ({ digest }) => {
        const source = sourceByDigest.get(digest);
        if (source === undefined) throw new Error("unexpected artifact digest");
        return source;
      }),
    });

    for (const [index, source] of sources.entries()) {
      await manager.call(
        callCommand({
          generation: `generation-${index + 1}`,
          artifact: {
            digest: createHash("sha256").update(source).digest("hex"),
            byteLength: source.byteLength,
          },
        }),
      );
    }

    const latestDigest = createHash("sha256").update(sources[2]).digest("hex");
    await expect(
      readdir(join(dataDir, "plugin-host-artifacts", "fixture")),
    ).resolves.toEqual([latestDigest]);
  });

  it("evicts an idle worker and starts it again without reporting a crash", async () => {
    const onWorkerExit = vi.fn();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const manager = await createManager({
      logger,
      onWorkerExit,
      workerIdleTimeoutMs: 20,
    });
    const first = await manager.call(callCommand());
    const firstPid = Reflect.get(Object(first.output), "pid");

    await new Promise((resolve) => setTimeout(resolve, 100));
    const restarted = await manager.call(callCommand());

    expect(Reflect.get(Object(restarted.output), "pid")).not.toBe(firstPid);
    expect(onWorkerExit).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ digest: expect.any(String) }),
      "Using cached host artifact",
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "fixture",
        reason: "host plugin worker became idle",
        forceKilled: false,
      }),
      "Host plugin worker stopped",
    );
  });

  it("retains a worker with a lease until the lease is released", async () => {
    const manager = await createManager({ workerIdleTimeoutMs: 20 });
    const retained = await manager.call(
      callCommand({ method: "retain", input: { enabled: true } }),
    );
    const retainedPid = Reflect.get(Object(retained.output), "pid");

    await new Promise((resolve) => setTimeout(resolve, 100));
    const whileRetained = await manager.call(callCommand());
    expect(Reflect.get(Object(whileRetained.output), "pid")).toBe(retainedPid);

    await manager.call(
      callCommand({ method: "retain", input: { enabled: false } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const restarted = await manager.call(callCommand());
    expect(Reflect.get(Object(restarted.output), "pid")).not.toBe(retainedPid);
  });

  it("rejects unverified or invalid artifacts", async () => {
    const tampered = await createManager({
      fetchArtifact: async () => Buffer.from("tampered"),
    });
    await expect(tampered.call(callCommand())).rejects.toThrow(
      /failed verification after retry/u,
    );

    const invalidArtifact = Buffer.from("export default {};\n");
    const invalid = await createManager({
      fetchArtifact: async () => invalidArtifact,
    });
    await expect(
      invalid.call(
        callCommand({
          artifact: {
            digest: createHash("sha256").update(invalidArtifact).digest("hex"),
            byteLength: invalidArtifact.byteLength,
          },
        }),
      ),
    ).rejects.toThrow(/valid host entry/u);
  });

  it("enforces worker-side input, output, and result limits", async () => {
    const manager = await createManager();

    await expect(
      manager.call(callCommand({ method: "stringEcho", input: 42 })),
    ).rejects.toThrow(/expected string/u);
    await expect(
      manager.call(callCommand({ method: "invalidOutput" })),
    ).rejects.toThrow(/expected string/u);
    await expect(
      manager.call(callCommand({ method: "large" })),
    ).rejects.toThrow(/exceeds 8388608 bytes/u);
  });

  it("cancels running calls and enforces deadlines", async () => {
    const manager = await createManager();
    await manager.call(callCommand());
    const command = callCommand({ method: "wait" });
    const result = manager.call(command);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(
      manager.cancel({
        type: "plugin.host.cancel",
        pluginId: command.pluginId,
        generation: command.generation,
        callId: command.callId,
      }),
    ).toEqual({ cancelled: true });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });

    await expect(
      manager.call(callCommand({ method: "wait", timeoutMs: 20 })),
    ).rejects.toThrow(/exceeded its deadline/u);
  });

  it.each([-4_000_000_000_000, 4_000_000_000_000])(
    "enforces relative timeouts with a wall-clock offset of %s",
    async (wallClockMs) => {
      const manager = await createManager();
      await manager.call(callCommand());
      const dateNow = vi.spyOn(Date, "now").mockReturnValue(wallClockMs);
      try {
        await expect(
          manager.call(callCommand({ method: "wait", timeoutMs: 20 })),
        ).rejects.toThrow(/exceeded its deadline/u);
      } finally {
        dateNow.mockRestore();
      }
    },
  );

  it("disposes deliberately without reporting a crash", async () => {
    const onWorkerExit = vi.fn();
    const manager = await createManager({ onWorkerExit });
    const command = callCommand();
    await manager.call(command);

    await expect(
      manager.dispose({
        type: "plugin.host.dispose",
        pluginId: command.pluginId,
        generation: command.generation,
      }),
    ).resolves.toEqual({ disposed: true });
    expect(onWorkerExit).not.toHaveBeenCalled();
  });

  it("logs when graceful disposal requires a forced kill", async () => {
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const manager = await createManager({
      logger,
      workerStopGraceMs: 20,
    });
    const command = callCommand({ method: "hangDispose" });
    await manager.call(command);

    await manager.dispose({
      type: "plugin.host.dispose",
      pluginId: command.pluginId,
      generation: command.generation,
    });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "fixture",
        reason: "plugin disposed",
      }),
      "Force-killing unresponsive host plugin worker",
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "fixture",
        forceKilled: true,
      }),
      "Host plugin worker stopped",
    );
  });

  it("forwards typed signals and owns persistent and generation-temp paths", async () => {
    const onSignal = vi.fn();
    const { manager, dataDir } = await createManagerFixture({ onSignal });
    const command = callCommand({ method: "pathsAndSignal" });
    const result = await manager.call(command);
    const paths = result.output as {
      dataDir: string;
      tempDir: string;
      privateTempDir: string;
    };
    // In the daemon's own `.cloudroom-tmp`, which sandboxes can't see (#6145).
    expect(dirname(paths.privateTempDir)).toBe(
      join(await fs.realpath(dataDir), ".cloudroom-tmp"),
    );

    await vi.waitFor(() => expect(onSignal).toHaveBeenCalledOnce());
    expect(onSignal).toHaveBeenCalledWith({
      pluginId: "fixture",
      generation: "generation-1",
      signal: "changed",
      payload: { reason: "test" },
    });
    await manager.dispose({
      type: "plugin.host.dispose",
      pluginId: command.pluginId,
      generation: command.generation,
    });
    await expect(
      readFile(join(paths.dataDir, "disposed"), "utf8"),
    ).resolves.toBe("yes");
    await expect(stat(paths.tempDir)).rejects.toThrow();
    await expect(stat(paths.privateTempDir)).rejects.toThrow();
  });

  it("starts a Windows plugin through a junction on realpath EISDIR but still rejects EACCES", async () => {
    const { manager, dataDir } = await createManagerFixture();
    const target = join(dataDir, "redirected");
    const host = join(dataDir, "plugins", "computer-use", "host-data");
    await mkdir(target);
    await mkdir(dirname(host), { recursive: true });
    await fs.symlink(target, host, "junction");
    const expected = join(await fs.realpath(target), ".cloudroom-tmp");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const realpath = fs.realpath;
    let code = "EACCES";
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (path) => {
      if (path === host || String(path).startsWith(target))
        throw Object.assign(new Error("realpath"), { code, syscall: "realpath" });
      return realpath(path);
    });
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const call = () => manager.call(callCommand({ pluginId: "computer-use", method: "pathsAndSignal" }));
      await expect(call()).rejects.toMatchObject({ code: "EACCES" });
      code = "EISDIR";
      const { output } = await call();
      expect(dirname((output as { tempDir: string }).tempDir)).toBe(expected);
      await manager.shutdown();
      expect(await readdir(expected)).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", platform);
      spy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("finishes worker cleanup without racing a second removal on Windows", async () => {
    const manager = await createManager();
    const command = callCommand({ method: "pathsAndSignal" });
    const { output } = await manager.call(command);
    const { tempDir, dataDir } = output as { tempDir: string; dataDir: string };
    const remove = safeFs.safeRemoveInsideRoot;
    let removing = false;
    const spy = vi
      .spyOn(safeFs, "safeRemoveInsideRoot")
      .mockImplementation(async (options) => {
        if (options.targetPath !== tempDir) return remove(options);
        if (removing)
          throw Object.assign(new Error("delete pending"), { code: "EPERM" });
        removing = true;
        try {
          await remove(options);
        } finally {
          removing = false;
        }
      });
    try {
      await manager.dispose({
        type: "plugin.host.dispose",
        pluginId: command.pluginId,
        generation: command.generation,
      });
      await expect(stat(tempDir)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(join(dataDir, "disposed"), "utf8")).resolves.toBe(
        "yes",
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("backpressures native watch delivery and disposes watches with the worker", async () => {
    const onSignal = vi.fn();
    const stop = vi.fn(async () => undefined);
    let watcher: WatchPathRootArgs | undefined;
    const manager = await createManager({
      onSignal,
      workerIdleTimeoutMs: 20,
      hostWatcher: {
        watchPathRoot(args) {
          watcher = args;
          return stop;
        },
      },
    });
    const command = callCommand({
      method: "watch",
      input: { rootPath: "/tmp/workspace", listenerDelayMs: 100 },
    });
    const call = manager.call(command);
    await vi.waitFor(() => expect(watcher).toBeDefined(), { timeout: 5_000 });
    watcher?.onReady();
    await expect(call).resolves.toEqual({ output: { watching: true } });
    await new Promise((resolve) => setTimeout(resolve, 100));

    watcher?.onChange([{ path: "/tmp/workspace/a", type: "update" }]);
    await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(1));
    watcher?.onChange([
      { path: "/tmp/workspace/b", type: "create" },
      { path: "/tmp/workspace/c", type: "delete" },
    ]);
    await vi.waitFor(() => expect(onSignal).toHaveBeenCalledTimes(2));
    expect(onSignal.mock.calls[1]?.[0]).toMatchObject({
      payload: {
        kind: "changed",
        changes: [
          { path: "/tmp/workspace/b", type: "create" },
          { path: "/tmp/workspace/c", type: "delete" },
        ],
      },
    });

    await manager.dispose({
      type: "plugin.host.dispose",
      pluginId: command.pluginId,
      generation: command.generation,
    });
    expect(stop).toHaveBeenCalledOnce();
  });

  it("recovers after a crash and retires stale generations", async () => {
    const onWorkerExit = vi.fn();
    const logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
    };
    const manager = await createManager({ logger, onWorkerExit });
    const first = await manager.call(callCommand());
    const firstPid = Reflect.get(Object(first.output), "pid");

    await expect(
      manager.call(callCommand({ method: "crash" })),
    ).rejects.toThrow(/worker exited/u);
    expect(onWorkerExit).toHaveBeenCalledWith({
      pluginId: "fixture",
      generation: "generation-1",
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "fixture",
        generation: "generation-1",
        ready: true,
        exitCode: 17,
        reason: expect.stringContaining("worker exited"),
      }),
      "Host plugin worker exited unexpectedly",
    );
    const restarted = await manager.call(callCommand());
    expect(Reflect.get(Object(restarted.output), "pid")).not.toBe(firstPid);

    await manager.reconcileGenerations([]);
    await expect(manager.call(callCommand())).rejects.toThrow(/is retired/u);
    await expect(
      manager.call(callCommand({ generation: "generation-2" })),
    ).resolves.toMatchObject({ output: { input: { value: "hello" } } });

    let releaseDownload!: () => void;
    const download = new Promise<void>((resolve) => {
      releaseDownload = resolve;
    });
    let markDownloading!: () => void;
    const downloading = new Promise<void>((resolve) => {
      markDownloading = resolve;
    });
    const stale = await createManager({
      fetchArtifact: vi.fn(async () => {
        markDownloading();
        await download;
        return artifactSource;
      }),
    });
    const staleCall = stale
      .call(callCommand())
      .catch((error: unknown) => error);
    await downloading;
    const currentCall = stale.call(callCommand({ generation: "generation-2" }));
    const inFlight: Map<
      string,
      Set<{ control: { liveWaiters: Set<symbol> } }>
    > = Reflect.get(stale, "inFlightStartups");
    const controls = [...(inFlight.get("fixture") ?? [])].map(
      (startup) => startup.control,
    );
    expect(controls.map((control) => control.liveWaiters.size)).toEqual([1, 1]);
    await stale.reconcileGenerations([
      { pluginId: "fixture", generation: "generation-2" },
    ]);
    releaseDownload();
    await expect(staleCall).resolves.toMatchObject({
      message: expect.stringMatching(/generation-1 is retired/u),
    });
    await expect(currentCall).resolves.toMatchObject({
      output: { input: { value: "hello" } },
    });
    // Settled startups, failed or not, drop their waiter tokens.
    expect(controls.map((control) => control.liveWaiters.size)).toEqual([0, 0]);
  });

  it("rejects a changed digest within one generation", async () => {
    const manager = await createManager();
    await manager.call(callCommand());

    await expect(
      manager.call(
        callCommand({
          artifact: { digest: "a".repeat(64), byteLength: 123 },
        }),
      ),
    ).rejects.toThrow(/changed artifact digest/u);
  });

  it("recovers once on startup timeout for concurrent calls without duplicating handler execution", async () => {
    const onWorkerExit = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const { dataDir, manager } = await createManagerFixture({
      logger,
      onWorkerExit,
      workerStartTimeoutMs: 600,
      fetchArtifact: vi.fn(async () => delayedSource),
    });
    const markerPath = join(dataDir, "boot-count");
    const callLogPath = join(dataDir, "calls.log");
    const delayedSource = Buffer.from(`
      import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
      const bootCount = existsSync(${JSON.stringify(markerPath)})
        ? Number(readFileSync(${JSON.stringify(markerPath)}, "utf8")) + 1
        : 1;
      writeFileSync(${JSON.stringify(markerPath)}, String(bootCount));
      if (bootCount === 1) await new Promise((resolve) => setTimeout(resolve, 2_000));
      const anySchema = { "~standard": { validate(value) { return { value }; } } };
      export default {
        experimental_apiVersion: 1,
        contract: { echo: { input: anySchema, output: anySchema } },
        handlers: {
          echo(input) {
            appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify(input) + "\\n");
            return { input, pid: process.pid, bootCount };
          },
        },
      };
    `);
    const artifact = {
      digest: createHash("sha256").update(delayedSource).digest("hex"),
      byteLength: delayedSource.byteLength,
    };

    const results = await Promise.all(
      [1, 2, 3].map((child) =>
        manager.call(callCommand({ artifact, input: { child } })),
      ),
    );

    const pids = new Set(
      results.map((result) => Reflect.get(Object(result.output), "pid")),
    );
    expect(pids.size).toBe(1);
    expect(results.map((result) => result.output)).toMatchObject([
      { input: { child: 1 }, bootCount: 2 },
      { input: { child: 2 }, bootCount: 2 },
      { input: { child: 3 }, bootCount: 2 },
    ]);
    await expect(readFile(markerPath, "utf8")).resolves.toBe("2");
    const dispatched = (await readFile(callLogPath, "utf8")).trim().split("\n");
    expect(dispatched).toHaveLength(3);
    expect(onWorkerExit).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("coalesces concurrent startup timeouts and reports failure when startup never finishes", async () => {
    const onWorkerExit = vi.fn();
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const { dataDir, manager } = await createManagerFixture({
      logger,
      onWorkerExit,
      workerStartTimeoutMs: 500,
      fetchArtifact: vi.fn(async () => delayedSource),
    });
    const markerPath = join(dataDir, "hang-boot-count");
    const delayedSource = Buffer.from(`
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const bootCount = existsSync(${JSON.stringify(markerPath)})
        ? Number(readFileSync(${JSON.stringify(markerPath)}, "utf8")) + 1
        : 1;
      writeFileSync(${JSON.stringify(markerPath)}, String(bootCount));
      if (bootCount <= 2) await new Promise((resolve) => setTimeout(resolve, 2_000));
      const anySchema = { "~standard": { validate(value) { return { value }; } } };
      export default {
        experimental_apiVersion: 1,
        contract: { echo: { input: anySchema, output: anySchema } },
        handlers: { echo(input) { return { input, bootCount }; } },
      };
    `);
    const artifact = {
      digest: createHash("sha256").update(delayedSource).digest("hex"),
      byteLength: delayedSource.byteLength,
    };

    const failedWave = await Promise.allSettled(
      [1, 2, 3].map((child) =>
        manager.call(callCommand({ artifact, input: { child } })),
      ),
    );

    for (const outcome of failedWave) {
      expect(outcome.status).toBe("rejected");
      expect(
        outcome.status === "rejected" ? String(outcome.reason) : "",
      ).toMatch(/host plugin fixture startup timed out/u);
    }
    await expect(readFile(markerPath, "utf8")).resolves.toBe("2");
    expect(onWorkerExit).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginId: "fixture",
        startupStage: "importing",
        attempt: 2,
        maxAttempts: 2,
      }),
      "Host plugin worker failed to start",
    );

    await expect(
      manager.call(callCommand({ artifact, input: { child: 4 } })),
    ).resolves.toMatchObject({
      output: { input: { child: 4 }, bootCount: 3 },
    });
  });

  it("recovers once for concurrent calls after transient artifact download failure or early worker exit", async () => {
    let fetchAttempts = 0;
    let releaseSharedFetch!: () => void;
    const sharedFetchGate = new Promise<void>((resolve) => {
      releaseSharedFetch = resolve;
    });
    let markSharedFetchStarted!: () => void;
    const sharedFetchStarted = new Promise<void>((resolve) => {
      markSharedFetchStarted = resolve;
    });
    const sharedFetch = vi.fn(async () => {
      fetchAttempts += 1;
      if (fetchAttempts === 1) {
        markSharedFetchStarted();
        await sharedFetchGate;
        throw new ServerResponseError({
          action: "fetch plugin host artifact",
          bodyMessage: null,
          code: null,
          retryable: true,
          status: 503,
          statusText: "Service Unavailable",
        });
      }
      return artifactSource;
    });
    const sharedFixture = await createManagerFixture({
      fetchArtifact: sharedFetch,
    });
    const sampleCommand = callCommand();
    const bridgePull = ensureCachedPluginHostArtifact({
      dataDir: sharedFixture.dataDir,
      pluginId: sampleCommand.pluginId,
      digest: sampleCommand.artifact.digest,
      byteLength: sampleCommand.artifact.byteLength,
      fetchArtifact: sharedFetch,
      logger: { debug: vi.fn(), warn: vi.fn() },
    }).catch((error: unknown) => error);
    await sharedFetchStarted;
    const downloadWavePromise = Promise.all(
      [1, 2, 3].map((child) =>
        sharedFixture.manager.call(callCommand({ input: { child } })),
      ),
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    releaseSharedFetch();
    const [, downloadWave] = await Promise.all([
      bridgePull,
      downloadWavePromise,
    ]);
    expect(fetchAttempts).toBe(2);
    expect(
      new Set(
        downloadWave.map((result) => Reflect.get(Object(result.output), "pid")),
      ).size,
    ).toBe(1);

    const notFoundFetch = vi.fn(async () => {
      throw new ServerResponseError({
        action: "fetch plugin host artifact",
        bodyMessage: null,
        code: null,
        retryable: false,
        status: 404,
        statusText: "Not Found",
      });
    });
    const notFoundManager = await createManager({
      fetchArtifact: notFoundFetch,
    });
    await expect(notFoundManager.call(callCommand())).rejects.toThrow(/404/u);
    expect(notFoundFetch).toHaveBeenCalledOnce();

    const badLengthFetch = vi.fn(async () => {
      throw new Error(
        `Host artifact length mismatch: expected ${artifactSource.byteLength}, received 1`,
      );
    });
    const badLengthManager = await createManager({
      fetchArtifact: badLengthFetch,
    });
    await expect(badLengthManager.call(callCommand())).rejects.toThrow(
      /length mismatch/u,
    );
    expect(badLengthFetch).toHaveBeenCalledOnce();

    const onWorkerExit = vi.fn();
    const { dataDir, manager } = await createManagerFixture({
      onWorkerExit,
      fetchArtifact: vi.fn(async () => flakyExitSource),
    });
    const markerPath = join(dataDir, "early-exit-boot-count");
    const flakyExitSource = Buffer.from(`
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      const bootCount = existsSync(${JSON.stringify(markerPath)})
        ? Number(readFileSync(${JSON.stringify(markerPath)}, "utf8")) + 1
        : 1;
      writeFileSync(${JSON.stringify(markerPath)}, String(bootCount));
      if (bootCount === 1) process.exit(1);
      const anySchema = { "~standard": { validate(value) { return { value }; } } };
      export default {
        experimental_apiVersion: 1,
        contract: { echo: { input: anySchema, output: anySchema } },
        handlers: { echo(input) { return { input, pid: process.pid, bootCount }; } },
      };
    `);
    const artifact = {
      digest: createHash("sha256").update(flakyExitSource).digest("hex"),
      byteLength: flakyExitSource.byteLength,
    };

    const exitWave = await Promise.all(
      [1, 2, 3].map((child) =>
        manager.call(callCommand({ artifact, input: { child } })),
      ),
    );
    expect(
      new Set(
        exitWave.map((result) => Reflect.get(Object(result.output), "pid")),
      ).size,
    ).toBe(1);
    expect(exitWave.map((result) => result.output)).toMatchObject([
      { input: { child: 1 }, bootCount: 2 },
      { input: { child: 2 }, bootCount: 2 },
      { input: { child: 3 }, bootCount: 2 },
    ]);
    await expect(readFile(markerPath, "utf8")).resolves.toBe("2");
    expect(onWorkerExit).not.toHaveBeenCalled();
  });

  it("never serves calls on a generation retired while its worker boots", async () => {
    // Callbacks land the retire after the last startup check: before fork and on ready.
    for (const hook of ["fork", "ready"] as const) {
      let retire: (() => void) | null = () => {
        retire = null;
        void manager.dispose({
          type: "plugin.host.dispose",
          pluginId: "fixture",
          generation: "generation-1",
        });
      };
      const info = vi.fn((_record: unknown, message?: string) => {
        if (hook === "ready" && message === "Host plugin worker ready") {
          retire?.();
        }
      });
      const manager = await createManager({
        shellEnv: () => {
          if (hook === "fork") retire?.();
          return {};
        },
        logger: { debug: vi.fn(), warn: vi.fn(), info },
      });
      await expect(manager.call(callCommand())).rejects.toThrow(
        hook === "fork" ? /startup aborted/u : /is retired/u,
      );
      expect(
        info.mock.calls.some(
          ([, message]) => message === "Host plugin worker ready",
        ),
      ).toBe(hook === "ready");
    }
  });

  it("settles cancelled or torn-down startups promptly and only retries while a live waiter remains", async () => {
    const createStalledFixture = async (
      name: string,
      options: { helper?: boolean; shellEnv?: () => NodeJS.ProcessEnv } = {},
    ) => {
      const onWorkerExit = vi.fn();
      let resolveImporting!: () => void;
      const importing = new Promise<void>((resolve) => {
        resolveImporting = resolve;
      });
      let resolveStopped!: () => void;
      const stopped = new Promise<void>((resolve) => {
        resolveStopped = resolve;
      });
      const logger = {
        debug: vi.fn(),
        info: vi.fn((_record: unknown, message?: string) => {
          if (message === "Host plugin worker stopped") resolveStopped();
        }),
        warn: vi.fn((record: unknown, message?: string) => {
          if (
            message === "Host plugin stderr" &&
            typeof record === "object" &&
            record !== null &&
            Reflect.get(record, "stderr") === "importing"
          ) {
            resolveImporting();
          }
        }),
      };
      const { dataDir, manager } = await createManagerFixture({
        logger,
        onWorkerExit,
        workerStartTimeoutMs: 500,
        fetchArtifact: vi.fn(async () => stalledSource),
        ...(options.shellEnv ? { shellEnv: options.shellEnv } : {}),
      });
      const markerPath = join(dataDir, name);
      const callLogPath = join(dataDir, `${name}.calls`);
      const helperPidPath = join(dataDir, `${name}.helper`);
      const helperGoPath = join(dataDir, `${name}.go`);
      const helperAckPath = join(dataDir, `${name}.ack`);
      const helperScript = `const fs = require("node:fs"); let ticks = 0; setInterval(() => { if (!fs.existsSync(${JSON.stringify(helperGoPath)})) return; process.stderr.write("tick\\n"); if (++ticks === 5) fs.writeFileSync(${JSON.stringify(helperAckPath)}, "alive"); }, 20); setTimeout(() => process.exit(0), 20_000);`;
      const helper = `
        const { spawn } = await import("node:child_process");
        const helper = spawn(process.execPath, ["-e", ${JSON.stringify(helperScript)}], {
          stdio: ["ignore", "ignore", "inherit"],
        });
        writeFileSync(${JSON.stringify(helperPidPath)}, String(helper.pid));
      `;
      const stalledSource = Buffer.from(`
        import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
        const bootCount = existsSync(${JSON.stringify(markerPath)})
          ? Number(readFileSync(${JSON.stringify(markerPath)}, "utf8")) + 1
          : 1;
        writeFileSync(${JSON.stringify(markerPath)}, String(bootCount));
        ${options.helper ? helper : ""}
        // One write, so a kill right after "importing" can't drop "last words".
        process.stderr.write(${options.helper ? '"importing\\nlast words"' : '"importing\\n"'});
        if (bootCount === 1) await new Promise((resolve) => setTimeout(resolve, 10_000));
        const anySchema = { "~standard": { validate(value) { return { value }; } } };
        export default {
          experimental_apiVersion: 1,
          contract: { echo: { input: anySchema, output: anySchema } },
          handlers: {
            echo(input) {
              appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify(input) + "\\n");
              return { input, bootCount };
            },
          },
        };
      `);
      const artifact = {
        digest: createHash("sha256").update(stalledSource).digest("hex"),
        byteLength: stalledSource.byteLength,
      };
      return {
        manager,
        markerPath,
        callLogPath,
        helperPidPath,
        helperGoPath,
        helperAckPath,
        logger,
        artifact,
        importing,
        stopped,
        onWorkerExit,
      };
    };

    const sole = await createStalledFixture("cancel-boot-count");
    const soleCommand = callCommand({
      artifact: sole.artifact,
      callId: "sole-cancel",
    });
    const soleCall = sole.manager
      .call(soleCommand)
      .catch((error: unknown) => error);
    await sole.importing;
    const cancelledAt = performance.now();
    expect(
      sole.manager.cancel({
        type: "plugin.host.cancel",
        pluginId: soleCommand.pluginId,
        generation: soleCommand.generation,
        callId: soleCommand.callId,
      }),
    ).toEqual({ cancelled: true });
    await expect(soleCall).resolves.toMatchObject({ name: "AbortError" });
    await sole.stopped;
    expect(performance.now() - cancelledAt).toBeLessThan(250);
    await expect(readFile(sole.markerPath, "utf8")).resolves.toBe("1");
    expect(sole.onWorkerExit).not.toHaveBeenCalled();
    await expect(
      sole.manager.call(
        callCommand({ artifact: sole.artifact, input: { child: 2 } }),
      ),
    ).resolves.toMatchObject({ output: { input: { child: 2 }, bootCount: 2 } });

    const partial = await createStalledFixture("partial-boot-count");
    const firstCmd = callCommand({
      artifact: partial.artifact,
      callId: "cancel-one",
      input: { child: 1 },
    });
    const firstCall = partial.manager
      .call(firstCmd)
      .catch((error: unknown) => error);
    const secondCall = partial.manager.call(
      callCommand({
        artifact: partial.artifact,
        callId: "keep-two",
        input: { child: 2 },
      }),
    );
    await partial.importing;
    const partialCancelledAt = performance.now();
    expect(
      partial.manager.cancel({
        type: "plugin.host.cancel",
        pluginId: firstCmd.pluginId,
        generation: firstCmd.generation,
        callId: firstCmd.callId,
      }),
    ).toEqual({ cancelled: true });
    await expect(firstCall).resolves.toMatchObject({ name: "AbortError" });
    expect(performance.now() - partialCancelledAt).toBeLessThan(250);
    await expect(secondCall).resolves.toMatchObject({
      output: { input: { child: 2 }, bootCount: 2 },
    });
    await expect(readFile(partial.markerPath, "utf8")).resolves.toBe("2");

    const teardowns: ((manager: PluginHostManager) => Promise<unknown>)[] = [
      (manager) =>
        manager.dispose({
          type: "plugin.host.dispose",
          pluginId: "fixture",
          generation: "generation-1",
        }),
      (manager) => manager.reconcileGenerations([]),
      (manager) => manager.shutdown(),
    ];
    for (const [index, teardown] of teardowns.entries()) {
      const stalled = await createStalledFixture(`teardown-${index}`);
      const call = stalled.manager
        .call(callCommand({ artifact: stalled.artifact }))
        .catch((error: unknown) => error);
      await stalled.importing;
      const tornDownAt = performance.now();
      await teardown(stalled.manager);
      expect(performance.now() - tornDownAt).toBeLessThan(250);
      await expect(call).resolves.toBeInstanceOf(Error);
      await expect(readFile(stalled.callLogPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(readFile(stalled.markerPath, "utf8")).resolves.toBe("1");
      expect(stalled.onWorkerExit).not.toHaveBeenCalled();
    }

    // A helper holding the worker's stderr must not hold up teardown.
    const held = await createStalledFixture("held-stderr", { helper: true });
    const heldCall = held.manager
      .call(callCommand({ artifact: held.artifact }))
      .catch((error: unknown) => error);
    await held.importing;
    const helperPid = Number(await readFile(held.helperPidPath, "utf8"));
    try {
      const heldAt = performance.now();
      await held.manager.dispose({
        type: "plugin.host.dispose",
        pluginId: "fixture",
        generation: "generation-1",
      });
      await expect(heldCall).resolves.toBeInstanceOf(Error);
      expect(performance.now() - heldAt).toBeLessThan(2_000);
      expect(held.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ stderr: "last words" }),
        "Host plugin stderr",
      );
      // The helper keeps writing to its inherited stderr and must survive it.
      await writeFile(held.helperGoPath, "");
      await vi.waitFor(() => readFile(held.helperAckPath, "utf8"));
    } finally {
      try {
        process.kill(helperPid, "SIGKILL");
      } catch {
        // Already exited.
      }
    }

    // A dispose that lands before the abort hook exists still stops the boot.
    let disposedAt = 0;
    const early = await createStalledFixture("early-dispose", {
      shellEnv: () => {
        if (disposedAt === 0) {
          disposedAt = performance.now();
          void early.manager.dispose({
            type: "plugin.host.dispose",
            pluginId: "fixture",
            generation: "generation-1",
          });
        }
        return {};
      },
    });
    await expect(
      early.manager.call(callCommand({ artifact: early.artifact })),
    ).rejects.toThrow(/startup aborted/u);
    expect(performance.now() - disposedAt).toBeLessThan(250);

    // A late call must not join a startup that a queued generation will replace.
    const replaced = await createStalledFixture("replaced-boot-count");
    const replacedCall = replaced.manager
      .call(
        callCommand({ artifact: replaced.artifact, input: { who: "first" } }),
      )
      .catch(() => undefined);
    await replaced.importing;
    const newerCall = replaced.manager.call(
      callCommand({
        artifact: replaced.artifact,
        generation: "generation-2",
        input: { who: "newer" },
      }),
    );
    await expect(
      replaced.manager.call(
        callCommand({ artifact: replaced.artifact, input: { who: "late" } }),
      ),
    ).rejects.toThrow(/generation-1 is retired/u);
    await expect(newerCall).resolves.toMatchObject({
      output: { input: { who: "newer" } },
    });
    await replacedCall;
    await expect(readFile(replaced.callLogPath, "utf8")).resolves.not.toMatch(
      /late/u,
    );

    const current = await createStalledFixture("late-retired-boot-count");
    const retire = (generation: string) =>
      current.manager.dispose({
        type: "plugin.host.dispose",
        pluginId: "fixture",
        generation,
      });
    await retire("generation-0");
    const currentCall = current.manager
      .call(callCommand({ artifact: current.artifact }))
      .catch((error: unknown) => error);
    await current.importing;
    const lateAt = performance.now();
    await expect(
      current.manager.call(
        callCommand({ artifact: current.artifact, generation: "generation-0" }),
      ),
    ).rejects.toThrow(/is retired/u);
    expect(performance.now() - lateAt).toBeLessThan(250);
    const retiredAt = performance.now();
    await retire("generation-1");
    expect(performance.now() - retiredAt).toBeLessThan(250);
    await expect(currentCall).resolves.toBeInstanceOf(Error);
    expect(current.onWorkerExit).not.toHaveBeenCalled();
  });
});

describe("host plugin worker env", () => {
  it("uses the login-shell PATH without forwarding daemon BB variables", () => {
    expect(
      sanitizeInheritedChildProcessEnv({
        env: {
          HOME: "/Users/test",
          PATH: "/usr/bin",
          GH_TOKEN: "user-token",
          ROOM_CONNECT_MACHINE_CREDENTIAL: "daemon-secret",
          ROOM_SERVER_URL: "http://daemon.internal",
        },
        shellPath: "/Users/test/bin:/usr/bin",
      }),
    ).toEqual({
      HOME: "/Users/test",
      PATH: "/Users/test/bin:/usr/bin",
      GH_TOKEN: "user-token",
    });
  });
});
