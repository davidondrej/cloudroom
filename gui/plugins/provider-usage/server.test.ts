import { expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
} from "@cloudroom/plugin-sdk/testing";
import plugin from "./server.js";
import { usageListMethod, usageFetchMethod } from "./usage-source-contract.js";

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
