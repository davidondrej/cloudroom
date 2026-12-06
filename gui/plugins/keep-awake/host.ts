import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import {
  experimental_defineHostEntry,
  type ExperimentalHostWorkerLease,
} from "@cloudroom/plugin-sdk/host";
import { keepAwakeHostContract, type HostState } from "./contract.js";

const REASON = "Keep Awake is on in Cloudroom";
const GNOME_INHIBIT = "/usr/bin/gnome-session-inhibit";
const SYSTEMD_INHIBIT = "/usr/bin/systemd-inhibit";
const RESTART_MIN_MS = 1_000;
const RESTART_MAX_MS = 60_000;
/** A helper that ran this long was healthy, so its next restart is quick again. */
const HEALTHY_MS = 10_000;
/**
 * After this many short runs in a row, wait for the next state change. Security
 * software that kills the helper shows a popup for every restart (#3716).
 */
const MAX_FAST_EXITS = 3;

/**
 * The helper that keeps this OS awake. Every helper watches process `pid` and
 * exits with it, so sleep prevention can never outlive Cloudroom. `display`
 * also keeps the screen on (macOS and Windows; Linux helpers always do).
 * `null` means this OS is not supported.
 */
export function keepAwakeCommand(
  platform: NodeJS.Platform,
  pid: number,
  display: boolean,
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): [command: string, args: string[]] | null {
  if (platform === "darwin") {
    return ["/usr/bin/caffeinate", [...(display ? ["-d"] : []), "-i", "-s", "-w", String(pid)]];
  }
  if (platform === "win32") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "$power = Add-Type -Name KeepAwake -Namespace Cloudroom -PassThru -MemberDefinition '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint flags);'",
      // ES_CONTINUOUS | ES_SYSTEM_REQUIRED (| ES_DISPLAY_REQUIRED), as a decimal: PowerShell reads the hex as negative.
      `if ($power::SetThreadExecutionState(${display ? 0x80000003 : 0x80000001}) -eq 0) { exit 1 }`,
      `Wait-Process -Id ${pid}`,
    ].join("; ");
    return [
      `${env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ["-NoProfile", "-NonInteractive", "-Command", script],
    ];
  }
  if (platform !== "linux") return null;
  const untilPidExits = ["tail", `--pid=${pid}`, "-f", "/dev/null"];
  // GNOME suspends on its own idle timer and ignores logind idle locks. An
  // idle inhibit stops that timer and still lets lid close and Suspend work.
  if (/gnome/i.test(env.XDG_CURRENT_DESKTOP ?? "") && exists(GNOME_INHIBIT)) {
    const args = ["--app-id", "Cloudroom", "--reason", REASON, "--inhibit", "idle"];
    return [GNOME_INHIBIT, [...args, ...untilPidExits]];
  }
  // Elsewhere, a logind idle lock stops idle sleep and screen off (KDE, Sway,
  // Hyprland). Never take a sleep lock: it makes lid close and Suspend fail.
  if (!exists(SYSTEMD_INHIBIT)) return null;
  const args = ["--what=idle", "--who=Cloudroom", `--why=${REASON}`, "--mode=block"];
  return [SYSTEMD_INHIBIT, [...args, ...untilPidExits]];
}

const supported = keepAwakeCommand(process.platform, process.pid, false) !== null;
let state: HostState = "off";
let helper: ChildProcess | null = null;
let restart: ReturnType<typeof setTimeout> | null = null;
let restartMs = RESTART_MIN_MS;
/** Helpers in a row that ended before `HEALTHY_MS`. */
let fastExits = 0;
/** Stops the daemon from closing this idle worker, which would end the helper. */
let lease: ExperimentalHostWorkerLease | null = null;

/** Restart a helper that ended after `ranMs`, unless it keeps ending at once. */
function restartLater(ranMs: number, command: string): void {
  if (ranMs >= HEALTHY_MS) {
    restartMs = RESTART_MIN_MS;
    fastExits = 0;
  } else if (++fastExits >= MAX_FAST_EXITS) {
    console.warn(
      `Keep Awake: ${command} ended ${MAX_FAST_EXITS} times in a row right after it started. ` +
        "Security software may be blocking it. Keep Awake stays off on this host until its state changes.",
    );
    return;
  }
  restart = setTimeout(() => {
    restart = null;
    start();
  }, restartMs);
  restartMs = Math.min(restartMs * 2, RESTART_MAX_MS);
}

function start(): void {
  const command = state === "off" ? null : keepAwakeCommand(process.platform, process.pid, state === "display");
  if (command === null || helper !== null || restart !== null) return;
  if (fastExits >= MAX_FAST_EXITS) return; // keeps failing: wait for a new state
  const startedAt = Date.now();
  let next: ChildProcess;
  try {
    next = spawn(command[0], command[1], { stdio: "ignore", windowsHide: true });
  } catch {
    restartLater(0, command[0]);
    return;
  }
  helper = next;
  const ended = (): void => {
    if (helper !== next) return; // stopped on purpose, or already handled
    helper = null;
    restartLater(Date.now() - startedAt, command[0]);
  };
  next.once("error", ended).once("exit", ended);
}

function stopHelper(): void {
  if (restart !== null) clearTimeout(restart);
  restart = null;
  restartMs = RESTART_MIN_MS;
  fastExits = 0;
  const running = helper;
  helper = null;
  running?.kill("SIGTERM");
}

function stop(): void {
  state = "off";
  stopHelper();
  void lease?.dispose();
  lease = null;
}

export default experimental_defineHostEntry({
  contract: keepAwakeHostContract,
  handlers: {
    setState({ state: next }, context) {
      if (next === "off" || !supported) {
        stop();
      } else {
        if (next !== state) stopHelper(); // a new state needs a helper with other flags
        state = next;
        lease ??= context.experimental_retainWorker();
        start();
      }
      // A helper that keeps failing counts as unsupported until the state
      // changes, so the server stops retrying it.
      return {
        state: helper === null ? "off" : state,
        supported: supported && fastExits < MAX_FAST_EXITS,
      };
    },
  },
  dispose: stop,
});
