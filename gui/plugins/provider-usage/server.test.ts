import { expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
} from "@cloudroom/plugin-sdk/testing";
import plugin from "./server.js";
import { buildTrajectory, recordMeasurementTrajectory, type TrajectoryHistory } from "./trajectory.js";
import type { UsageMachine, UsageSnapshot } from "./usage-schema.js";
import { usageListMethod, usageFetchMethod } from "./usage-source-contract.js";

it("keeps the weekly pace when a newer reading spans less than 2% of the week", () => {
  const hour = 3_600_000;
  const now = Date.parse("2026-12-10T12:00:00Z");
  const resetsAt = new Date(now + 84 * hour).toISOString();
  const window = { label: "Weekly", usedPercent: 30, resetsAt, cost: null };
  const machine: UsageMachine = {
    id: "host", displayName: "Host", status: "connected", error: null,
    providers: [{
      id: "codex", providerId: "codex", displayName: "Codex", accountLabel: null,
      logoUrl: null, icon: null, strings: { iconTint: null }, signInHint: "", expiredHint: "",
      usage: { status: "ok", accountEmail: null, planLabel: null, windows: [window] },
    }],
  };
  const history: TrajectoryHistory = {};
  const pace = () => buildTrajectory(history, [machine], now).series[0]?.paceRatio;
  recordMeasurementTrajectory(history, "codex", [{ ...window, usedPercent: 22 }], now - 4 * hour);
  expect(pace()).toBe(2);
  recordMeasurementTrajectory(history, "codex", [{ ...window, usedPercent: 24 }], now - 3.25 * hour);
  expect(pace()).toBe(2);
});

