import { Command } from "commander";
import type { Host } from "@cloudroom/domain";
import {
  UPDATE_STATE_PRESENTATION,
  type UpdateState,
} from "@cloudroom/domain/update-state";
import type { HostProviderCliStatusResponse } from "@cloudroom/server-contract";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { getErrorMessage, outputJson } from "./helpers.js";
import { resolveMachineId, selectMachines } from "./machine.js";

type CliStatus = HostProviderCliStatusResponse[string];

interface HostUpdateSnapshot {
  host: Host;
  providerStatus: HostProviderCliStatusResponse | null;
  statusError: string | null;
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
  snapshots: readonly HostUpdateSnapshot[],
): void {
  const rows: string[][] = [[...appRow]];
  for (const snap of snapshots) {
    if (snap.host.status !== "connected") {
      rows.push([snap.host.name, "-", "offline"]);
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
        if (outputJson(opts, { app: ver, machines: snapshots })) return;

        const appState = ver.isDevelopment
          ? "development mode"
          : ver.updateAvailable
            ? `${UPDATE_STATE_PRESENTATION["update-available"].label} (run: ${ver.upgradeCommand})`
            : UPDATE_STATE_PRESENTATION["up-to-date"].label;
        const appVer = formatVersionTransition(
          ver.currentVersion,
          ver.latestVersion,
        );
        renderStatusTable(["cloudroom", appVer, appState], snapshots);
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
            const doneEvt = events.find((e) => e.type === "completed");
            const errEvt = events.find((e) => e.type === "error");
            const ok = doneEvt?.type === "completed" && doneEvt.success;
            const errMsg = errEvt?.type === "error" ? errEvt.message : null;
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
