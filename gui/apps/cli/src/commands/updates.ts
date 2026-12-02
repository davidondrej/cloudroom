import { stripVTControlCharacters } from "node:util";
import { Command } from "commander";
import type { Host } from "@cloudroom/domain";
import {
  UPDATE_STATE_PRESENTATION,
  type UpdateState,
} from "@cloudroom/domain/update-state";
import type {
  HostProviderCliInstallEvent,
  HostProviderCliStatusResponse,
} from "@cloudroom/server-contract";
import { action } from "../action.js";
import { cliFetch, createCliRoomSdk } from "../client.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { getErrorMessage, outputJson } from "./helpers.js";
import { resolveMachineId, selectMachines } from "./machine.js";

type CliStatus = HostProviderCliStatusResponse[string];

interface HostUpdateSnapshot {
  host: Host;
  providerStatus: HostProviderCliStatusResponse | null;
  statusError: string | null;
}

/** A daemon protocol the server rejected while the machine is offline (#3422). Null server: it didn't report its own. */
interface ProtocolUpdate {
  daemonProtocolVersion: number;
  serverProtocolVersion: number | null;
  needsUpdate: "daemon" | "server" | null;
}

const rejectedProtocol = (host: Host): number | null =>
  host.status === "connected" ? null : host.lastRejectedProtocolVersion;

// The server's own protocol, not this CLI's: a CLI on the stuck machine ships with that machine's older daemon.
async function fetchServerProtocolVersion(
  baseUrl: string,
): Promise<number | null> {
  try {
    const res = await cliFetch(`${baseUrl}/install/version`);
    const body = res.ok
      ? ((await res.json()) as { protocolVersion?: unknown })
      : null;
    return typeof body?.protocolVersion === "number"
      ? body.protocolVersion
      : null;
  } catch {
    return null;
  }
}

// The app's host-update-status rule: an older daemon updates itself from the server; a newer one needs a newer server.
function protocolUpdateFor(
  host: Host,
  server: number | null,
): ProtocolUpdate | null {
  const daemon = rejectedProtocol(host);
  if (daemon === null || daemon === server) return null;
  return {
    daemonProtocolVersion: daemon,
    serverProtocolVersion: server,
    needsUpdate: server === null ? null : daemon < server ? "daemon" : "server",
  };
}

function protocolUpdateRow(host: Host, update: ProtocolUpdate): string[] {
  const state =
    update.needsUpdate === "daemon"
      ? `offline: daemon needs update (retry on the server's computer: room-cli machine retry-update ${host.id}; log: logs/host-daemon*.log on that machine)`
      : update.needsUpdate === "server"
        ? "offline: server needs update (the daemon is newer; update Cloudroom on this server)"
        : "offline: daemon protocol rejected (server protocol unknown)";
  return [
    host.name,
    `daemon protocol ${update.daemonProtocolVersion} · server ${update.serverProtocolVersion ?? "unknown"}`,
    state,
  ];
}

function classifyCliState(st: CliStatus): UpdateState {
  if (!st.installed) return "not-installed";
  if (st.needsUpdate || st.versionUnsupported) {
    return st.installAction === null ? "update-manually" : "update-available";
  }
  return "up-to-date";
}

function formatVersionTransition(
  current: string | null,
  latest: string | null,
): string {
  const cur = current ?? "unknown";
  return latest !== null && latest !== current ? `${cur} -> ${latest}` : cur;
}

// A failed install can be followed by the provider's fallback installer: judge
// the last attempt, as the desktop install view does.
function summarizeInstall(events: readonly HostProviderCliInstallEvent[]): {
  success: boolean;
  message: string | null;
} {
  let start = 0;
  events.forEach((e, i) => {
    if (e.type === "started") start = i;
  });
  const attempt = events.slice(start);
  const done = attempt.find((e) => e.type === "completed");
  if (done?.type === "completed" && done.success) {
    return { success: true, message: null };
  }
  const err = attempt.find((e) => e.type === "error");
  if (err?.type === "error") return { success: false, message: err.message };
  // An installer that explains itself and exits nonzero: keep its last lines.
  const output = stripVTControlCharacters(
    attempt
      .map((e) => (e.type === "output" ? e.text : ""))
      .join("")
      // Drop OSC (ends at BEL or ST) and DCS/SOS/PM/APC (end at ST) with their payloads.
      .replace(
        /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)/gu,
        "",
      ),
  )
    .split(/[\r\n]+/u)
    // Drop leftover control characters and npm's spinner before printing.
    .map((line) => line.replace(/[\p{Cc}\u2800-\u28ff]/gu, "").trim())
    .filter(Boolean)
    .slice(-3)
    .join(" ")
    .slice(-300);
  const exit =
    done?.type === "completed" ? `exit ${done.exitCode ?? done.signal}` : null;
  return { success: false, message: output || exit };
}

function filterTargetHosts(hosts: readonly Host[], selector?: string): Host[] {
  if (selector === undefined) return selectMachines(hosts, "persistent");
  const id = resolveMachineId(hosts, selector);
  return hosts.filter((h) => h.id === id);
}

async function fetchHostSnapshots(
  sdk: ReturnType<typeof createCliRoomSdk>,
  hosts: readonly Host[],
): Promise<HostUpdateSnapshot[]> {
  return Promise.all(
    hosts.map(async (host): Promise<HostUpdateSnapshot> => {
      if (host.status !== "connected") {
        return { host, providerStatus: null, statusError: null };
      }
      try {
        const providerStatus = await sdk.hosts.providerCliStatus({
          hostId: host.id,
        });
        return { host, providerStatus, statusError: null };
      } catch (err) {
        return {
          host,
          providerStatus: null,
          statusError: getErrorMessage(err),
        };
      }
    }),
  );
}