it("lists cheaply, fetches only the selected source/provider, preserves failed measurements, and evicts removed resources", async () => {
  let enabled = true;
  let failure = false;
  let hasWork = true;
  const rpc = vi.fn(async ({ pluginId, method, input }) => {
    if (method === usageListMethod)
      return pluginId === "pool"
        ? {
            label: "Account Pooler",
            resources: [
              {
                id: "claude",
                providerId: "claude-code",
                label: "claude@example.com",
                scope: { kind: "shared" },
              },
              {
                id: "personal",
                providerId: "codex",
                label: "personal@example.com",
                scope: { kind: "shared" },
              },
              ...(hasWork
                ? [
                    {
                      id: "work",
                      providerId: "codex",
                      label: "work@example.com",
                      scope: { kind: "shared" },
                    },
                  ]
                : []),
            ],
          }
        : {
            resources: [
              {
                id: "host",
                providerId: "codex",
                label: "Codex",
                scope: { kind: "host", hostId: "host", hostName: "Machine" },
              },
            ],
          };
    if (failure) throw new Error("Upstream failed");
    return {
      observedAt: 123,
      usage: {
        status: "ok",
        accountEmail: `${input.resourceId}@example.com`,
        planLabel: null,
        windows: [
          {
            id: "week",
            label: "Weekly",
            usedPercent: 42,
            resetsAt: null,
            model: null,
            cost: null,
          },
        ],
      },
    };
  });
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({
            id: "host",
            name: "Machine",
            status: "connected",
          }),
        ],
      },
      providers: {
        list: async () => [
          { id: "codex", displayName: "Codex", logoUrl: "/codex.svg" },
          {
            id: "claude-code",
            displayName: "Claude Code",
            logoUrl: "/claude.svg",
          },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () =>
          enabled
            ? [
                {
                  pluginId: "pool",
                  displayName: "Account Pooler",
                  method: usageListMethod,
                },
                {
                  pluginId: "local",
                  displayName: "Codex",
                  method: usageListMethod,
                },
              ]
            : [],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  const request = {
    force: false,
    machineIds: null,
    providerId: null,
    maxAgeMs: 60_000,
  };
  try {
    const listed = await host.harness.behavior.callRpc("getUsage", request);
    expect(listed).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          providers: [
            { providerId: "codex", usage: null },
            { providerId: "codex", usage: null },
            { providerId: "claude-code", usage: null },
          ],
        },
      ],
    });
    expect(
      rpc.mock.calls.every(([args]) => args.method === usageListMethod),
    ).toBe(true);
    const target = {
      ...request,
      machineIds: ["source:pool"],
      providerId: "codex",
    };
    await host.harness.behavior.callRpc("getUsage", target);
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .map(([args]) => [
          args.pluginId,
          args.input.resourceId,
          args.input.refresh,
        ]),
    ).toEqual([
      ["pool", "personal", false],
      ["pool", "work", false],
    ]);
    await host.harness.behavior.callRpc("getUsage", target);
    expect(
      rpc.mock.calls.filter(([args]) => args.method === usageFetchMethod),
    ).toHaveLength(2);
    failure = true;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: "Some usage could not be refreshed.",
          providers: [
            { usage: { status: "ok" } },
            { usage: { status: "ok" } },
            { usage: null },
          ],
        },
      ],
    });
    failure = false;
    hasWork = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", {
        ...target,
        force: true,
      }),
    ).toMatchObject({
      machines: [
        { id: "host" },
        {
          id: "source:pool",
          error: null,
          providers: [{ id: "pool:personal" }, { id: "pool:claude" }],
        },
      ],
    });
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      providerId: "claude-code",
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].input.resourceId,
    ).toBe("claude");
    await host.harness.behavior.callRpc("getUsage", {
      ...target,
      machineIds: null,
    });
    expect(
      rpc.mock.calls
        .filter(([args]) => args.method === usageFetchMethod)
        .at(-1)?.[0].pluginId,
    ).toBe("local");
    enabled = false;
    expect(
      await host.harness.behavior.callRpc("getUsage", request),
    ).toMatchObject({ machines: [{ id: "host", providers: [] }] });
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("keeps an unconfigured shared group without hosts or measurement requests", async () => {
  const rpc = vi.fn(async () => ({ label: "Account Pooler", resources: [] }));
  const host = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: { list: async () => [] },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "pool", displayName: "Pool", method: usageListMethod },
        ],
        callRpc: rpc,
      },
    },
  });
  plugin(host.bb);
  try {
    await expect(
      host.harness.behavior.callRpc("getUsage", {
        force: false,
        machineIds: null,
        providerId: null,
        maxAgeMs: 0,
      }),
    ).resolves.toEqual({
      machines: [
        {
          id: "source:pool",
          displayName: "Account Pooler",
          status: "connected",
          providers: [],
          error: null,
        },
      ],
    });
    expect(rpc).toHaveBeenCalledTimes(1);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

it("collapses known account observations per machine, preserves unknown identities, and normalizes display labels", async () => {
  // "other" has no native usage: a lookup by ID names it, never a full list.
  const listProviders = vi.fn(
    async (args?: { capability?: string; providerId?: string }) =>
      args?.providerId === "other"
        ? [{ id: "other", displayName: "Other", logoUrl: "/other.svg" }]
        : args?.capability
          ? [{ id: "codex", displayName: "Codex", logoUrl: "/codex.svg" }]
          : [],
  );
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host", status: "connected" }),
        ],
      },
      providers: { list: listProviders },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "adapter", displayName: "Adapter" },
          { pluginId: "custom", displayName: "Custom" },
        ],
        callRpc: async ({ pluginId, method }) =>
          method === usageListMethod
            ? {
                resources: [
                  {
                    id: "account",
                    providerId: "codex",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                  {
                    id: "unknown",
                    providerId: "other",
                    accountKey: null,
                    label: "same@example.com",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                ],
              }
            : {
                accountKey: "issuer:account:1",
                observedAt: 123,
                usage: {
                  status: "ok",
                  accountEmail: "same@example.com",
                  planLabel: "max",
                  plan: { id: "max", multiplier: 20 },
                  windows: [
                    {
                      id: "week",
                      kind: "weekly",
                      label: "168 hour window",
                      model: null,
                      resetsAt: null,
                      cost: null,
                      usedPercent: pluginId === "adapter" ? 42 : 81,
                    },
                  ],
                },
              },
      },
    },
  });
  try {
    plugin(bb);
    const snapshot = await harness.behavior.callRpc("getUsage", {
      force: false,
      machineIds: ["host"],
      providerId: "codex",
      maxAgeMs: 0,
    });
    expect(snapshot).toMatchObject({
      machines: [
        {
          providers: [
            {
              id: "adapter:account",
              usage: {
                planLabel: "Ultra",
                windows: [{ label: "Weekly limit", usedPercent: 42 }],
              },
            },
            {
              id: "adapter:unknown",
              displayName: "Other",
              logoUrl: "/other.svg",
              usage: null,
            },
            { id: "custom:unknown", usage: null },
          ],
        },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain("81");
    expect(
      listProviders.mock.calls.filter(
        ([args]) => !args?.capability && !args?.providerId,
      ),
    ).toHaveLength(0);
  } finally {
    await harness.lifecycle.dispose();
  }
});

// The sidebar card sends a machine without a provider; v87 fetched nothing for it.
it("fetches every provider on a selected machine when no provider is named", async () => {
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "host", status: "connected" }),
        ],
      },
      providers: { list: async () => [] },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "adapter", displayName: "Adapter" },
        ],
        callRpc: async ({ method }) =>
          method === usageListMethod
            ? {
                resources: [
                  {
                    id: "codex",
                    providerId: "codex",
                    label: "Codex",
                    scope: { kind: "host", hostId: "host", hostName: "Host" },
                  },
                ],
              }
            : {
                observedAt: 1,
                usage: {
                  status: "ok",
                  accountEmail: null,
                  planLabel: null,
                  windows: [
                    {
                      id: "week",
                      label: "Weekly",
                      usedPercent: 42,
                      resetsAt: null,
                      model: null,
                      cost: null,
                    },
                  ],
                },
              },
      },
    },
  });
  try {
    plugin(bb);
    const snapshot = await harness.behavior.callRpc("getUsage", {
      force: false,
      machineIds: ["host"],
      providerId: null,
      maxAgeMs: 120_000,
    });
    expect(snapshot).toMatchObject({
      machines: [
        {
          providers: [
            {
              id: "adapter:codex",
              usage: { status: "ok", windows: [{ usedPercent: 42 }] },
            },
          ],
        },
      ],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("reloads saved Claude usage only on a forced machine refresh", async () => {
  const windows = [{ label: "Five-hour limit", usedPercent: 98, resetsAt: null }];
  const callRpc = vi.fn(async ({ method, input }) => {
    if (method !== "accounts.list" || input.provider !== "claude-code") return [];
    return [
      {
        id: "added",
        name: "Saved",
        email: null,
        plan: "Max",
        inUse: true,
        windows: input.refresh ? [{ ...windows[0], usedPercent: 0 }] : windows,
        limitedUntil: input.refresh ? null : Date.now() + 3_600_000,
      },
    ];
  });
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      hosts: { list: async () => [makeHostResponse({ id: "here", status: "connected" })] },
      providers: {
        list: async () => [{ id: "claude-code", displayName: "Claude Code", logoUrl: null }],
      },
      plugins: {
        experimental_discoverRpc: async ({ method } = {}) =>
          method === "accounts.list"
            ? [{ pluginId: "accounts", method, displayName: "Accounts" }]
            : [],
        callRpc,
      },
    },
  });
  plugin(bb);
  const request = { providerId: null, machineIds: ["here"], maxAgeMs: 0 };
  try {
    const panel = (force: boolean) => harness.callRpc("getUsage", { ...request, force });
    expect(await panel(false)).toMatchObject({
      machines: [
        {
          providers: [
            {
              usage: {
                windows: [{ usedPercent: 98 }, { label: "Limit hit", usedPercent: 100 }],
              },
            },
          ],
        },
      ],
    });
    expect(await panel(true)).toMatchObject({
      machines: [
        {
          providers: [
            {
              usage: {
                windows: [{ usedPercent: 0 }],
              },
            },
          ],
        },
      ],
    });
    await harness.callRpc("getUsage", { ...request, force: true, machineIds: ["source:pool"] });
    expect(callRpc.mock.calls.filter(([{ input }]) => input.refresh)).toHaveLength(1);
  } finally {
    await harness.dispose();
  }
});

