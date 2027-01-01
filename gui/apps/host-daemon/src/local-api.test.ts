import http from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HOST_DAEMON_PROTOCOL_VERSION,
  createHostDaemonLocalClient,
  type WorkspaceOpenTarget,
} from "@cloudroom/host-daemon-contract";
import {
  CALLER_TOKEN_HEADER,
  createServerProofFetch,
  DAEMON_CALLER_PROOF_PATH,
  proveLocalCaller,
} from "@cloudroom/config/caller-proof";
import { startLocalApiServer, type LocalApiServer } from "./local-api.js";
import { resolveHostPlatform } from "./host-platform.js";
import type { HostDaemonLocalApiConfig } from "./local-api-config.js";
import { WorkspaceOpenTargetError } from "@cloudroom/local-open-targets";

describe("local API server", () => {
  let server: LocalApiServer | null = null;
  const dataDirs: string[] = [];

  async function tempDataDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), "bb-local-api-"));
    dataDirs.push(dir);
    return dir;
  }

  async function callerHeaders(port: number): Promise<Record<string, string>> {
    const token = await proveLocalCaller({
      baseUrl: `http://localhost:${port}`,
      proofPath: DAEMON_CALLER_PROOF_PATH,
    });
    if (token === null) throw new Error("caller proof failed");
    return { [CALLER_TOKEN_HEADER]: token };
  }

  function createLocalApiConfig(
    overrides: Partial<HostDaemonLocalApiConfig> = {},
  ): HostDaemonLocalApiConfig {
    return {
      bindHost: "localhost",
      healthPath: "/health",
      healthValue: "ok",
      port: 0,
      ...overrides,
    };
  }

  afterEach(async () => {
    await server?.close();
    server = null;
    for (const dir of dataDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a foreign browser origin instead of only withholding CORS", async () => {
    const openInTarget = vi.fn(async () => undefined);
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      devAppPort: 5173,
      getConnected: () => true,
      openInTarget,
    });
    const baseUrl = `http://localhost:${server.port}`;
    const caller = await callerHeaders(server.port);

    async function postOpenInTarget(
      headers: Record<string, string>,
    ): Promise<number> {
      const response = await fetch(`${baseUrl}/open-in-target`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: tmpdir(),
          targetId: "vscode",
        }),
      });
      return response.status;
    }

    expect(
      await postOpenInTarget({
        "content-type": "text/plain",
        origin: "http://127.0.0.1:3009",
      }),
    ).toBe(403);
    expect(
      await postOpenInTarget({
        "content-type": "text/plain",
        origin: "http://rebind.example",
      }),
    ).toBe(403);
    expect(openInTarget).not.toHaveBeenCalled();

    expect(await postOpenInTarget({ "content-type": "application/json" })).toBe(
      401,
    );
    expect(openInTarget).not.toHaveBeenCalled();

    expect(
      await postOpenInTarget({
        "content-type": "application/json",
        origin: "http://localhost:3334",
        ...caller,
      }),
    ).toBe(200);
    expect(
      await postOpenInTarget({ "content-type": "application/json", ...caller }),
    ).toBe(200);
    expect(openInTarget).toHaveBeenCalledTimes(2);
  });

  it("signs every reply for its own port, so the desktop app's checked proof passes (#4455)", async () => {
    const dataDir = await tempDataDir();
    server = await startLocalApiServer({
      dataDir,
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      getConnected: () => true,
    });
    const baseUrl = `http://localhost:${server.port}`;
    // Throws for a reply without this data folder's proof for this port.
    const checked = createServerProofFetch(() => dataDir);

    expect((await checked(`${baseUrl}/health`)).status).toBe(200);
    expect(
      (await checked(`${baseUrl}/open-in-target`, { method: "OPTIONS" })).ok,
    ).toBe(true);
    expect(
      await proveLocalCaller({
        baseUrl,
        fetch: checked,
        proofPath: DAEMON_CALLER_PROOF_PATH,
      }),
    ).toEqual(expect.any(String));
  });

  it("allows the exact remote server origin the daemon is enrolled with", async () => {
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-remote",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "https://remote-bb.example.test/projects/proj_1",
      serverPort: 0,
      getConnected: () => true,
    });

    const response = await fetch(`http://localhost:${server.port}/status`, {
      headers: { Origin: "https://remote-bb.example.test" },
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://remote-bb.example.test",
    );
  });

  it("rejects a DNS-rebound origin that matches its own Host", async () => {
    const openInTarget = vi.fn(async () => undefined);
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      devAppPort: 5173,
      getConnected: () => true,
      openInTarget,
    });
    const { port } = server;
    const { bindHost } = server;

    function post(headers: Record<string, string>): Promise<number> {
      return new Promise((resolve, reject) => {
        const request = http.request(
          {
            host: bindHost,
            port,
            path: "/open-in-target",
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        request.once("error", reject);
        request.end(
          JSON.stringify({
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: tmpdir(),
            targetId: "vscode",
          }),
        );
      });
    }

    expect(
      await post({
        origin: `http://rebind.example:${port}`,
        host: `rebind.example:${port}`,
      }),
    ).toBe(403);
    expect(openInTarget).not.toHaveBeenCalled();

    expect(
      await post({
        origin: `http://${bindHost}:${port}`,
        host: `${bindHost}:${port}`,
        ...(await callerHeaders(port)),
      }),
    ).toBe(200);
    expect(openInTarget).toHaveBeenCalledTimes(1);
  });

  it("checks the Host even when local API reads have no Origin", async () => {
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      getConnected: () => true,
      listWorkspaceOpenTargets: async () => [],
    });
    const { port } = server;
    for (const route of ["/status", "/workspace-open-targets"]) {
      const get = (host: string) =>
        new Promise<number | undefined>((resolve, reject) => {
          const headers = { host: `${host}:${port}` };
          const request = http.get(
            { port, path: route, headers },
            (response) => {
              response.resume();
              resolve(response.statusCode);
            },
          );
          request.once("error", reject);
        });
      expect.soft(await get("127.0.0.1"), route).toBe(200);
      expect.soft(await get("rebind.example"), route).toBe(403);
    }
  });

  it("serves host identity and status over localhost", async () => {
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      devAppPort: 5173,
      getConnected: () => true,
    });
    const client = createHostDaemonLocalClient(
      `http://localhost:${server.port}`,
    );

    const statusResponse = await client.status.$get();

    expect(await statusResponse.json()).toEqual({
      hostId: "host-1",
      connected: true,
      protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
      serverUrl: "http://server.test",
      supportsNativeFolderPicker: process.platform === "darwin",
      platform: resolveHostPlatform(),
    });
    const healthResponse = await client.health.$get();
    expect(await healthResponse.text()).toBe("ok");
  });

  // #3134: started here, browser-harness's daemon outlives the agent command's Windows Job Object.
  it.skipIf(process.platform === "win32")(
    "starts browser-harness's daemon only from its own Python, for a proven caller",
    async () => {
      const dataDir = await tempDataDir();
      const bin = path.join(dataDir, "browser-harness", "0.1.13", "Scripts");
      const python = path.join(bin, "python.exe");
      const started = path.join(dataDir, "started");
      await mkdir(bin, { recursive: true });
      const script =
        'echo "$BU_NAME ${PYTHONPATH:-none} $*" > "$BH_TMP_DIR/started"';
      await writeFile(python, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      // Inside the install, but another name, or a link that points outside.
      await writeFile(path.join(bin, "python"), `#!/bin/sh\n${script}\n`, {
        mode: 0o755,
      });
      await mkdir(path.join(bin, "link"));
      await symlink(process.execPath, path.join(bin, "link", "python.exe"));
      const listen = async (platform: NodeJS.Platform) => {
        await server?.close();
        server = await startLocalApiServer({
          dataDir,
          hostId: "host-1",
          localApiConfig: createLocalApiConfig(),
          serverUrl: "http://server.test",
          serverPort: 3334,
          getConnected: () => true,
          platform,
        });
        return server.port;
      };
      // Only browser-harness's own keys from the caller: no PYTHONPATH (#3134).
      const env = { BU_NAME: "thr_a", BH_TMP_DIR: dataDir, PYTHONPATH: bin };
      let port = await listen("linux");
      const start = async (body: unknown, headers = {}) =>
        fetch(`http://localhost:${port}/browser-harness/daemon`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });

      // Only Windows needs it.
      expect((await start({ python, env })).status).toBe(404);
      port = await listen("win32");
      expect((await start({ python, env })).status).toBe(401);
      const caller = await callerHeaders(port);
      // Never from a browser page, which always sends an Origin.
      const page = { ...caller, origin: `http://localhost:${port}` };
      expect((await start({ python, env }, page)).status).toBe(403);
      const outside = path.join(bin, "..", "..", "..", "python.exe");
      for (const other of [
        outside,
        process.execPath,
        "python.exe",
        path.join(bin, "python"),
        path.join(bin, "link", "python.exe"),
      ]) {
        expect((await start({ python: other, env }, caller)).status).toBe(400);
      }
      const response = await start({ python, env }, caller);
      expect(await response.json()).toEqual({ pid: expect.any(Number) });
      await vi.waitFor(async () =>
        expect(await readFile(started, "utf8")).toBe(
          `thr_a ${process.env.PYTHONPATH || "none"} -I -X utf8 -m browser_harness.daemon\n`,
        ),
      );
    },
  );

  it("explains how to resolve a local API port collision", async () => {
    const occupied = createNetServer();
    await new Promise<void>((resolve, reject) => {
      occupied.once("error", reject);
      occupied.listen(0, "127.0.0.1", resolve);
    });
    const address = occupied.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected occupied test server to have a TCP address");
    }

    try {
      await expect(
        startLocalApiServer({
          dataDir: await tempDataDir(),
          hostId: "host-1",
          localApiConfig: createLocalApiConfig({
            bindHost: "127.0.0.1",
            port: address.port,
          }),
          serverUrl: "http://server.test",
          serverPort: 3334,
          getConnected: () => true,
        }),
      ).rejects.toThrow(
        `Host daemon local API port ${address.port} is already in use on 127.0.0.1. Choose another port with --host-daemon-port <port>.`,
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        occupied.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("lists workspace open targets and delegates target-aware open requests", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const targets: WorkspaceOpenTarget[] = [
      {
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtLine: true,
        },
        id: "vscode",
        label: "VS Code",
      },
      {
        capabilities: {
          openDirectory: true,
          openFile: false,
          openFileAtLine: false,
        },
        id: "finder",
        label: "Finder",
      },
    ];
    const listWorkspaceOpenTargets = vi.fn(async () => targets);
    const openInTarget = vi.fn(async () => undefined);

    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      devAppPort: 5173,
      getConnected: () => true,
      listWorkspaceOpenTargets,
      openInTarget,
    });
    const client = createHostDaemonLocalClient(
      `http://localhost:${server.port}`,
      await callerHeaders(server.port),
    );

    const targetsResponse = await client["workspace-open-targets"].$get({
      query: {},
    });
    await client["open-in-target"].$post({
      json: {
        context: { kind: "local" },
        columnNumber: null,
        lineNumber: null,
        path: workspacePath,
        targetId: "vscode",
      },
    });

    expect(await targetsResponse.json()).toEqual({ targets });
    expect(listWorkspaceOpenTargets).toHaveBeenCalledWith({});
    expect(openInTarget).toHaveBeenCalledWith({
      context: { kind: "local" },
      columnNumber: null,
      lineNumber: null,
      path: workspacePath,
      targetId: "vscode",
    });

    await rm(workspacePath, { recursive: true, force: true });
  });

  it("allows configured remote origins and resolves remote SSH open requests", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-client-config-"));
    await writeFile(
      path.join(dataDir, "client.json"),
      JSON.stringify({
        servers: {
          "https://remote-bb.example.test": {
            hosts: {
              host_remote: {
                sshAuthority: "devbox",
              },
            },
          },
        },
      }),
      "utf8",
    );
    const openInTarget = vi.fn(async () => undefined);

    try {
      server = await startLocalApiServer({
        dataDir,
        hostId: "host-1",
        localApiConfig: createLocalApiConfig(),
        serverUrl: "http://server.test",
        serverPort: 3334,
        devAppPort: 5173,
        getConnected: () => true,
        openInTarget,
      });
      const client = createHostDaemonLocalClient(
        `http://localhost:${server.port}`,
        await callerHeaders(server.port),
      );

      const corsResponse = await fetch(
        `http://localhost:${server.port}/workspace-open-targets?path=/tmp/file.ts`,
        {
          headers: {
            Origin: "https://remote-bb.example.test",
          },
        },
      );
      expect(corsResponse.headers.get("access-control-allow-origin")).toBe(
        "https://remote-bb.example.test",
      );

      const response = await client["open-in-target"].$post({
        json: {
          context: {
            kind: "remote-ssh",
            serverOrigin: "https://remote-bb.example.test/projects/proj_1",
            hostId: "host_remote",
          },
          columnNumber: 4,
          lineNumber: 10,
          path: "/home/me/project/src/file.ts",
          targetId: "vscode",
        },
      });

      expect(response.status).toBe(200);
      expect(openInTarget).toHaveBeenCalledWith({
        context: { kind: "remote-ssh", sshAuthority: "devbox" },
        columnNumber: 4,
        lineNumber: 10,
        path: "/home/me/project/src/file.ts",
        targetId: "vscode",
      });
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("returns setup guidance for remote SSH opens without a mapping", async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), "bb-client-config-"));
    await writeFile(
      path.join(dataDir, "client.json"),
      JSON.stringify({
        servers: {
          "https://remote-bb.example.test": {
            hosts: {},
          },
        },
      }),
      "utf8",
    );

    try {
      server = await startLocalApiServer({
        dataDir,
        hostId: "host-1",
        localApiConfig: createLocalApiConfig(),
        serverUrl: "http://server.test",
        serverPort: 3334,
        devAppPort: 5173,
        getConnected: () => true,
      });
      const client = createHostDaemonLocalClient(
        `http://localhost:${server.port}`,
        await callerHeaders(server.port),
      );

      const response = await client["open-in-target"].$post({
        json: {
          context: {
            kind: "remote-ssh",
            serverOrigin: "https://remote-bb.example.test",
            hostId: "host_missing",
          },
          columnNumber: null,
          lineNumber: null,
          path: "/home/me/project",
          targetId: "vscode",
        },
      });

      expect(response.status).toBe(400);
      expect(await response.text()).toContain(
        'Add it to client.json in the data folder: {"servers": {"https://remote-bb.example.test"',
      );
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("translates workspace opener errors to bad requests", async () => {
    const openInTarget = vi.fn(async () => {
      throw new WorkspaceOpenTargetError({
        code: "target_unavailable",
        message: "Workspace open target is unavailable: VS Code",
      });
    });
    server = await startLocalApiServer({
      dataDir: await tempDataDir(),
      hostId: "host-1",
      localApiConfig: createLocalApiConfig(),
      serverUrl: "http://server.test",
      serverPort: 3334,
      devAppPort: 5173,
      getConnected: () => true,
      openInTarget,
    });
    const client = createHostDaemonLocalClient(
      `http://localhost:${server.port}`,
      await callerHeaders(server.port),
    );

    const response = await client["open-in-target"].$post({
      json: {
        context: { kind: "local" },
        columnNumber: null,
        lineNumber: null,
        path: "/tmp/workspace",
        targetId: "vscode",
      },
    });

    expect(response.status).toBe(400);
    expect(openInTarget).toHaveBeenCalledWith({
      context: { kind: "local" },
      columnNumber: null,
      lineNumber: null,
      path: "/tmp/workspace",
      targetId: "vscode",
    });
  });
});
