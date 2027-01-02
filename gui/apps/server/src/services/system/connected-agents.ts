// oxlint-disable-next-line no-restricted-imports -- keeps a telemetry note in the server's dataDir, not workspaces.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SystemProviderState } from "@cloudroom/server-contract";
import type { TelemetryEvent } from "./telemetry.js";

// Which agents are connected, for `agents_snapshot` (docs/scopes/analytics.md#connected-agents-and-time-in-the-app).
// Telemetry never checks a login itself: this only remembers what the app found out for the user, from an agent status
// check, a reply, or a failed login. It stays on disk, because one run of the app rarely hears about every agent.
const FILE_NAME = "telemetry-agents.json";
export const PRIVATE_AGENT = "custom";

/** Connected or signed out; `null` is not installed. A check that couldn't tell (`unknown`, `unsupported_version`) says nothing. */
const CONNECTED: Partial<Record<SystemProviderState["status"], boolean | null>> = { ready: true, unauthenticated: false, expired: false, not_installed: null };

type Agents = Record<string, boolean | null>;
type State = { local: Agents; cloud: Agents; sent: string };
/** Sorted, comma-separated agent IDs. `local`: this computer. `signed_out`: installed here, but signed out. */
export type AgentsSnapshot = { local: string; cloud: string; signed_out: string };

function readState(file: string): State {
  const empty = { local: {}, cloud: {}, sent: "" };
  try {
    return { ...empty, ...JSON.parse(readFileSync(file, "utf8")) as Partial<State> };
  } catch {
    return empty; // No file yet, or a write that was cut off.
  }
}

/** `publicId` runs as an agent is noted, while it is still registered: a removed private agent couldn't be recognized later. */
export function createConnectedAgents(dataDir: string, publicId: (agent: string) => string) {
  const file = join(dataDir, FILE_NAME);
  let state = readState(file), news = false;
  const note = (where: "local" | "cloud", agent: string, connected: boolean | null) => {
    const id = publicId(agent);
    // Private agents share one name, so a signed-out one must not hide one that works.
    if (id === PRIVATE_AGENT && !connected) return;
    state[where][id] = connected;
    news = true;
  };
  return {
    noteStates(states: readonly Pick<SystemProviderState, "providerId" | "status">[]): void {
      for (const { providerId, status } of states) {
        const connected = CONNECTED[status];
        if (connected !== undefined) note("local", providerId, connected);
      }
    },
    noteEvent(event: TelemetryEvent): void {
      if (event.name !== "first_response" && event.name !== "provider_auth_failed") return;
      const { execution, provider } = event.properties;
      note(execution === "local" ? "local" : "cloud", provider, event.name === "first_response");
    },
    /** The lists to send: after a change, and on the first news of each UTC day. Else null. */
    take(): AgentsSnapshot | null {
      if (!news) return null;
      news = false;
      const list = (agents: Agents, connected: boolean) => Object.keys(agents).filter((id) => agents[id] === connected).sort().join(",");
      const snapshot = { local: list(state.local, true), cloud: list(state.cloud, true), signed_out: list(state.local, false) };
      const sent = [new Date().toISOString().slice(0, 10), ...Object.values(snapshot)].join("|");
      if (sent === state.sent) return null;
      state.sent = sent;
      try {
        writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
      } catch { /* The next run learns it again. */ }
      return snapshot;
    },
    clear(): void {
      state = { local: {}, cloud: {}, sent: "" };
      news = false;
      rmSync(file, { force: true });
    },
  };
}
