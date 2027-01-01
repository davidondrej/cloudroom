import { Command } from "commander";
import { jsonValueSchema, type Host, type JsonValue } from "@cloudroom/domain";
import type { CloudVps } from "@cloudroom/sdk/node";
import { action, CliExitError } from "../action.js";
import { CLI_READ_TIMEOUT_MS, cliFetch, createCliRoomSdk } from "../client.js";
import { columnWidths, printBorderlessTable } from "../table.js";
import { confirmDestructiveAction, outputJson } from "./helpers.js";
import {
  enrollMachine,
  type MachineEnrollmentOptions,
} from "./machine-enrollment.js";
import { registerMachineEnvironmentCommands } from "./machine-environment.js";

export type MachineScope = "persistent" | "all";

// Longer than the website's 5 s VPS health probe so an unresponsive VPS still lists as offline.
export const VPS_HINT_TIMEOUT_MS = 10_000;

const LIFECYCLE_TIMEOUT_MS = 15 * 60_000;
const LIFECYCLE_POLL_INTERVAL_MS = 500;

export function selectMachines(
  hosts: readonly Host[],
  scope: MachineScope,
): Host[] {
  if (scope === "all") return [...hosts];
  return hosts.filter((h) => h.type !== "ephemeral");
}

function summarizeHosts(hosts: readonly Host[]): string {
  if (hosts.length === 0) return "none";
  return hosts.map((h) => `${h.name} (${h.id})`).join(", ");
}

export function resolveMachineId(
  hosts: readonly Host[],
  target: string,
): string {
  const needle = target.trim();
  const byId = hosts.find((h) => h.id === needle);
  if (byId) return byId.id;

  const byName = hosts.filter((h) => h.name === needle);
  if (byName.length === 1) return byName[0].id;
  if (byName.length > 1) {
    throw new Error(
      `Machine name '${needle}' is ambiguous. Matches: ${summarizeHosts(byName)}.`,
    );
  }
  const vpsTip =
    needle.toLowerCase() === "vps"
      ? " To start a thread on your VPS, use VPS in the app's new-thread picker for now."
      : "";
  throw new Error(
    `Machine '${needle}' was not found. Available machines: ${summarizeHosts(hosts)}.${vpsTip}`,
  );
}

export function resolveMachineTargetOption(args: {
  host?: string;
  machine?: string;
}): string | undefined {
  if (args.machine && args.host) {
    throw new Error("Cannot combine --machine with --host.");
  }
  return args.machine ?? args.host;
}

/** A daemon protocol the server rejected while the machine is offline (#3422). Null server: it didn't report its own. */
export interface ProtocolUpdate {
  daemonProtocolVersion: number;
  serverProtocolVersion: number | null;
  needsUpdate: "daemon" | "server" | null;
}

// An older server may omit the field: read that as no rejection.
export const rejectedProtocol = (host: Host): number | null =>
  host.status === "connected"
    ? null
    : (host.lastRejectedProtocolVersion ?? null);

// Short, so a stalled server lookup can't hold up `machine list` or a `--machine` error.
const PROTOCOL_LOOKUP_TIMEOUT_MS = 2_000;

