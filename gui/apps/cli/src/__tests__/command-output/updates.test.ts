import { describe, expect, it, vi } from "vitest";
import type { Host } from "@cloudroom/domain";
import type { HostProviderCliStatusResponse } from "@cloudroom/server-contract";
import {
  collectLogPayloads,
  runCommand,
  setupCommandOutputTestEnvironment,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerUpdatesCommands } from "../../commands/updates.js";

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
    machineProviderId: null,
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

const version = {
  currentVersion: "0.0.32",
  latestVersion: "0.0.33",
  source: "npm" as const,
  updateAvailable: true,
  isDevelopment: false,
  upgradeCommand: "npx bb-app@latest",
};

function providerStatus(args: {
  codexNeedsUpdate: boolean;
}): HostProviderCliStatusResponse {
  const base = {
    executablePath: "/usr/local/bin/cli",
    installed: true,
    installSource: "npmGlobal" as const,
    minimumSupportedVersion: null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    versionUnsupported: false,
  };
  return {
    codex: {
      ...base,
      displayName: "Codex",
      executableName: "codex",
      currentVersion: "0.140.0",
      latestVersion: args.codexNeedsUpdate ? "0.141.0" : "0.140.0",
      needsUpdate: args.codexNeedsUpdate,
      installAction: args.codexNeedsUpdate
        ? {
            kind: "update" as const,
            label: "Update" as const,
            command: "codex update",
          }
        : null,
    },
    "claude-code": {
      ...base,
      displayName: "Claude Code",
      executableName: "claude",
      currentVersion: "2.0.14",
      latestVersion: "2.0.14",
      needsUpdate: false,
      installAction: null,
    },
    "acp-cursor": {
      ...base,
      displayName: "Cursor",
      executableName: "agent",
      currentVersion: null,
      latestVersion: null,
      installed: false,
      needsUpdate: false,
      installAction: null,
    },
  };
}

