// Watches the talk bar's key. A lone modifier (Right Cmd) needs Core's `talk-key` helper, since Electron can't see one
// or any key's release. A normal shortcut goes to the system as usual.
import { spawn, type ChildProcess } from "node:child_process";
import { globalShortcut } from "electron";
import { isTalkKey, type AppShortcut } from "@cloudroom/domain";
import { formatElectronAccelerator } from "./desktop-menu-shortcuts.js";

/** Shorter is a tap, or the start of a shortcut like Cmd+C. */
const HOLD_MS = 200;
/** A press this short is a tap, even if the pill already showed. */
const TAP_MS = 300;
const DOUBLE_TAP_MS = 400;
/** Another key this early makes it a shortcut. Later, it is a slip, and the recording goes on. */
const SHORTCUT_MS = 1_000;
/** Without a macOS permission the helper can't tell the pill's own keys from others. The pill says so within this. */
const OWN_KEY_MS = 80;
const RESTART_MS = 5_000;

export interface TalkKeyEvents {
  /** True while the pill is open: the next press sends, whatever opened it. */
  isOpen(): boolean;
  start(handsFree: boolean): void;
  /** `isRelease`: they let go of the key, instead of pressing it again. */
  send(isRelease: boolean): void;
  /** To the next place. */
  switchTarget(): void;
  cancel(): void;
  leave(): void;
}

export interface TalkKey {
  set(shortcut: AppShortcut | null): void;
  /** One of the pill's own keys was pressed, so it's no shortcut of another app. */
  pill(): void;
}

/** Turns presses into what the user means: hold, double-tap, or press again to send. */
export function createTalkKeyPresses(events: TalkKeyEvents) {
  let downAt = 0;
  let tappedAt = -Infinity;
  let pillAt = -Infinity;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while another key may still turn out to be the pill's own. */
  let otherTimer: ReturnType<typeof setTimeout> | undefined;
  /** What this press already did, so its release does nothing more. */
  let press:
    | "new"
    | "holding"
    | "doubled"
    | "sending"
    | "tap"
    | "second tap"
    | "sending tap"
    | "done" = "done";
  const clear = () => {
    clearTimeout(holdTimer);
    clearTimeout(otherTimer);
    otherTimer = undefined;
  };
  return {
    disconnect() {
      clear();
      press = "done";
      tappedAt = pillAt = -Infinity;
      if (events.isOpen()) events.leave();
    },
    down(now = Date.now()) {
      clear();
      downAt = now;
      press = "done";
      // On release, since Cmd+C in the text box starts the same way.
      if (events.isOpen()) press = "sending";
      else if (now - tappedAt < DOUBLE_TAP_MS) {
        press = "doubled";
        events.start(true);
      } else {
        press = "new";
        holdTimer = setTimeout(() => {
          press = "holding";
          events.start(false);
        }, HOLD_MS);
      }
      tappedAt = -Infinity;
    },
    /** Ctrl, where the key is Ctrl + Win. People press it all day, so only a short press with nothing else counts. */
    tap(now = Date.now()) {
      clear();
      downAt = now;
      press = events.isOpen()
        ? "sending tap"
        : now - tappedAt < DOUBLE_TAP_MS
          ? "second tap"
          : "tap";
      tappedAt = -Infinity;
    },
    up(now = Date.now()) {
      const isShortcut = otherTimer !== undefined;
      clear();
      const isTap = now - downAt < TAP_MS;
      if (isShortcut) events.cancel();
      else if (press === "holding") {
        if (isTap) events.cancel();
        else events.send(true);
      } else if (press === "sending" || (press === "sending tap" && isTap))
        events.send(false);
      else if (press === "second tap" && isTap) events.start(true);
      if ((press === "new" || press === "holding" || press === "tap") && isTap)
        tappedAt = now;
      press = "done";
    },
    other(now = Date.now()) {
      clearTimeout(holdTimer);
      if (press === "holding" || press === "doubled") {
        if (now - downAt >= SHORTCUT_MS || now - pillAt < OWN_KEY_MS) return;
        clearTimeout(otherTimer);
        otherTimer = setTimeout(() => {
          otherTimer = undefined;
          press = "done";
          events.cancel();
        }, OWN_KEY_MS);
        return;
      }
      press = "done";
    },
    /** Enter, → or Tab. They are the pill's only once it shows: until then, it's a shortcut like Ctrl+→. */
    pill(now = Date.now()) {
      pillAt = now;
      clearTimeout(otherTimer);
      otherTimer = undefined;
      if (press === "holding" || press === "doubled") return;
      clearTimeout(holdTimer);
      press = "done";
    },
    /** Shift with Ctrl + Win, where Windows keeps Enter and the arrows. */
    switch() {
      if (press === "holding") events.switchTarget();
      else {
        clear();
        press = "done";
      }
    },
    /** Esc while the key is down. Unlike other keys, it always means cancel. */
    escape() {
      clear();
      if (press === "holding" || press === "doubled") events.cancel();
      press = "done";
    },
  };
}