// The server's own protocol, not this CLI's: a CLI on the stuck machine ships with that machine's older daemon.
export async function fetchServerProtocolVersion(
  baseUrl: string,
  timeoutMs?: number,
): Promise<number | null> {
  try {
    const res = await cliFetch(
      `${baseUrl}/install/version`,
      timeoutMs === undefined
        ? undefined
        : { signal: AbortSignal.timeout(timeoutMs) },
    );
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
export function protocolUpdateFor(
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

// `machine list` and `--machine` errors name a protocol refusal instead of plain "disconnected" (#3730).
function protocolMismatchReason(update: ProtocolUpdate): string {
  if (update.needsUpdate === null) {
    return `protocol mismatch (daemon protocol ${update.daemonProtocolVersion})`;
  }
  return `${update.needsUpdate} needs update (daemon protocol ${update.daemonProtocolVersion}, server ${update.serverProtocolVersion})`;
}

export async function resolveMachineHostId(args: {
  requireConnected?: boolean;
  serverUrl: string;
  target: string;
}): Promise<string> {
  const hosts = await createCliRoomSdk(
    args.serverUrl,
    CLI_READ_TIMEOUT_MS,
  ).hosts.list({ includeCreating: true });
  const id = resolveMachineId(hosts, args.target);
  const host = hosts.find((h) => h.id === id);
  if (args.requireConnected && host?.status !== "connected") {
    const update =
      host && rejectedProtocol(host) !== null
        ? protocolUpdateFor(
            host,
            await fetchServerProtocolVersion(
              args.serverUrl,
              PROTOCOL_LOOKUP_TIMEOUT_MS,
            ),
          )
        : null;
    const reason = update ? `: ${protocolMismatchReason(update)}` : "";
    const hint =
      update?.needsUpdate === "daemon"
        ? ` Retry on the server's computer: room-cli machine retry-update ${id}`
        : update?.needsUpdate === "server"
          ? " Update Cloudroom on the server."
          : "";
    throw new Error(
      `Machine '${args.target.trim()}' is disconnected${reason}.${hint}`,
    );
  }
  return id;
}

export async function resolveMachineEnvironmentRouting(
  args: { environment?: string; host?: string; machine?: string },
  serverUrl: string,
): Promise<
  | { environmentId: string; hostId?: never }
  | { environmentId?: never; hostId: string }
  | { environmentId?: never; hostId?: never }
> {
  const machine = resolveMachineTargetOption(args);
  if (machine !== undefined && args.environment !== undefined) {
    throw new Error(
      "Cannot combine --machine or --host with --environment; the environment already selects its machine.",
    );
  }
  if (args.environment !== undefined) {
    return { environmentId: args.environment };
  }
  if (machine !== undefined) {
    return {
      hostId: await resolveMachineHostId({ serverUrl, target: machine }),
    };
  }
  return {};
}

export function formatMachineLastSeen(
  timestamp: number | null,
  now = Date.now(),
): string {
  if (timestamp === null) return "never";
  const delta = Math.max(0, now - timestamp);
  if (delta < 60_000) return "just now";
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
  return `${Math.floor(delta / 86_400_000)}d ago`;
}

function formatVpsStatus(vps: CloudVps): string {
  if (!vps.health) return "offline";
  if (vps.busy) return `busy: ${vps.busy}`;
  const count = vps.health.running;
  return `online, ${count} ${count === 1 ? "agent" : "agents"} running`;
}

// Report whole-disk usage and explain VPS busy thresholds / Cloud fallback behavior (#1512).
export function vpsDiskLine(vps: CloudVps): string {
  const gigabyte = 1024 ** 3;
  const disk = vps.health?.disk;
  const diskSuffix = disk
    ? `, ${Math.round(disk.used / gigabyte)} of ${Math.round(disk.total / gigabyte)} GB disk used`
    : "";
  const fallbackNote = vps.fallback
    ? "start in Cloud instead"
    : `fail until it has room, or until "Use Cloud when it's busy" is on in Settings → Machines`;
  const busySuffix = vps.busy
    ? ` Over 95% CPU, 85% memory or 90% disk, it takes no new threads: they ${fallbackNote}.`
    : "";
  return `VPS: ${vps.name ?? "your VPS"} (${formatVpsStatus(vps)})${diskSuffix}.${busySuffix}`;
}

async function resolveNativeOrVps(
  serverUrl: string,
  target: string,
): Promise<
  { hostId: string; vps?: never } | { hostId?: never; vps: CloudVps }
> {
  const sdk = createCliRoomSdk(serverUrl, CLI_READ_TIMEOUT_MS);
  const needle = target.trim();
  const hosts = await sdk.hosts.list({ includeCreating: true });
  if (hosts.some((h) => h.id === needle || h.name === needle)) {
    return { hostId: resolveMachineId(hosts, needle) };
  }

  const lower = needle.toLowerCase();
  const explicitlyVps = lower === "vps";
  const vps = await sdk.cloudroom.vps().catch((err: unknown) => {
    if (explicitlyVps) throw err;
    return null;
  });
  if (!vps?.connected) {
    if (explicitlyVps) {
      throw new Error(
        "No VPS is connected to this account. Run `room-cli cloud vps code` or connect one in Settings.",
      );
    }
    return { hostId: resolveMachineId(hosts, needle) };
  }

  const aliases = ["vps", vps.name, vps.name?.split(".")[0]];
  if (aliases.some((alias) => alias?.toLowerCase() === lower)) {
    return { vps };
  }
  return { hostId: resolveMachineId(hosts, needle) };
}

async function waitForPhase(
  initial: Host,
  desired: "active" | "suspended",
  poll: () => Promise<Host>,
): Promise<Host> {
  let host = initial;
  const deadline = Date.now() + LIFECYCLE_TIMEOUT_MS;
  while (host.lifecycle.phase !== desired) {
    const msg = host.lifecycle.message;
    if (
      msg?.startsWith("Machine suspension failed:") ||
      msg?.startsWith("Machine resume failed:")
    ) {
      throw new Error(msg);
    }
    if (
      host.lifecycle.phase === "removing" ||
      host.lifecycle.phase === "destroyed"
    ) {
      throw new Error(
        msg ?? `Machine entered the ${host.lifecycle.phase} phase`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${LIFECYCLE_TIMEOUT_MS / 1000} seconds waiting for machine ${host.id} to become ${desired}`,
      );
    }
    await new Promise<void>((r) => setTimeout(r, LIFECYCLE_POLL_INTERVAL_MS));
    host = await poll();
  }
  return host;
}

// Check post-delete host state so failed offline teardown surfaces retry/forget instructions instead of claiming success (#1307).
async function verifyCleanupResult(
  sdk: ReturnType<typeof createCliRoomSdk>,
  hostId: string,
  successText: string,
  failure?: string,
): Promise<void> {
  const host = await sdk.hosts.get({ hostId }).catch(() => null);
  if (
    host === null
      ? failure !== undefined
      : host.lifecycle.phase === "removing" &&
        host.lifecycle.teardown?.status === "failed"
  ) {
    const forgetHint =
      host?.status === "disconnected"
        ? `\nGone for good? Forget it with: room-cli machine forget ${hostId}`
        : "";
    throw new Error(
      `Machine ${hostId} cleanup failed: ${host?.lifecycle.message ?? failure ?? "unknown error"}\nRetry with: room-cli machine retry-cleanup ${hostId}${forgetHint}`,
    );
  }
  console.log(successText);
}

function requireNonEmptyProviderId(raw: string): string {
  const id = raw.trim();
  if (!id) throw new Error("provider ID must not be empty.");
  return id;
}

function renderMachineTable(
  hosts: Host[],
  serverProtocolVersion: number | null,
): void {
  const now = Date.now();
  const rows = hosts.map((h) => {
    const update = protocolUpdateFor(h, serverProtocolVersion);
    return [
      h.name,
      h.id,
      h.type,
      update ? `${h.status}: ${protocolMismatchReason(update)}` : h.status,
      h.machineProviderId ?? "user-enrolled",
      formatMachineLastSeen(h.lastSeenAt, now),
    ];
  });
  printBorderlessTable(
    {
      head: ["Name", "ID", "Type", "Status", "Provider", "Last seen"],
      colWidths: columnWidths(rows, [4, 2, 4, 6, 8, 9]),
      trimTrailingWhitespace: true,
    },
    rows,
  );
}

export function registerMachineCommands(
  program: Command,
  getUrl: () => string,
): void {
  const machine = program
    .command("machine")
    .description("Inspect execution machines");

  registerMachineEnvironmentCommands(machine, getUrl);

  machine
    .command("enroll")
    .description("Enroll this machine using a private bootstrap bundle")
    .option(
      "--bootstrap-file <path>",
      "Read the bootstrap bundle from a file, or /dev/stdin",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: MachineEnrollmentOptions & { json?: boolean }) => {
        const res = await enrollMachine(opts);
        if (!outputJson(opts, res)) {
          console.log(`Machine ${res.hostId} enrolled`);
        }
      }),
    );

  machine
    .command("create")
    .description("Create a machine using an installed provider")
    .option("--no-wait", "Return the creating host ID immediately")
    .requiredOption("--provider <id>", "Machine provider ID")
    .option(
      "--key <idempotency-key>",
      "Reuse a stable key when retrying creation",
    )
    .option("--inputs <JSON>", "Provider inputs as JSON")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (opts: {
          inputs?: string;
          json?: boolean;
          key?: string;
          provider: string;
          wait: boolean;
        }) => {
          const machineProviderId = requireNonEmptyProviderId(opts.provider);
          const key = opts.key?.trim();
          if (key === "") throw new Error("Creation key must not be empty.");

          let inputs: JsonValue = null;
          if (opts.inputs !== undefined) {
            try {
              inputs = jsonValueSchema.parse(JSON.parse(opts.inputs));
            } catch {
              throw new Error("--inputs must be valid JSON.");
            }
          }

          const ac = new AbortController();
          const onSigint = () => ac.abort();
          process.once("SIGINT", onSigint);
          try {
            const sdk = createCliRoomSdk(getUrl());
            ac.signal.throwIfAborted();
            let host = await sdk.hosts.experimental_create({
              machineProviderId,
              inputs,
              ...(key !== undefined ? { key } : {}),
              wait: false,
              signal: ac.signal,
            });
            if (!opts.wait) {
              if (!outputJson(opts, host)) console.log(host.id);
              return;
            }

            let printedEnroll = false;
            const maybePrintEnroll = async (current: Host) => {
              if (printedEnroll || current.lifecycle.phase !== "creating") {
                return;
              }
              const enroll = await sdk.hosts.experimental_getEnrollmentCommand({
                hostId: current.id,
                signal: ac.signal,
              });
              if (!enroll) return;
              console.error(enroll.command);
              console.error(
                enroll.expiresAt === null
                  ? "This command expires once it is used."
                  : `This command expires at ${new Date(enroll.expiresAt).toLocaleTimeString()}.`,
              );
              printedEnroll = true;
            };

            await maybePrintEnroll(host);
            console.error(`Following machine ${host.id}`);
            host = await waitForPhase(host, "active", async () => {
              const latest = await sdk.hosts.get({
                hostId: host.id,
                signal: ac.signal,
              });
              await maybePrintEnroll(latest);
              return latest;
            });
            if (!outputJson(opts, host)) {
              console.log(`Machine ${host.name} created`);
            }
          } catch (err: unknown) {
            if (ac.signal.aborted) {
              throw new CliExitError(
                "Stopped following; creation continues. Use room-cli machine remove <host-id> to cancel.",
                130,
              );
            }
            throw err;
          } finally {
            process.off("SIGINT", onSigint);
          }
        },
      ),
    );

  machine
    .command("providers")
    .description("List installed machine providers")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean }) => {
        const providers =
          await createCliRoomSdk(getUrl()).hosts.experimental_listProviders();
        if (outputJson(opts, providers)) return;
        if (providers.length === 0) {
          console.log("No machine providers found");
          return;
        }
        console.log(
          providers.map((p) => `${p.id}  ${p.displayName}`).join("\n"),
        );
      }),
    );

  machine
    .command("list")
    .description("List execution machines")
    .option(
      "--all",
      "Include disposable provider sandboxes alongside persistent machines",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { all?: boolean; json?: boolean }) => {
        const url = getUrl();
        const [allHosts, vps] = await Promise.all([
          createCliRoomSdk(url, CLI_READ_TIMEOUT_MS).hosts.list({
            includeCreating: true,
          }),
          opts.json
            ? null
            : createCliRoomSdk(url, VPS_HINT_TIMEOUT_MS)
                .cloudroom.vps()
                .catch(() => null),
        ]);
        const hosts = selectMachines(allHosts, opts.all ? "all" : "persistent");
        if (outputJson(opts, hosts)) return;
        if (hosts.length > 0) {
          const server = hosts.some((h) => rejectedProtocol(h) !== null)
            ? await fetchServerProtocolVersion(url, PROTOCOL_LOOKUP_TIMEOUT_MS)
            : null;
          renderMachineTable(hosts, server);
          if (hosts.some((h) => protocolUpdateFor(h, server))) {
            console.log(
              "A machine refused for its protocol version needs an update, not a restart. How to fix it: room-cli updates",
            );
          }
        } else if (!vps?.connected) console.log("No machines found");
        if (vps?.connected) {
          console.log(
            `VPS: ${vps.name ?? "your VPS"} (${formatVpsStatus(vps)}). Start threads on it from the app's new-thread picker; \`room-cli machine show vps\` shows it.`,
          );
        }
      }),
    );

  machine
    .command("show <id-or-name>")
    .description("Show execution machine details")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const resolved = await resolveNativeOrVps(url, target);
        if (resolved.vps) {
          if (!outputJson(opts, resolved.vps)) {
            console.log(JSON.stringify(resolved.vps, null, 2));
          }
          return;
        }
        const host = await createCliRoomSdk(url, CLI_READ_TIMEOUT_MS).hosts.get(
          { hostId: resolved.hostId },
        );
        if (outputJson(opts, host)) return;
        console.log(JSON.stringify(host, null, 2));
      }),
    );

  machine
    .command("join-code")
    .description("Create a short-lived machine pairing code")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (opts: { json?: boolean }) => {
        const res = await createCliRoomSdk(getUrl()).hosts.createJoinCode();
        if (outputJson(opts, res)) return;
        console.log(res.joinCode);
      }),
    );

  machine
    .command("rename <id-or-name> <name>")
    .description("Rename an execution machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, name: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const host = await createCliRoomSdk(url).hosts.update({ hostId, name });
        if (outputJson(opts, host)) return;
        console.log(`Machine ${host.id} renamed to ${host.name}`);
      }),
    );

  machine
    .command("remove <id-or-name>")
    .description("Revoke and remove an execution machine")
    .option("--yes", "Skip the confirmation prompt")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean; yes?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        if (
          !opts.yes &&
          !(await confirmDestructiveAction(`Remove machine ${hostId}?`))
        ) {
          return;
        }
        const res = await sdk.hosts.delete({ hostId });
        if (outputJson(opts, res)) return;
        await verifyCleanupResult(
          sdk,
          hostId,
          res.removal === "pending"
            ? `Machine ${hostId} is being removed. Check progress with: room-cli machine list`
            : `Machine ${hostId} removed`,
          res.removal === "failed" ? res.message : undefined,
        );
      }),
    );

  machine
    .command("retry-update <id-or-name>")
    .description("Retry a pending daemon protocol update now")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const res = await createCliRoomSdk(url).hosts.retryUpdate({ hostId });
        if (outputJson(opts, res)) return;
        console.log(`Machine ${hostId} update retry requested`);
      }),
    );

  machine
    .command("reconcile <id-or-name>")
    .description("Reconcile provider compute with the machine's recorded state")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const started = await sdk.hosts.experimental_reconcile({ hostId });
        const final =
          started.lifecycle.phase === "suspending"
            ? await waitForPhase(started, "suspended", () =>
                sdk.hosts.get({ hostId }),
              )
            : started;
        if (!outputJson(opts, final)) {
          console.log(`Machine ${hostId}: ${final.lifecycle.phase}`);
        }
      }),
    );

  machine
    .command("suspend <id-or-name>")
    .description("Suspend a provider-managed execution machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const started = await sdk.hosts.experimental_suspend({ hostId });
        const final = await waitForPhase(started, "suspended", () =>
          sdk.hosts.get({ hostId }),
        );
        if (outputJson(opts, final)) return;
        console.log(`Machine ${hostId} suspended`);
      }),
    );

  machine
    .command("resume <id-or-name>")
    .description("Resume a suspended provider-managed execution machine")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const started = await sdk.hosts.experimental_resume({ hostId });
        const final = await waitForPhase(started, "active", () =>
          sdk.hosts.get({ hostId }),
        );
        if (outputJson(opts, final)) return;
        console.log(`Machine ${hostId} resumed`);
      }),
    );

  machine
    .command("retry-cleanup <id-or-name>")
    .description("Retry a failed provider teardown immediately")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const res = await sdk.hosts.experimental_retryCleanup({ hostId });
        if (outputJson(opts, res)) return;
        await verifyCleanupResult(
          sdk,
          hostId,
          `Machine ${hostId} cleanup retried`,
        );
      }),
    );

  machine
    .command("forget <id-or-name>")
    .description(
      "Remove an offline machine whose cleanup failed; its files stay on it",
    )
    .option("--yes", "Skip the confirmation prompt")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean; yes?: boolean }) => {
        const url = getUrl();
        const sdk = createCliRoomSdk(url);
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        if (
          !opts.yes &&
          !(await confirmDestructiveAction(
            `Forget machine ${hostId}? Cloudroom can't reach it, so its files stay on it.`,
          ))
        ) {
          return;
        }
        const res = await sdk.hosts.experimental_forget({ hostId });
        if (outputJson(opts, res)) return;
        await verifyCleanupResult(sdk, hostId, `Machine ${hostId} forgotten`);
      }),
    );

  registerProviderCliSubcommands(machine, getUrl);
}

