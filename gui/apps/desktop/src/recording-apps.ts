import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, powerMonitor } from "electron";

const run = promisify(execFile);
const POLL_MS = 4_000;
const EXEC_TIMEOUT_MS = 2_000;

// Hardcoded allowlist of local recording/streaming apps, checked by process name only.
// Never inspects command-line arguments, window titles, or other processes; never logged or sent.
const MACOS_PATTERN =
  "^(OBS|Loom|QuickTime Player|Screen Studio|Streamlabs Desktop|ScreenFlow|Camtasia( [0-9]+)?|Kap)$";

const MACOS_NAMES: readonly [prefix: string, label: string][] = [
  ["obs", "OBS"],
  ["loom", "Loom"],
  ["quicktime playe", "QuickTime Player"],
  ["screen studio", "Screen Studio"],
  ["streamlabs desk", "Streamlabs"],
  ["screenflow", "ScreenFlow"],
  ["camtasia", "Camtasia"],
  ["kap", "Kap"],
];

const LINUX_NAMES: Record<string, string> = {
  obs: "OBS",
  "obs-studio": "OBS",
  streamlabs: "Streamlabs",
  simplescreenrec: "SimpleScreenRecorder",
  kazam: "Kazam",
  kooha: "Kooha",
  "gpu-screen-reco": "GPU Screen Recorder",
  "wf-recorder": "wf-recorder",
};

const WINDOWS_NAMES: Record<string, string> = {
  "obs64.exe": "OBS",
  "obs32.exe": "OBS",
  "obs.exe": "OBS",
  "streamlabs desktop.exe": "Streamlabs",
  "streamlabs obs.exe": "Streamlabs",
  "xsplit.core.exe": "XSplit",
  "xsplit.broadcaster.exe": "XSplit",
  "xsplit.gamecaster.exe": "XSplit",
  "loom.exe": "Loom",
  "camtasiastudio.exe": "Camtasia",
  "camrecorder.exe": "Camtasia",
  "bandicam.exe": "Bandicam",
};

async function detectMacOS(): Promise<string | null> {
  try {
    const { stdout } = await run("/usr/bin/pgrep", ["-xil", MACOS_PATTERN], {
      timeout: EXEC_TIMEOUT_MS,
    });
    for (const line of stdout.split("\n")) {
      const space = line.indexOf(" ");
      if (space === -1) continue;
      const name = line.slice(space + 1).trim().toLowerCase();
      for (const [prefix, label] of MACOS_NAMES) {
        if (name === prefix || name.startsWith(prefix)) return label;
      }
    }
    return null;
  } catch {
    // pgrep exits 1 when nothing matches.
    return null;
  }
}

async function detectLinux(): Promise<string | null> {
  try {
    const entries = await readdir("/proc");
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const comm = await readFile(`/proc/${entry}/comm`, "utf8").catch(() => "");
      const label = LINUX_NAMES[comm.trim().toLowerCase()];
      if (label) return label;
    }
    return null;
  } catch {
    return null;
  }
}

async function detectWindows(): Promise<string | null> {
  const tasklist = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "tasklist.exe",
  );
  try {
    const { stdout } = await run(tasklist, ["/FO", "CSV", "/NH"], {
      timeout: EXEC_TIMEOUT_MS,
      windowsHide: true,
    });
    for (const line of stdout.split("\n")) {
      const match = /^"([^"]+)"/.exec(line.trim());
      if (!match) continue;
      const label = WINDOWS_NAMES[match[1]!.toLowerCase()];
      if (label) return label;
    }
    return null;
  } catch {
    return null;
  }
}

function detectRecordingAppOnce(): Promise<string | null> {
  if (process.platform === "darwin") return detectMacOS();
  if (process.platform === "linux") return detectLinux();
  if (process.platform === "win32") return detectWindows();
  return Promise.resolve(null);
}

function hasVisibleWindow(): boolean {
  return BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && !win.isMinimized(),
  );
}

export interface RecordingAppDetector {
  setEnabled(enabled: boolean): void;
  stop(): void;
}

/**
 * Watches locally for a known recording app while opted in (`While recording`).
 * Runs only while enabled, awake, and a Cloudroom window is visible.
 */
export function createRecordingAppDetector(
  onChange: (appName: string | null) => void,
): RecordingAppDetector {
  let enabled = false;
  let suspended = false;
  let checking = false;
  let generation = 0;
  let detected: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  const publish = (next: string | null) => {
    if (next === detected) return;
    detected = next;
    onChange(next);
  };

  const checkNow = (force = false) => {
    if (!enabled || suspended || checking) return;
    if (!force && !hasVisibleWindow()) return;
    const myGen = generation;
    checking = true;
    void detectRecordingAppOnce()
      .then((found) => {
        if (myGen === generation && enabled) publish(found);
      })
      .finally(() => {
        checking = false;
      });
  };

  const stopTimer = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };

  const startTimer = () => {
    if (timer !== null) return;
    timer = setInterval(() => checkNow(false), POLL_MS);
    timer.unref();
  };

  const onFocus = () => checkNow(true);
  const onSuspend = () => {
    suspended = true;
  };
  const onResume = () => {
    suspended = false;
    checkNow(true);
  };

  const detachEvents = () => {
    app.off("browser-window-focus", onFocus);
    powerMonitor.off("suspend", onSuspend);
    powerMonitor.off("resume", onResume);
  };

  const attachEvents = () => {
    app.on("browser-window-focus", onFocus);
    powerMonitor.on("suspend", onSuspend);
    powerMonitor.on("resume", onResume);
  };

  return {
    setEnabled(next) {
      if (next === enabled) {
        if (next) checkNow(true);
        return;
      }
      generation += 1;
      enabled = next;
      if (!next) {
        stopTimer();
        detachEvents();
        publish(null);
        return;
      }
      attachEvents();
      startTimer();
      checkNow(true);
    },
    stop() {
      generation += 1;
      enabled = false;
      stopTimer();
      detachEvents();
      detected = null;
    },
  };
}