describe("room-cli updates command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerUpdatesCommands(program, () => "http://server");

  it("room-cli updates renders bb-app and per-machine provider rows", async () => {
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () =>
        providerStatus({ codexNeedsUpdate: true }),
      ),
    });

    await runCommand(["updates"], register);

    const output = collectLogPayloads(vi.mocked(console.log)).join("\n");
    expect(output).toContain("bb-app");
    expect(output).toContain("0.0.32 -> 0.0.33");
    expect(output).toContain("Update available (run: npx bb-app@latest)");
    expect(output).toContain("workstation · Codex");
    expect(output).toContain("0.140.0 -> 0.141.0");
    expect(output).toContain("workstation · Claude Code");
    expect(output).toContain("Up to date");
    expect(output).toContain("laptop");
    expect(output).toContain("offline");
  });

  it("room-cli updates --json prints the aggregate", async () => {
    const status = providerStatus({ codexNeedsUpdate: false });
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () => status),
    });

    await runCommand(["updates", "--json"], register);

    const payload = JSON.parse(
      String(vi.mocked(console.log).mock.calls[0]?.[0]),
    );
    expect(payload.app).toEqual(version);
    expect(payload.machines).toHaveLength(2);
    expect(payload.machines[0].providerStatus).toEqual(status);
    expect(payload.machines[1].providerStatus).toBeNull();
  });

  it("room-cli updates names the side a rejected daemon protocol needs updated", async () => {
    const offline = hosts[1]!;
    const rejected: Host[] = [
      {
        ...offline,
        id: "host-old",
        name: "old-mac",
        lastRejectedProtocolVersion: 240,
      },
      {
        ...offline,
        id: "host-new",
        name: "new-mac",
        lastRejectedProtocolVersion: 242,
      },
      offline,
    ];
    vi.mocked(globalThis.fetch).mockImplementation(async (input) =>
      String(input).endsWith("/install/version")
        ? Response.json({ version: "0.0.182", protocolVersion: 241 })
        : Response.json({}, { status: 404 }),
    );
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => rejected),
    });

    await runCommand(["updates"], register);
    const lines = collectLogPayloads(vi.mocked(console.log))
      .join("\n")
      .split("\n");
    expect(lines.find((l) => l.startsWith("old-mac"))).toMatch(
      /daemon protocol 240 · server 241 +offline: daemon needs update \(retry on the server's computer: room-cli machine retry-update host-old; log: logs\/host-daemon\*\.log on that machine\)$/,
    );
    expect(lines.find((l) => l.startsWith("new-mac"))).toMatch(
      /daemon protocol 242 · server 241 +offline: server needs update/,
    );
    expect(lines.find((l) => l.startsWith("laptop"))).toMatch(
      /^laptop +- +offline$/,
    );

    vi.mocked(console.log).mockClear();
    await runCommand(["updates", "--json"], register);
    const payload = JSON.parse(
      String(vi.mocked(console.log).mock.calls[0]?.[0]),
    );
    expect(payload.machines[0].protocolUpdate).toEqual({
      daemonProtocolVersion: 240,
      serverProtocolVersion: 241,
      needsUpdate: "daemon",
    });
    expect(payload.machines[1].protocolUpdate.needsUpdate).toBe("server");
    expect(payload.machines[2].protocolUpdate).toBeNull();
  });

  it("room-cli updates keeps a rejected protocol when the server doesn't report its own", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValue(
      new Error("connection reset"),
    );
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => [
        { ...hosts[1]!, lastRejectedProtocolVersion: 240 },
      ]),
    });

    await runCommand(["updates"], register);
    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toMatch(
      /daemon protocol 240 · server unknown +offline: daemon protocol rejected \(server protocol unknown\)/,
    );
  });

  it("room-cli updates --json reports no protocol update for a host from a server without lastRejectedProtocolVersion", async () => {
    const { lastRejectedProtocolVersion: _omitted, ...legacy } = hosts[1]!;
    vi.mocked(globalThis.fetch).mockImplementation(async (input) =>
      String(input).endsWith("/install/version")
        ? Response.json({ protocolVersion: 241 })
        : Response.json({}, { status: 404 }),
    );
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => [legacy]),
    });

    await runCommand(["updates", "--json"], register);
    const payload = JSON.parse(
      String(vi.mocked(console.log).mock.calls[0]?.[0]),
    );
    // Before #3730 this read as "server needs update" with no daemon version.
    expect(payload.machines[0].protocolUpdate).toBeNull();
  });

  it("room-cli updates apply runs each available provider update", async () => {
    const install = vi.fn(
      async () =>
        new Response(
          [
            JSON.stringify({
              type: "started",
              provider: "codex",
              actionKind: "update",
              command: "codex update",
            }),
            JSON.stringify({
              type: "completed",
              provider: "codex",
              success: true,
              exitCode: 0,
              signal: null,
            }),
          ].join("\n"),
          { status: 200 },
        ),
    );
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () =>
        providerStatus({ codexNeedsUpdate: true }),
      ),
      "v1.hosts.:id.provider-clis.install.$post": install,
    });

    await runCommand(["updates", "apply"], register);

    expect(install).toHaveBeenCalledOnce();
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Codex on workstation: running update…",
      "Codex on workstation: done",
    ]);
  });

  it("room-cli updates apply judges each provider by its last attempt", async () => {
    const status = providerStatus({ codexNeedsUpdate: true });
    status["acp-cursor"].installAction = status.codex.installAction;
    const x = "x".repeat(400);
    const attempt = (provider: string, text: string, exitCode: number) =>
      [
        { type: "started", provider, command: "install" },
        { type: "output", provider, stream: "stderr", text },
        {
          type: "completed",
          provider,
          exitCode,
          signal: null,
          success: !exitCode,
        },
      ].map((event) => JSON.stringify(event));
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () => status),
      "v1.hosts.:id.provider-clis.install.$post": vi.fn(
        async (input: { json: { provider: string } }) =>
          new Response(
            (input.json.provider === "codex"
              ? [...attempt("codex", "EACCES", 1), ...attempt("codex", "ok", 0)]
              : attempt(
                  "acp-cursor",
                  `\x1b[31mNode.js\x1b]52;c;eA==\x07 is\x9b2J\x90q\n${x}\x07${x}\x1b\\ required.\x9d0;\n${x}\x07\x1b[0m\n`,
                  1,
                )
            ).join("\n"),
          ),
      ),
    });

    try {
      process.exitCode = 0;
      await runCommand(["updates", "apply", "--json"], register);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).results,
    ).toMatchObject([
      { provider: "codex", success: true, message: null },
      {
        provider: "acp-cursor",
        success: false,
        message: "Node.js is required.",
      },
    ]);

    vi.mocked(console.log).mockClear();
    await runCommand(["updates", "apply"], register).catch(() => {});
    expect(collectLogPayloads(vi.mocked(console.log))).toContain(
      "Cursor on workstation: failed (Node.js is required.)",
    );
  });

  it("room-cli updates apply reports when everything is current", async () => {
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () =>
        providerStatus({ codexNeedsUpdate: false }),
      ),
    });

    await runCommand(["updates", "apply"], register);

    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "Everything is up to date.",
    ]);
  });

  it("room-cli updates reports but does not apply manual provider updates", async () => {
    const status = providerStatus({ codexNeedsUpdate: true });
    status.codex.installAction = null;
    stubServerApi({
      "v1.system.version.$get": vi.fn(async () => version),
      "v1.hosts.$get": vi.fn(async () => hosts),
      "v1.hosts.:id.provider-clis.status.$get": vi.fn(async () => status),
    });

    await runCommand(["updates"], register);
    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "Update in terminal",
    );

    vi.mocked(console.log).mockClear();
    await runCommand(["updates", "apply"], register);
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "No updates cloudroom can apply. Run room-cli updates status for manual updates.",
    ]);
  });
});