function registerProviderCliSubcommands(
  machine: Command,
  getUrl: () => string,
): void {
  const providerCli = machine
    .command("provider-cli")
    .description("Inspect and install provider CLIs on a machine");

  providerCli
    .command("status <id-or-name>")
    .description("Show registered provider CLI installation/update status")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (target: string, opts: { json?: boolean }) => {
        const url = getUrl();
        const hostId = await resolveMachineHostId({ serverUrl: url, target });
        const res = await createCliRoomSdk(url).hosts.providerCliStatus({
          hostId,
        });
        if (outputJson(opts, res)) return;
        console.log(JSON.stringify(res, null, 2));
      }),
    );

  providerCli
    .command("install <id-or-name> <provider>")
    .description("Install or update a registered provider CLI by provider ID")
    .option(
      "--action <action>",
      "Action: install or update (default: the one status offers)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (
          target: string,
          provider: string,
          opts: { action?: string; json?: boolean },
        ) => {
          if (
            opts.action !== undefined &&
            opts.action !== "install" &&
            opts.action !== "update"
          ) {
            throw new Error("--action must be install or update.");
          }
          const url = getUrl();
          const sdk = createCliRoomSdk(url);
          const hostId = await resolveMachineHostId({ serverUrl: url, target });
          const providerId = requireNonEmptyProviderId(provider);
          // Default to the action status recommends ("install" or "update") so existing CLIs update cleanly (#849).
          const actionKind =
            opts.action ??
            (await sdk.hosts.providerCliStatus({ hostId }).catch(() => null))?.[
              providerId
            ]?.installAction?.kind ??
            "install";
          const events = await sdk.hosts.installProviderCli({
            hostId,
            provider: providerId,
            actionKind,
          });
          if (!events.some((event) => event.type === "completed" && event.success)) {
            process.exitCode = 1;
          }
          if (outputJson(opts, events)) return;
          for (const event of events) console.log(JSON.stringify(event));
        },
      ),
    );
}