export function createTalkKey(
  options: TalkKeyEvents & {
    /** Core's binary, or null if this build has none. */
    helperPath(): string | null;
    log(message: string): void;
  },
): TalkKey {
  const presses = createTalkKeyPresses(options);
  let current = "";
  let stop: () => void = () => {};

  const watch = (key: string): (() => void) => {
    let child: ChildProcess | undefined;
    let restart: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      const path = options.helperPath();
      if (path === null) {
        options.log(`[desktop] No helper to watch ${key}, so the talk bar needs a normal shortcut`);
        return;
      }
      const helper = spawn(path, ["talk-key", key], {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      });
      child = helper;
      let isReady = false;
      let rest = "";
      helper.stdout.setEncoding("utf8").on("data", (data: string) => {
        if (child !== helper) return;
        const lines = (rest + data).split("\n");
        rest = lines.pop() ?? "";
        for (const line of lines) {
          if (line === "ready") isReady = true;
          else if (line === "down") presses.down();
          else if (line === "tap") presses.tap();
          else if (line === "up") presses.up();
          else if (line === "other") presses.other();
          else if (line === "pill") presses.pill();
          else if (line === "switch") presses.switch();
          else if (line === "escape") presses.escape();
        }
      });
      helper.stdin.on("error", () => undefined);
      helper.on("error", () => undefined);
      helper.on("close", (code) => {
        if (child !== helper) return;
        // A crash isn't a release. Keep their words without sending.
        presses.disconnect();
        options.log(`[desktop] The talk key helper ended (${code})`);
        // A Core without the command never gets ready, and never will.
        if (isReady) restart = setTimeout(run, RESTART_MS);
      });
    };
    run();
    return () => {
      clearTimeout(restart);
      const helper = child;
      child = undefined;
      helper?.kill();
      presses.disconnect();
    };
  };

  const register = (shortcut: AppShortcut): (() => void) => {
    const accelerator = formatElectronAccelerator(shortcut);
    const press = () => {
      if (options.isOpen()) options.send(false);
      else options.start(true);
    };
    let isRegistered = false;
    try {
      isRegistered =
        accelerator !== undefined && globalShortcut.register(accelerator, press);
    } catch {
      // Electron throws on keys it has no name for, like Š.
    }
    if (!isRegistered || accelerator === undefined) {
      options.log(`[desktop] Can't use ${accelerator ?? shortcut.key} to open the talk bar: another app has it, or Electron doesn't know it`);
      return () => {};
    }
    return () => globalShortcut.unregister(accelerator);
  };

  return {
    set(shortcut) {
      const next = JSON.stringify(shortcut);
      if (next === current) return;
      current = next;
      stop();
      stop = shortcut === null
        ? () => {}
        : isTalkKey(shortcut.key)
          ? watch(shortcut.key)
          : register(shortcut);
    },
    pill: () => presses.pill(),
  };
}