it("persists ok measurements, rolls expired windows, survives unloaded plugins, and prefers fresh native bars on skipLocal", async () => {
  const pastReset = new Date(Date.now() - 60_000).toISOString();
  const savedKey = JSON.stringify(["provider-claude-code", "mac-claude"]);
  const savedMeasurement = {
    accountKey: "anthropic:account:1",
    observedAt: Date.now() - 120_000,
    usage: {
      status: "ok",
      accountEmail: "scott@example.com",
      planLabel: "Max",
      plan: { id: "max", multiplier: 5 },
      windows: [
        {
          id: "0:five",
          kind: "five-hour",
          label: "Five-hour limit",
          model: null,
          usedPercent: 85,
          resetsAt: pastReset,
          cost: null,
        },
      ],
      credits: null,
    },
  };
  let pluginLoaded = false;
  let fetchFails = true;
  let nativePercent = 42;
  let macAccountWindows: { label: string; usedPercent: number; resetsAt: number | null }[] = [];
  const callRpc = vi.fn(async ({ method, input }) => {
    if (method === usageListMethod) {
      return {
        resources: [
          {
            id: "mac-claude",
            providerId: "claude-code",
            label: "Claude Code",
            scope: { kind: "host", hostId: "here", hostName: "Mac" },
          },
        ],
      };
    }
    if (method === "accounts.list") {
      if (input.provider !== "claude-code") return [];
      return [
        {
          id: "local",
          name: "This Mac",
          email: "scott@example.com",
          plan: "Max",
          inUse: true,
          windows: macAccountWindows,
          limitedUntil: null,
        },
        {
          id: "added",
          name: "Backup",
          email: "backup@example.com",
          plan: "Pro",
          inUse: false,
          windows: [{ label: "Five-hour limit", usedPercent: 10, resetsAt: null }],
          limitedUntil: null,
        },
      ];
    }
    if (fetchFails) throw new Error("HTTP 429");
    return {
      ...savedMeasurement,
      observedAt: Date.now(),
      usage: {
        ...savedMeasurement.usage,
        windows: [
          {
            ...savedMeasurement.usage.windows[0]!,
            usedPercent: nativePercent,
            resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        ],
      },
    };
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      hosts: { list: async () => [makeHostResponse({ id: "here", status: "connected" })] },
      providers: {
        list: async () => [{ id: "claude-code", displayName: "Claude Code", logoUrl: null }],
      },
      plugins: {
        experimental_discoverRpc: async ({ method } = {}) => {
          if (method === "accounts.list")
            return [{ pluginId: "accounts", method, displayName: "Accounts" }];
          return pluginLoaded
            ? [{ pluginId: "provider-claude-code", method: usageListMethod, displayName: "Claude" }]
            : [];
        },
        callRpc,
      },
    },
  });
  try {
    await bb.storage.kv.set("measurements:v1", { [savedKey]: savedMeasurement });
    plugin(bb);
    // 1. Before provider-claude-code finishes loading, saved KV is NOT wiped.
    await harness.callRpc("getUsage", {
      force: false,
      machineIds: ["here"],
      providerId: null,
      maxAgeMs: 60_000,
    });
    expect(await bb.storage.kv.get("measurements:v1")).toHaveProperty(savedKey);

    // 2. Once loaded, hydrated measurement returns immediately (stale-while-revalidate) with expired window rolled to 0%.
    pluginLoaded = true;
    const immediate = await harness.callRpc("getUsage", {
      force: false,
      machineIds: ["here"],
      providerId: null,
      maxAgeMs: 60_000,
    });
    expect(immediate).toMatchObject({
      machines: [
        {
          error: null,
          providers: expect.arrayContaining([
            expect.objectContaining({
              accountId: "local",
              usage: expect.objectContaining({
                status: "ok",
                accountEmail: "scott@example.com",
                windows: [
                  expect.objectContaining({ usedPercent: 0, resetsAt: null }),
                ],
              }),
            }),
          ]),
        },
      ],
    });
    // Background refresh failure is recorded without wiping the saved bars.
    await vi.waitFor(async () => {
      const afterBgFailure = await harness.callRpc("getUsage", {
        force: false,
        machineIds: ["here"],
        providerId: null,
        maxAgeMs: 60_000,
      });
      expect(afterBgFailure).toMatchObject({
        machines: [{ error: "Some usage could not be refreshed." }],
      });
    });

    // 3. Forced reload succeeds natively -> passes skipLocal: true and keeps fresh native 42% (not accounts' stale 99%).
    macAccountWindows = [{ label: "Five-hour limit", usedPercent: 99, resetsAt: null }];
    fetchFails = false;
    nativePercent = 42;
    const afterReload = await harness.callRpc("getUsage", {
      force: true,
      machineIds: ["here"],
      providerId: null,
      maxAgeMs: 0,
    });
    expect(afterReload).toMatchObject({
      machines: [
        {
          error: null,
          providers: expect.arrayContaining([
            expect.objectContaining({
              accountId: "local",
              usage: expect.objectContaining({
                status: "ok",
                windows: [expect.objectContaining({ usedPercent: 42 })],
              }),
            }),
          ]),
        },
      ],
    });
    expect(
      callRpc.mock.calls.some(
        ([{ method, input }]) =>
          method === "accounts.list" &&
          input.provider === "claude-code" &&
          input.refresh === true &&
          input.skipLocal === true,
      ),
    ).toBe(true);
  } finally {
    await harness.dispose();
  }
});