function renderStatusTable(
  appRow: readonly [string, string, string],
  snapshots: readonly (HostUpdateSnapshot & {
    protocolUpdate: ProtocolUpdate | null;
  })[],
): void {
  const rows: string[][] = [[...appRow]];
  for (const snap of snapshots) {
    if (snap.host.status !== "connected") {
      rows.push(
        snap.protocolUpdate === null
          ? [snap.host.name, "-", "offline"]
          : protocolUpdateRow(snap.host, snap.protocolUpdate),
      );
      continue;
    }
    if (!snap.providerStatus) {
      rows.push([snap.host.name, "-", snap.statusError ?? "status failed"]);
      continue;
    }
    for (const st of Object.values(snap.providerStatus)) {
      rows.push([
        `${snap.host.name} · ${st.displayName}`,
        formatVersionTransition(st.currentVersion, st.latestVersion),
        UPDATE_STATE_PRESENTATION[classifyCliState(st)].label,
      ]);
    }
  }
  printBorderlessTable(
    {
      head: ["Target", "Version", "State"],
      colWidths: columnWidths(rows, [6, 7, 5]),
      trimTrailingWhitespace: true,
    },
    rows,
  );
}

export function registerUpdatesCommands(
  program: Command,
  getUrl: () => string,
): void {
  const updates = program
    .command("updates")
    .description("Inspect and apply Cloudroom and provider CLI updates");

  updates
    .command("status", { isDefault: true })
    .description(
      "Show Cloudroom and provider CLI update status across machines",
    )
    .option("--machine <id-or-name>", "Limit to one machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean; machine?: string }) => {
        const sdk = createCliRoomSdk(getUrl());
        const [ver, hosts] = await Promise.all([
          sdk.system.version(),
          sdk.hosts.list(),
        ]);
        const snapshots = await fetchHostSnapshots(
          sdk,
          filterTargetHosts(hosts, opts.machine),
        );
        const serverProtocolVersion = snapshots.some(
          (snap) => rejectedProtocol(snap.host) !== null,
        )
          ? await fetchServerProtocolVersion(getUrl())
          : null;
        const machines = snapshots.map((snap) => ({
          ...snap,
          protocolUpdate: protocolUpdateFor(snap.host, serverProtocolVersion),
        }));
        if (outputJson(opts, { app: ver, machines })) return;

        const appState = ver.isDevelopment
          ? "development mode"
          : ver.updateAvailable
            ? `${UPDATE_STATE_PRESENTATION["update-available"].label} (run: ${ver.upgradeCommand})`
            : UPDATE_STATE_PRESENTATION["up-to-date"].label;
        const appVer = formatVersionTransition(
          ver.currentVersion,
          ver.latestVersion,
        );
        renderStatusTable(["cloudroom", appVer, appState], machines);
      }),
    );

  updates
    .command("apply")
    .description("Run every available provider CLI install/update")
    .option("--machine <id-or-name>", "Limit to one machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean; machine?: string }) => {
        const sdk = createCliRoomSdk(getUrl());
        const hosts = await sdk.hosts.list();
        const snapshots = await fetchHostSnapshots(
          sdk,
          filterTargetHosts(hosts, opts.machine),
        );

        const queue: { host: Host; provider: string; status: CliStatus }[] = [];
        for (const snap of snapshots) {
          if (!snap.providerStatus) continue;
          for (const [provider, st] of Object.entries(snap.providerStatus)) {
            if (
              st.installAction !== null &&
              (!st.installed || st.needsUpdate || st.versionUnsupported)
            ) {
              queue.push({ host: snap.host, provider, status: st });
            }
          }
        }

        if (queue.length === 0) {
          if (outputJson(opts, { results: [] })) return;
          const anyManual = snapshots.some(
            (snap) =>
              snap.providerStatus !== null &&
              Object.values(snap.providerStatus).some(
                (st) =>
                  st.installed && st.needsUpdate && st.installAction === null,
              ),
          );
          console.log(
            anyManual
              ? "No updates cloudroom can apply. Run room-cli updates status for manual updates."
              : "Everything is up to date.",
          );
          return;
        }

        const results: {
          hostId: string;
          hostName: string;
          message: string | null;
          provider: string;
          success: boolean;
        }[] = [];

        for (const job of queue) {
          const actionKind = job.status.installAction?.kind ?? "install";
          const prefix = `${job.status.displayName} on ${job.host.name}`;
          if (!opts.json) console.log(`${prefix}: running ${actionKind}…`);
          try {
            const events = await sdk.hosts.installProviderCli({
              hostId: job.host.id,
              provider: job.provider,
              actionKind,
            });
            const { success: ok, message: errMsg } = summarizeInstall(events);
            results.push({
              hostId: job.host.id,
              hostName: job.host.name,
              provider: job.provider,
              success: ok,
              message: errMsg,
            });
            if (!opts.json) {
              console.log(
                ok
                  ? `${prefix}: done`
                  : `${prefix}: failed${errMsg ? ` (${errMsg})` : ""}`,
              );
            }
          } catch (err) {
            const msg = getErrorMessage(err);
            results.push({
              hostId: job.host.id,
              hostName: job.host.name,
              provider: job.provider,
              success: false,
              message: msg,
            });
            if (!opts.json) console.log(`${prefix}: failed (${msg})`);
          }
        }

        if (outputJson(opts, { results })) return;
        const failed = results.filter((r) => !r.success).length;
        if (failed > 0) {
          throw new Error(
            `${failed} update${failed === 1 ? "" : "s"} failed.`,
          );
        }
      }),
    );
}
