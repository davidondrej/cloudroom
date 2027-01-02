// The small pill over any app that shows what the user says while they hold the talk key (docs/scopes/talk-bar.md).
// It only shows things. The app window records, sends and saves, so the pill stays small.
import {
  BaseWindow,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
} from "electron";
import {
  roomDesktopTalkBarActionSchema,
  roomDesktopTalkBarStateSchema,
  type RoomDesktopTalkBarAction,
  type RoomDesktopTalkBarState,
} from "@cloudroom/desktop-contract";
import type { AppShortcut } from "@cloudroom/domain";
import {
  TALK_BAR_ACTION_CHANNEL,
  TALK_BAR_BOX_CHANNEL,
  TALK_BAR_LEVEL_CHANNEL,
  TALK_BAR_STATE_CHANNEL,
  TALK_BAR_VIEW_CHANNEL,
  type TalkBarBox,
  type TalkBarBoxes,
  type TalkBarView,
} from "./talk-bar-ipc.js";
import { talkBarPageUrl } from "./talk-bar-page.js";
import { createTalkKey } from "./talk-key.js";

// Fixed, and mostly see-through: resizing a window while words come in makes it jump.
const WIDTH = 560;
const HEIGHT = 300;
/** The pill's own fade-out, and a frame or two for its glass. */
const FADE_MS = 230;
const SENT_MS = 1_100;
const FAILED_MS = 2_400;
/** How long the app window gets to answer, once they let go. */
const ANSWER_MS = 1_500;
/** And from the press until it records. It may have to open first. */
const OPEN_MS = 15_000;
const MOUSE_MS = 60;
const BORROW_MS = 50;
/** Shortcuts the text box needs. Any other would reach the app's own menu, and Cmd+W archives a thread there. */
const EDIT_KEYS = new Set([
  "a",
  "c",
  "v",
  "x",
  "y",
  "z",
  "enter",
  "backspace",
  "delete",
  "arrowleft",
  "arrowright",
  "arrowup",
  "arrowdown",
]);
/** A held key is part of every other key they press. Not for Ctrl + Win: Windows has its own Ctrl+Win+Enter and →. */
const HELD: Record<string, string> = {
  MetaRight: "Command+",
  ControlRight: "Control+",
  AltRight: "Alt+",
  ShiftRight: "Shift+",
};

const isMac = process.platform === "darwin";

/** Only macOS can blur behind a shape this small. It rounds the corners by 16, so the page does too. */
function createGlass(): BaseWindow {
  const glass = new BaseWindow({
    width: 100,
    height: 34,
    type: "panel",
    vibrancy: "fullscreen-ui",
    visualEffectState: "active",
    frame: false,
    focusable: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
  });
  glass.setAlwaysOnTop(true, "screen-saver");
  glass.setVisibleOnAllWorkspaces(true, {
    visibleOnFullScreen: true,
    skipTransformProcessType: true,
  });
  glass.setIgnoreMouseEvents(true);
  return glass;
}

interface TalkBarOptions {
  preloadPath: string;
  /** Core's binary, which watches the key, or null if this build has none. */
  helperPath(): string | null;
  /** The app window that does the work. Opens one if all are closed. */
  getAppWindow(): Promise<BrowserWindow | null>;
  /** True while another app window has the mic. */
  isRecordingElsewhere(appWindow: BrowserWindow): boolean;
  isAppSender(event: Electron.IpcMainEvent): boolean;
  log(message: string): void;
}

export interface TalkBar {
  /** Null turns it off. */
  setShortcut(shortcut: AppShortcut | null): void;
  /** Gets the pill's window ready while an app window is open, so the first press shows it at once. */
  warm(): void;
  /** Lets go of its window, so a closed app can quit. */
  rest(): void;
  owns(window: BrowserWindow): boolean;
}

/** From one press until its message is sent. */
interface Session {
  id: number;
  worker: Promise<BrowserWindow | null>;
  /** The worker's page, once it is known. */
  sender: Electron.WebContents | null;
  state: RoomDesktopTalkBarState | null;
  /** They let go or pressed Enter. The next press starts a new one. */
  isSent: boolean;
  isEditing: boolean;
  stopWatching: () => void;
}