// F#5405: two services on one agent keep their own names, even with a blank email.
it("keeps a host resource label that differs from its provider name", async () => {
  const resource = (id: string, label: string) => ({
    id,
    providerId: "acp-opencode",
    label,
    scope: { kind: "host", hostId: "host", hostName: "Host" },
  });
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: null }) },
      hosts: {
        list: async () => [makeHostResponse({ id: "host", status: "connected" })],
      },
      providers: {
        list: async () => [
          { id: "acp-opencode", displayName: "OpenCode", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async () => [
          { pluginId: "adapter", displayName: "Adapter" },
        ],
        callRpc: async ({ method }) =>
          method === usageListMethod
            ? {
                resources: [
                  resource("same", "opencode"),
                  resource("ollama", "Ollama Cloud"),
                ],
              }
            : {
                observedAt: 1,
                usage: { status: "ok", accountEmail: "", planLabel: null, windows: [] },
              },
      },
    },
  });
  try {
    plugin(bb);
    const snapshot = await harness.behavior.callRpc("getUsage", {
      force: false,
      machineIds: ["host"],
      providerId: null,
      maxAgeMs: 0,
    });
    expect(snapshot).toMatchObject({
      machines: [
        {
          providers: [
            { id: "adapter:same", accountLabel: null },
            { id: "adapter:ollama", accountLabel: "Ollama Cloud" },
          ],
        },
      ],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("shows an added Antigravity account's read error and reads it again on Reload (#3647)", async () => {
  const callRpc = vi.fn(async ({ method, input }) =>
    method !== "accounts.list" || input.provider !== "acp-antigravity"
      ? []
      : [
          {
            id: "added",
            name: null,
            email: "added@example.com",
            plan: "Pro",
            inUse: true,
            limitedUntil: null,
            error: input.refresh
              ? null
              : "Antigravity didn't report this account's limits.",
            windows: input.refresh
              ? [{ label: "Five-hour limit", usedPercent: 40, resetsAt: null }]
              : [],
          },
        ],
  );
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "here", status: "connected" }),
        ],
      },
      providers: {
        list: async () => [
          { id: "acp-antigravity", displayName: "Antigravity", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async ({ method } = {}) =>
          method === "accounts.list"
            ? [{ pluginId: "accounts", method, displayName: "Accounts" }]
            : [],
        callRpc,
      },
    },
  });
  plugin(bb);
  const panel = async (force: boolean) =>
    (
      (await harness.callRpc("getUsage", {
        force,
        providerId: null,
        machineIds: ["here"],
        maxAgeMs: 0,
      })) as UsageSnapshot
    ).machines[0]!.providers.find((provider) => provider.accountId === "added")
      ?.usage;
  try {
    expect(await panel(false)).toEqual({
      status: "error",
      message: "Antigravity didn't report this account's limits.",
    });
    expect(await panel(true)).toMatchObject({
      status: "ok",
      windows: [{ usedPercent: 40 }],
    });
  } finally {
    await harness.dispose();
  }
});

