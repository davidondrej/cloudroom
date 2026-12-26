import { registerUsageSource } from "./src/usage-source.js";
import type {
  RoomPluginApi,
  PluginProviderDeclaration,
} from "@cloudroom/plugin-sdk";
import type { AcpAgentProbe } from "@cloudroom/plugin-sdk/provider-bridge/acp";
import { z } from "zod";
import { type AcpAgentDefinition } from "./src/agents.js";
import { resolveConfiguredAcpAgents } from "./src/configured-agents.js";
import {
  acpHostContract,
  antigravityLoginRpcContract,
} from "./src/contract.js";
import { acpProviderDeclaration } from "./src/declaration.js";
import { applyAcpAgentProbe } from "./src/probe-capabilities.js";
import {
  KNOWN_ACP_AGENTS,
  RESERVED_ACP_PROVIDER_IDS,
} from "./src/known-agents.js";
import { readLegacyCustomAcpAgents } from "./src/legacy-config.js";

const CUSTOM_AGENTS_SETTING_DESCRIPTION =
  "A JSON array of ACP agents to add. Each entry needs id, displayName and command; see the guide for the optional fields.";

const PROBEABLE_ACP_AGENTS = KNOWN_ACP_AGENTS.filter(
  (agent) => (agent.fork ?? "none") !== "none",
);

const HOST_POLL_INTERVAL_MS = 5_000;

async function sleepUntilAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });
}