export function createTalkBar(options: TalkBarOptions): TalkBar {
  let bar: BrowserWindow | null = null;
  let session: Session | null = null;
  // From the time, so a message that an earlier run left behind never has the same one.
  let lastId = Date.now();
  let current: AppShortcut | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let answerTimer: ReturnType<typeof setTimeout> | undefined;
  let mouseTimer: ReturnType<typeof setInterval> | undefined;
  let boxes: TalkBarBoxes | null = null;
  /** Behind the pill, and behind its words. */
  let glass: { pill: BaseWindow; caption: BaseWindow } | null = null;
  let isShown = false;
  /** An app window is open, so the pill should be ready. */
  let isWanted = false;
  /** For a pill that was still loading when it came. */
  let lastView: TalkBarView | null = null;
  /** An earlier message failed while they were already saying the next one. */
  let missed: string | null = null;
  let grabbed: string[] = [];

  const show = (view: TalkBarView) => {
    lastView = view;
    if (bar && !bar.isDestroyed())
      bar.webContents.send(TALK_BAR_VIEW_CHANNEL, view);
  };
  const tell = (to: Session, action: RoomDesktopTalkBarAction) =>
    void to.worker.then((worker) => {
      // The window came too late for it.
      if (action.type === "open" && session !== to) return;
      if (worker && !worker.isDestroyed())
        worker.webContents.send(TALK_BAR_ACTION_CHANNEL, action);
    });

  const switchByKey = () => {
    key.pill();
    switchTarget();
  };
  /** While they talk, these keys are for the pill, in whatever app they are. */
  const grabKeys = (onlyEscape = false) => {
    const held = HELD[current?.key ?? ""];
    for (const prefix of held ? ["", held] : [""])
      for (const [key, press] of [
        // From another app it only closes the pill: they may not have meant it, and the words have no other copy.
        ["Escape", onlyEscape ? leave : cancel],
        ...(onlyEscape
          ? []
          : ([
              ["Return", switchByKey],
              ["Right", switchByKey],
              ["Tab", switchByKey],
            ] as const)),
      ] as const) {
        // macOS keeps Cmd+Tab for itself.
        if (isMac && key === "Tab" && prefix !== "") continue;
        const accelerator = prefix + key;
        if (
          !globalShortcut.isRegistered(accelerator) &&
          globalShortcut.register(accelerator, press)
        )
          grabbed.push(accelerator);
      }
  };
  const letKeysGo = () => {
    for (const accelerator of grabbed) globalShortcut.unregister(accelerator);
    grabbed = [];
  };

  const placeGlass = () => {
    if (!glass || !bar) return;
    const { x, y } = bar.getBounds();
    for (const part of ["pill", "caption"] as const) {
      const box = isShown ? boxes?.[part] : null;
      if (!box) {
        glass[part].hide();
        continue;
      }
      glass[part].setBounds({
        x: Math.round(x + box.x),
        y: Math.round(y + box.y),
        width: Math.round(box.width),
        height: Math.round(box.height),
      });
      glass[part].setOpacity(box.opacity);
      if (!glass[part].isVisible()) glass[part].showInactive();
    }
  };

  /** Takes the mouse only on the pill, and on text that waits. */
  const followMouse = () => {
    let isOver = false;
    clearInterval(mouseTimer);
    mouseTimer = setInterval(() => {
      if (!bar || !boxes) return;
      const mouse = screen.getCursorScreenPoint();
      const { x, y } = bar.getBounds();
      const isOn = (box: TalkBarBox | null) =>
        box !== null &&
        mouse.x >= x + box.x &&
        mouse.y >= y + box.y &&
        mouse.x <= x + box.x + box.width &&
        mouse.y <= y + box.y + box.height;
      const next =
        isOn(boxes.pill) || (boxes.isEditable && isOn(boxes.caption));
      if (next !== isOver) bar.setIgnoreMouseEvents(!next);
      isOver = next;
    }, MOUSE_MS);
  };

  const place = () => {
    const window = warm();
    const { workArea } = screen.getDisplayNearestPoint(
      screen.getCursorScreenPoint(),
    );
    window.setBounds({
      width: WIDTH,
      height: HEIGHT,
      x: Math.round(workArea.x + (workArea.width - WIDTH) / 2),
      y: workArea.y + workArea.height - HEIGHT,
    });
    clearTimeout(hideTimer);
    window.setIgnoreMouseEvents(true);
    isShown = true;
    placeGlass();
    window.showInactive();
    followMouse();
  };

  /** Its page never answered, so it can't say that it's done, and would stay awake. */
  const letSleep = () => {
    if (session?.state || !session?.sender || session.sender.isDestroyed())
      return;
    session.sender.setBackgroundThrottling(true);
  };
  const hide = () => {
    letKeysGo();
    clearTimeout(answerTimer);
    letSleep();
    session?.stopWatching();
    session = null;
    show({ type: "hide" });
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      clearInterval(mouseTimer);
      isShown = false;
      placeGlass();
      bar?.hide();
      if (missed === null) return;
      place();
      fail(missed);
    }, FADE_MS);
  };
  const hideIn = (ms: number) => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hide, ms);
  };
  /** Ends it, and says why. */
  const fail = (note: string) => {
    missed = null;
    letKeysGo();
    letSleep();
    session?.stopWatching();
    session = null;
    show({ type: "show", id: 0, handsFree: false, note });
    hideIn(FAILED_MS);
  };

  const giveUpIn = (opened: Session, ms: number) => {
    clearTimeout(answerTimer);
    answerTimer = setTimeout(() => {
      if (session !== opened) return;
      const step = opened.state?.step;
      if (step !== undefined && step !== "opening") return;
      tell(opened, { type: "cancel", id: opened.id });
      fail(
        step === undefined
          ? "Cloudroom is still starting. Try again."
          : "The mic didn't open. Try again.",
      );
    }, ms);
  };

  const isOpen = () => session !== null && !session.isSent;

  const start = (handsFree: boolean) => {
    place();
    session?.stopWatching();
    let problem = "Open Cloudroom first";
    const opened: Session = (session = {
      id: ++lastId,
      worker: options
        .getAppWindow()
        .then((found) => {
          if (!found || !options.isRecordingElsewhere(found)) return found;
          problem = "Cloudroom is already recording";
          return null;
        })
        .catch(() => null),
      sender: null,
      state: null,
      isSent: false,
      isEditing: false,
      stopWatching: () => {},
    });
    show({ type: "show", id: opened.id, handsFree, note: null });
    grabKeys();
    giveUpIn(opened, OPEN_MS);
    tell(opened, { type: "open", id: opened.id });
    void opened.worker.then((worker) => {
      if (session !== opened) return;
      if (!worker || worker.isDestroyed()) return fail(problem);
      const { webContents } = worker;
      opened.sender = webContents;
      // It records while hidden or behind other apps, where its timers would slow down. This also makes its page count as
      // visible, so it hears of the press first (`setWindowBorrowed`).
      setTimeout(() => {
        if (
          session === opened &&
          opened.state?.step !== "failed" &&
          !webContents.isDestroyed()
        )
          webContents.setBackgroundThrottling(false);
      }, BORROW_MS);
      const lost = () => {
        if (session === opened) fail("Cloudroom reloaded. Try again.");
      };
      worker.once("closed", lost);
      webContents.once("render-process-gone", lost);
      webContents.once("did-navigate", lost);
      opened.stopWatching = () => {
        if (worker.isDestroyed()) return;
        worker.off("closed", lost);
        webContents.off("render-process-gone", lost);
        webContents.off("did-navigate", lost);
      };
    });
  };

  const send = (isRelease: boolean) => {
    if (!session || session.isSent) return;
    const step = session.state?.step;
    if (session.isEditing || step === "waiting" || step === "writing") {
      if (!isRelease) show({ type: "submit" });
      return;
    }
    const sent = session;
    sent.isSent = true;
    letKeysGo();
    tell(sent, { type: "send", id: sent.id, text: null });
    if (!sent.state) giveUpIn(sent, ANSWER_MS);
  };

  function cancel() {
    if (!session) return;
    tell(session, { type: "cancel", id: session.id });
    hide();
  }
  /** The pill closes, and they didn't ask for that: Cloudroom quits, or the key was turned off. */
  function leave() {
    if (!session) return;
    tell(session, { type: "leave", id: session.id });
    hide();
  }
  function switchTarget() {
    if (session) tell(session, { type: "switch", id: session.id });
  }

  const key = createTalkKey({
    isOpen,
    start,
    send,
    switchTarget,
    cancel,
    leave,
    helperPath: options.helperPath,
    log: options.log,
  });

  const close = () => {
    if (!bar) return;
    leave();
    missed = null;
    clearTimeout(hideTimer);
    clearInterval(mouseTimer);
    isShown = false;
    glass?.pill.destroy();
    glass?.caption.destroy();
    glass = null;
    const closing = bar;
    bar = null;
    if (!closing.isDestroyed()) closing.destroy();
  };

  function warm(): BrowserWindow {
    if (bar) return bar;
    boxes = null;
    if (isMac) glass = { pill: createGlass(), caption: createGlass() };
    const opened = (bar = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      title: "Talk to Cloudroom",
      // A panel takes the keyboard, and the app under it stays the active one.
      ...(isMac ? { type: "panel" } : {}),
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      webPreferences: {
        // Ready to draw the moment it shows.
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        preload: options.preloadPath,
        sandbox: true,
      },
    }));
    // Above its glass.
    opened.setAlwaysOnTop(true, "screen-saver", 1);
    if (process.platform !== "win32")
      // Without the skip, macOS hides Cloudroom's Dock icon for a moment.
      opened.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    const { webContents } = opened;
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    webContents.on("will-navigate", (event) => event.preventDefault());
    webContents.on("before-input-event", (event, input) => {
      const isCommand = isMac ? input.meta : input.control && !input.alt;
      if (isCommand && !EDIT_KEYS.has(input.key.toLowerCase()))
        event.preventDefault();
    });
    webContents.on("render-process-gone", () => {
      if (bar !== opened) return;
      close();
    });
    opened.on("closed", () => {
      if (bar !== opened) return;
      close();
    });
    opened.on("blur", () => {
      if (session?.state?.step === "waiting") grabKeys(true);
    });
    opened.on("focus", letKeysGo);
    webContents.once("did-finish-load", () => {
      if (bar !== opened || !isShown || !lastView) return;
      webContents.send(TALK_BAR_VIEW_CHANNEL, lastView);
      if (session?.state)
        webContents.send(TALK_BAR_STATE_CHANNEL, session.state);
    });
    void opened.loadURL(talkBarPageUrl(isMac)).catch(() => undefined);
    return opened;
  }

  ipcMain.on(TALK_BAR_ACTION_CHANNEL, (event, payload: unknown) => {
    if (!bar || event.sender !== bar.webContents) return;
    const action = roomDesktopTalkBarActionSchema.safeParse(payload).data;
    if (!action || !session || action.id !== session.id) return;
    if (action.type === "cancel") cancel();
    else if (action.type === "send" && action.text === null) send(true);
    else {
      if (action.type === "edit") {
        session.isEditing = true;
        key.pill();
        letKeysGo();
        bar.focus();
      } else if (action.type === "send") {
        if (session.isSent) return;
        session.isSent = true;
        letKeysGo();
      }
      tell(session, action);
    }
  });
  ipcMain.on(TALK_BAR_BOX_CHANNEL, (event, next: TalkBarBoxes) => {
    if (!bar || event.sender !== bar.webContents) return;
    boxes = next;
    placeGlass();
  });
  ipcMain.on(TALK_BAR_LEVEL_CHANNEL, (event, level: unknown) => {
    if (
      bar &&
      session &&
      options.isAppSender(event) &&
      typeof level === "number"
    )
      bar.webContents.send(TALK_BAR_LEVEL_CHANNEL, level);
  });
  ipcMain.on(TALK_BAR_STATE_CHANNEL, (event, payload: unknown) => {
    if (!options.isAppSender(event)) return;
    if (payload === null) {
      // Nothing left to do in this window, or a newer press is already on its way there.
      const isIts = session?.sender === event.sender;
      const isDone = ["sent", "failed"].includes(session?.state?.step ?? "");
      if (!isIts || isDone) event.sender.setBackgroundThrottling(true);
      // It had this one, and forgot it before it was done.
      else if (session?.state) fail("Cloudroom reloaded. Try again.");
      return;
    }
    const state = roomDesktopTalkBarStateSchema.safeParse(payload).data;
    if (!state || !bar) return;
    if (state.id !== session?.id) {
      // Its pill is gone, so nobody can see that its words wait.
      if (state.step === "waiting")
        event.sender.send(TALK_BAR_ACTION_CHANNEL, { type: "leave", id: state.id });
      if (state.step !== "failed" && !(state.step === "waiting" && state.note)) return;
      // Its pill left before it was sent.
      missed = state.note ?? "Could not send";
      if (session) return;
      place();
      return fail(missed);
    }
    session.state = state;
    bar.webContents.send(TALK_BAR_STATE_CHANNEL, state);
    if (state.step !== "opening" && state.step !== "talking") letKeysGo();
    // They are still in another app, where the pill doesn't hear Esc.
    if (state.step === "waiting" && !bar.isFocused())
      grabKeys(true);
    // It could not go out, so the text is theirs again.
    if (state.step === "waiting") session.isSent = false;
    if (state.step === "sent" || state.step === "failed") {
      session.isSent = true;
      hideIn(state.step === "sent" ? SENT_MS : FAILED_MS);
    }
  });

  return {
    setShortcut(shortcut) {
      if (shortcut === null) close();
      current = shortcut;
      key.set(shortcut);
      if (shortcut && isWanted) warm();
    },
    warm() {
      isWanted = true;
      if (current) warm();
    },
    rest() {
      isWanted = false;
      close();
    },
    owns: (window) => window === bar,
  };
}