it("shows Claude's sign-in guidance over a stale login state, never over bars, and drops it when it goes stale (#4667)", async () => {
  const guidance =
    "This Claude login is a long-lived token that can't read usage. Sign in to Claude Code again (claude auth login) to see it.";
  const measured = (usage: object) => ({
    accountKey: null,
    observedAt: null,
    usage,
  });
  let reply: object = measured({ status: "unauthenticated" });
  let listed = true;
  const callRpc = vi.fn(async ({ method }) => {
    if (method === usageListMethod)
      return {
        resources: listed
          ? [
              {
                id: "r",
                providerId: "claude-code",
                label: "Claude Code",
                scope: { kind: "host", hostId: "here", hostName: "Here" },
              },
            ]
          : [],
      };
    return typeof reply === "function" ? reply() : reply;
  });
  const { bb, harness } = createFakePluginHost({
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "here", status: "connected" }),
        ],
      },
      providers: {
        list: async () => [
          { id: "claude-code", displayName: "Claude Code", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async ({ method } = {}) =>
          method === usageListMethod
            ? [
                {
                  pluginId: "provider-claude-code",
                  method,
                  displayName: "Claude Code",
                },
              ]
            : [],
        callRpc,
      },
    },
  });
  plugin(bb);
  const panel = async (force = true) =>
    (
      (await harness.callRpc("getUsage", {
        force,
        providerId: null,
        machineIds: ["here"],
        maxAgeMs: 0,
      })) as UsageSnapshot
    ).machines[0]!;
  const bars = (usedPercent: number) => ({
    ...measured({
      status: "ok",
      accountEmail: null,
      planLabel: "Max",
      windows: [
        {
          id: "w",
          label: "Weekly limit",
          usedPercent,
          resetsAt: null,
          model: null,
          cost: null,
        },
      ],
    }),
    observedAt: Date.now(),
  });
  const sign = { status: "error", message: guidance };
  const weekly = (usedPercent: number) => ({
    usage: { status: "ok", windows: [{ usedPercent }] },
  });
  try {
    expect(await panel()).toMatchObject({
      providers: [{ usage: { status: "unauthenticated" } }],
    });
    reply = measured({ ...sign, accountEmail: null, planLabel: null });
    expect(await panel()).toMatchObject({
      error: null,
      providers: [{ usage: sign }],
    });
    reply = measured({
      status: "error",
      accountEmail: null,
      planLabel: null,
      message: "HTTP 500",
    });
    expect(await panel()).toMatchObject({
      error: "Some usage could not be refreshed.",
      providers: [{ usage: null }],
    });
    reply = bars(10);
    await panel();
    reply = measured({ ...sign, accountEmail: null, planLabel: null });
    expect(await panel()).toMatchObject({
      error: "Some usage could not be refreshed.",
      providers: [weekly(10)],
    });
    // Removed while its first read runs: the late guidance is not kept, so its return reads afresh.
    listed = false;
    await panel();
    listed = true;
    let answer: (value: object) => void = () => {};
    let asked = () => {};
    const reading = new Promise<void>((resolve) => (asked = resolve));
    reply = () => {
      asked();
      return new Promise((resolve) => (answer = resolve));
    };
    const first = panel();
    await reading;
    listed = false;
    await panel();
    answer(measured({ ...sign, accountEmail: null, planLabel: null }));
    await first;
    listed = true;
    reply = bars(20);
    expect(await panel(false)).toMatchObject({ providers: [weekly(20)] });
  } finally {
    await harness.dispose();
  }
});