export default async function acpProvidersPlugin(
  room: RoomPluginApi,
): Promise<void> {
  registerUsageSource(room);
  const antigravityAi = room.experimental_aiServices.register({
    id: "acp-antigravity",
    displayName: "Antigravity",
    kinds: ["inference"],
  });
  // Only an explicit Cloud Credits selection gets a scoped inference grant.
  room.providers.experimental_contributeEnv("acp-dsh", async ({ model, threadId }) => {
    if (!threadId || model !== '["cloudroom-credits","deepseek-v4.1-flash-1214"]') return [];
    const grant = await room.sdk.cloudroom.inference().catch((error: unknown) => {
      const status = z.object({ status: z.number() }).safeParse(error).data?.status;
      const message = status === 401 ? "Sign in to Cloudroom to use Cloud Credits."
        : status === 403 ? "Cloud Credits are unavailable for this account."
        : "Cloud Credits are temporarily unavailable. Try again.";
      throw Object.assign(new Error(message), { name: "ProviderLoginError" });
    });
    const { token, baseUrl } = z.object({ token: z.string().min(1), baseUrl: z.string().url() }).parse(grant);
    return [
      { name: "CLOUDROOM_DSH_KEY", value: token, reason: "Cloudroom inference" },
      { name: "CLOUDROOM_DSH_URL", value: baseUrl, reason: "Cloudroom inference" },
    ];
  });
  // The ACP skill is only useful in ACP threads: every provider but the three with their own plugin.
  room.agents.configure(({ provider }) => ({ tools: [], skills: ["claude-code", "codex", "pi"].includes(provider.id) ? [] : ["acp-provider"] }));
  const host = room.hosts.experimental_client({ contract: acpHostContract });
  // Settings → Agents → Accounts' Sign in with Google for Antigravity, on the machine it runs on.
  room.rpc.register(antigravityLoginRpcContract, {
    async antigravityAccount({ hostId, ...input }) {
      const target = hostId ?? (await room.sdk.system.config()).primaryHostId;
      if (!target) throw new Error("No local machine is connected.");
      return {
        // Starting a login can take a 15s status check plus 20s to get the link.
        ...(await host.call("antigravityLogin", input, { hostId: target, timeoutMs: 60_000 })),
        host_id: target,
      };
    },
  });
  const settings = room.settings.define({
    customAgents: {
      type: "string",
      label: "Custom agents",
      description: CUSTOM_AGENTS_SETTING_DESCRIPTION,
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, context) => {
        const { warnings } = resolveConfiguredAcpAgents({
          settingValue: value,
          legacyEntries: [],
          reservedProviderIds: RESERVED_ACP_PROVIDER_IDS,
          shippedAgents: KNOWN_ACP_AGENTS,
        });
        const errors = warnings.map((warning) => {
          if (warning.includes("not valid JSON")) {
            return "Custom agents must be valid JSON.";
          }
          if (warning.includes("must be a JSON array")) {
            return "Custom agents must be a JSON array.";
          }
          return warning.replace(/^ACP custom agent setting: /u, "");
        });
        if (errors.length > 0) {
          context.addIssue({ code: "custom", message: errors.join(" ") });
        }
      }),
      default: "",
    },
  });

  const registered = new Map<string, { key: string; dispose(): void }>();

  const narrowed = new Map<string, AcpAgentDefinition>();
  let configuredAgents: readonly AcpAgentDefinition[] = [];

  function desiredAgents(): AcpAgentDefinition[] {
    const configuredIds = new Set(configuredAgents.map((agent) => agent.id));
    return [
      ...KNOWN_ACP_AGENTS.filter((agent) => !configuredIds.has(agent.id)).map(
        (agent) => narrowed.get(agent.id) ?? agent,
      ),
      ...configuredAgents,
    ];
  }

  function register(declaration: PluginProviderDeclaration): void {
    try {
      const { dispose } = room.providers.register(declaration);
      registered.set(declaration.id, {
        key: JSON.stringify(declaration),
        dispose,
      });
    } catch (error) {
      room.log.error(
        `Could not register ACP provider "${declaration.id}": ${String(error)}`,
      );
    }
  }

  function reconcile(agents: readonly AcpAgentDefinition[]): void {
    const desired = new Map(
      agents.map((agent) => [agent.id, acpProviderDeclaration(agent)]),
    );
    for (const [id, entry] of [...registered]) {
      const next = desired.get(id);
      if (next !== undefined && JSON.stringify(next) === entry.key) {
        continue;
      }
      entry.dispose();
      registered.delete(id);
    }
    for (const [id, declaration] of desired) {
      if (registered.has(id)) {
        continue;
      }
      register(declaration);
    }
  }

  async function resolveAndReconcile(settingValue: string): Promise<void> {
    const legacy = await readLegacyCustomAcpAgents(
      room.server.experimental_dataDir,
    );
    const resolved = resolveConfiguredAcpAgents({
      settingValue,
      legacyEntries: legacy.entries,
      ...(legacy.problem === undefined
        ? {}
        : { legacyProblem: legacy.problem }),
      reservedProviderIds: RESERVED_ACP_PROVIDER_IDS,
      shippedAgents: KNOWN_ACP_AGENTS,
    });
    for (const warning of resolved.warnings) {
      room.log.warn(warning);
    }
    configuredAgents = resolved.agents;
    reconcile(desiredAgents());
    if (resolved.agents.length > 0) {
      room.log.info(
        `Registered ${resolved.agents.length} configured ACP agent(s).`,
      );
    }
  }

  let pending: Promise<void> = Promise.resolve();
  function queueReconcile(settingValue: string): Promise<void> {
    pending = pending
      .catch(() => undefined)
      .then(() => resolveAndReconcile(settingValue));
    return pending;
  }

  async function probeAgents(
    hostId: string,
    signal: AbortSignal,
  ): Promise<void> {
    const configuredIds = new Set(configuredAgents.map((agent) => agent.id));
    for (const shipped of PROBEABLE_ACP_AGENTS) {
      if (signal.aborted) return;
      if (configuredIds.has(shipped.id)) continue;
      const agent = narrowed.get(shipped.id) ?? shipped;
      if ((agent.fork ?? "none") === "none") continue;
      let probe: AcpAgentProbe;
      try {
        probe = await host.call(
          "probeAgent",
          {
            command: agent.launch.command,
            args: agent.launch.args,
            env: agent.launch.env,
          },
          { hostId, signal },
        );
      } catch (error) {
        room.log.debug(
          `Could not probe ${agent.id} on host ${hostId}: ${String(error)}`,
        );
        continue;
      }
      const applied = applyAcpAgentProbe(agent, probe);
      if (applied === null) {
        continue;
      }
      room.log.info(
        `${agent.id} on host ${hostId}: ${applied.reason}; re-registering.`,
      );
      narrowed.set(agent.id, applied.agent);
      reconcile(desiredAgents());
    }
  }

  for (const agent of desiredAgents()) {
    register(acpProviderDeclaration(agent));
  }

  const initial = await settings.get();
  await queueReconcile(initial.customAgents);
  settings.onChange((next) => {
    void queueReconcile(next.customAgents).catch((error: unknown) => {
      room.log.error(
        `Could not re-register the configured ACP agents: ${String(error)}`,
      );
    });
  });

  room.background.service("acp-capability-probe", {
    async start(signal: AbortSignal): Promise<void> {
      const probed = new Set<string>();
      while (!signal.aborted) {
        const hosts = await room.sdk.hosts.list();
        const connected = new Set(
          hosts
            .filter((available) => available.status === "connected")
            .map((available) => available.id),
        );
        for (const hostId of [...probed]) {
          if (!connected.has(hostId)) probed.delete(hostId);
        }
        for (const hostId of connected) {
          if (signal.aborted || probed.has(hostId)) continue;
          probed.add(hostId);
          await probeAgents(hostId, signal);
        }
        if (signal.aborted) break;
        await sleepUntilAbort(HOST_POLL_INTERVAL_MS, signal);
      }
    },
  });

  room.onDispose(() => {
    antigravityAi.dispose();
    for (const [, entry] of registered) {
      entry.dispose();
    }
    registered.clear();
  });
}