it("keeps remote machines on their own Claude/Antigravity logins while preserving token-only Claude, Codex, and Cursor accounts", async () => {
  type AccountRow = {
    id: string;
    name: string | null;
    email: string | null;
    plan: string | null;
    inUse: boolean;
    limitedLogin?: boolean;
    remoteReady?: boolean;
    limitedUntil: number | null;
    windows: { label: string; usedPercent: number; resetsAt: number | null }[];
  };
  let claudeAccounts: AccountRow[] = [
    {
      id: "local",
      name: null,
      email: "danielcor@gmail.com",
      plan: "Max",
      inUse: true,
      limitedLogin: false,
      limitedUntil: null,
      windows: [{ label: "Five-hour limit", usedPercent: 0, resetsAt: null }],
    },
    {
      id: "peakbot",
      name: null,
      email: "daniel@peakbot.com",
      plan: "Max",
      inUse: false,
      limitedLogin: false,
      limitedUntil: null,
      windows: [{ label: "Five-hour limit", usedPercent: 100, resetsAt: null }],
    },
  ];
  const makeMeasurement = (email: string, usedPercent: number) => ({
    observedAt: Date.now(),
    usage: {
      status: "ok",
      accountEmail: email,
      planLabel: "Max",
      windows: [
        {
          id: "five",
          kind: "five-hour",
          label: "Five-hour limit",
          model: null,
          usedPercent,
          resetsAt: null,
          cost: null,
        },
      ],
    },
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "provider-usage",
    sdk: {
      system: { config: async () => ({ primaryHostId: "here" }) },
      hosts: {
        list: async () => [
          makeHostResponse({ id: "here", name: "This Computer", status: "connected" }),
          makeHostResponse({ id: "wsl", name: "WSL", status: "connected" }),
        ],
      },
      providers: {
        list: async () => [
          { id: "claude-code", displayName: "Claude Code", logoUrl: null },
          { id: "codex", displayName: "Codex", logoUrl: null },
          { id: "acp-cursor", displayName: "Cursor", logoUrl: null },
          { id: "acp-antigravity", displayName: "Antigravity", logoUrl: null },
        ],
      },
      plugins: {
        experimental_discoverRpc: async ({ method } = {}) =>
          method === "accounts.list"
            ? [{ pluginId: "accounts", method, displayName: "Accounts" }]
            : [{ pluginId: "host-usage", method: usageListMethod, displayName: "Host" }],
        callRpc: async ({ method, input }) => {
          if (method === usageListMethod) {
            return {
              resources: [
                {
                  id: "here-claude",
                  providerId: "claude-code",
                  label: "Claude Code",
                  scope: { kind: "host", hostId: "here", hostName: "This Computer" },
                },
                {
                  id: "wsl-claude",
                  providerId: "claude-code",
                  label: "Claude Code",
                  scope: { kind: "host", hostId: "wsl", hostName: "WSL" },
                },
                {
                  id: "wsl-codex",
                  providerId: "codex",
                  label: "Codex",
                  scope: { kind: "host", hostId: "wsl", hostName: "WSL" },
                },
                {
                  id: "wsl-cursor",
                  providerId: "acp-cursor",
                  label: "Cursor",
                  scope: { kind: "host", hostId: "wsl", hostName: "WSL" },
                },
                {
                  id: "wsl-agy",
                  providerId: "acp-antigravity",
                  label: "Antigravity",
                  scope: { kind: "host", hostId: "wsl", hostName: "WSL" },
                },
              ],
            };
          }
          if (method === usageFetchMethod) {
            const resourceId = (input as { resourceId?: string } | undefined)?.resourceId;
            if (resourceId === "here-claude") return makeMeasurement("danielcor@gmail.com", 0);
            if (resourceId === "wsl-claude") return makeMeasurement("daniel@peakbot.com", 100);
            if (resourceId === "wsl-codex") return makeMeasurement("wsl-codex@example.com", 10);
            if (resourceId === "wsl-cursor") return makeMeasurement("wsl-cursor@example.com", 20);
            return makeMeasurement("wsl-agy@example.com", 30);
          }
          if (method === "accounts.list") {
            const provider = (input as { provider?: string } | undefined)?.provider;
            if (provider === "claude-code") return claudeAccounts;
            if (provider === "codex") {
              return [
                { id: "local", name: null, email: "mac-codex@example.com", plan: null, inUse: false, limitedUntil: null, windows: [] },
                { id: "codex-2", name: null, email: "added-codex@example.com", plan: "Pro", inUse: true, limitedUntil: null, windows: [] },
              ];
            }
            if (provider === "acp-cursor") {
              return [
                { id: "local", name: null, email: "mac-cursor@example.com", plan: null, inUse: false, limitedUntil: null, windows: [] },
                { id: "cursor-2", name: null, email: "added-cursor@example.com", plan: "Pro", inUse: true, limitedUntil: null, windows: [] },
              ];
            }
            if (provider === "acp-antigravity") {
              return [
                { id: "local", name: null, email: "mac-agy@example.com", plan: null, inUse: false, limitedUntil: null, windows: [] },
                { id: "agy-2", name: null, email: "added-agy@example.com", plan: "Pro", inUse: true, limitedUntil: null, windows: [] },
              ];
            }
          }
          return [];
        },
      },
    },
  });
  try {
    plugin(bb);
    const load = () =>
      harness.callRpc("getUsage", {
        force: false,
        machineIds: ["here", "wsl"],
        providerId: null,
        maxAgeMs: 60_000,
      }) as Promise<UsageSnapshot>;

    // Daniel's case: WSL's own Claude login matches an added profile-backed account.
    const first = await load();
    const wsl = first.machines.find((m) => m.id === "wsl")!;
    const here = first.machines.find((m) => m.id === "here")!;

    const wslClaude = wsl.providers.filter((p) => p.providerId === "claude-code");
    expect(wslClaude).toHaveLength(1);
    expect(wslClaude[0]).toMatchObject({
      id: "host-usage:wsl-claude",
      accountLabel: null,
      inUse: true,
      usage: { status: "ok", accountEmail: "daniel@peakbot.com" },
    });
    expect(wslClaude[0]!.accountId).toBeUndefined();

    // Primary still gets both Claude accounts in its switcher.
    expect(here.providers.filter((p) => p.providerId === "claude-code")).toMatchObject([
      { accountId: "local", inUse: true },
      { accountId: "peakbot", accountLabel: "daniel@peakbot.com", inUse: false },
    ]);

    // Antigravity added accounts are dropped from remote WSL; Codex and Cursor stay.
    const wslAgy = wsl.providers.filter((p) => p.providerId === "acp-antigravity");
    expect(wslAgy).toHaveLength(1);
    expect(wslAgy[0]!.accountId).toBeUndefined();
    expect(wsl.providers.filter((p) => p.providerId === "codex")).toMatchObject([
      { accountId: "local", inUse: false },
      { accountId: "codex-2", accountLabel: "added-codex@example.com", inUse: true },
    ]);
    expect(wsl.providers.filter((p) => p.providerId === "acp-cursor")).toMatchObject([
      { accountId: "local", inUse: false },
      { accountId: "cursor-2", accountLabel: "added-cursor@example.com", inUse: true },
    ]);

    // Switching primary to the profile-backed Claude account still leaves WSL on its own row (inUse: true).
    claudeAccounts = [
      { ...claudeAccounts[0]!, inUse: false },
      { ...claudeAccounts[1]!, inUse: true },
    ];
    const afterProfileSwitch = await load();
    const wslAfterProfile = afterProfileSwitch.machines
      .find((m) => m.id === "wsl")!
      .providers.filter((p) => p.providerId === "claude-code");
    expect(wslAfterProfile).toHaveLength(1);
    expect(wslAfterProfile[0]).toMatchObject({
      id: "host-usage:wsl-claude",
      inUse: true,
      usage: { status: "ok", accountEmail: "daniel@peakbot.com" },
    });
    expect(wslAfterProfile[0]!.accountId).toBeUndefined();

    // A token-only Claude account (!account.profile -> limitedLogin: true) still applies on remote WSL.
    claudeAccounts = [
      { ...claudeAccounts[0]!, inUse: false },
      { ...claudeAccounts[1]!, inUse: false },
      {
        id: "token-only",
        name: null,
        email: "legacy@example.com",
        plan: "Pro",
        inUse: true,
        limitedLogin: true,
        limitedUntil: null,
        windows: [{ label: "Five-hour limit", usedPercent: 25, resetsAt: null }],
      },
    ];
    const withTokenOnly = await load();
    const wslWithToken = withTokenOnly.machines
      .find((m) => m.id === "wsl")!
      .providers.filter((p) => p.providerId === "claude-code");
    expect(wslWithToken).toMatchObject([
      {
        id: "accounts:token-only",
        accountId: "token-only",
        accountLabel: "legacy@example.com",
        inUse: true,
      },
    ]);

    // When both primary's local login (Cloud-approved) and added account are remoteReady, WSL shows both without duplicating daniel@peakbot.com.
    claudeAccounts = [
      { ...claudeAccounts[0]!, inUse: true, remoteReady: true },
      { ...claudeAccounts[1]!, inUse: false, remoteReady: true },
    ];
    const withRemoteReady = await load();
    const wslRemoteReady = withRemoteReady.machines
      .find((m) => m.id === "wsl")!
      .providers.filter((p) => p.providerId === "claude-code");
    expect(wslRemoteReady).toMatchObject([
      {
        id: "accounts:local",
        accountId: "local",
        accountLabel: "danielcor@gmail.com",
        inUse: true,
      },
      {
        id: "accounts:peakbot",
        accountId: "peakbot",
        accountLabel: "daniel@peakbot.com",
        inUse: false,
      },
    ]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
