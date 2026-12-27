import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { screen } from "electron";
import { z } from "zod";
import {
  DEFAULT_WINDOW_STATE,
  PRIMARY_WINDOW_STATE_KEY,
  type DisplayWorkArea,
  type PersistedWindowStateEntry,
  type PersistedWindowStateFile,
  type PersistedWindowState,
  type WindowBounds,
  type WindowStateKey,
} from "./types.js";

const WINDOW_STATE_FILE_NAME = "window-state.json";
const MIN_VISIBLE_AREA = 10_000;
let writeCounter = 0;

const windowBoundsSchema = z.object({
  height: z.number().int().positive(),
  width: z.number().int().positive(),
  x: z.number().int(),
  y: z.number().int(),
});

const persistedWindowStateSchema = z.object({
  bounds: windowBoundsSchema,
  isFullScreen: z.boolean(),
  isMaximized: z.boolean(),
});

const persistedWindowStateEntrySchema = persistedWindowStateSchema.extend({
  route: z.string().startsWith("/").optional(),
  stateKey: z.string().min(1),
});

const persistedWindowStateFileSchema = z.object({
  windows: z.array(persistedWindowStateEntrySchema),
});

interface ReadPersistedWindowStateArgs {
  stateKey: WindowStateKey;
  userDataPath: string;
}

interface ReadPersistedWindowStateEntriesArgs {
  userDataPath: string;
}

interface WritePersistedWindowStateEntriesArgs {
  entries: PersistedWindowStateEntry[];
  userDataPath: string;
}

interface RestoreWindowStateArgs {
  displayWorkAreas: DisplayWorkArea[];
  persistedState: PersistedWindowState | null;
}

interface HasVisibleAreaArgs {
  bounds: WindowBounds;
  displayWorkAreas: DisplayWorkArea[];
}

export interface StatefulBrowserWindow {
  getBounds(): WindowBounds;
  getNormalBounds?(): WindowBounds;
  isDestroyed(): boolean;
  isFullScreen(): boolean;
  isMaximized(): boolean;
  isMinimized?(): boolean;
}

interface RestoreBrowserWindowStateArgs {
  displayWorkAreas: DisplayWorkArea[] | null;
  stateKey: WindowStateKey;
  userDataPath: string;
}

interface CreatePersistedWindowStateEntryArgs {
  browserWindow: StatefulBrowserWindow;
  route: string | null;
  stateKey: WindowStateKey;
}

interface IntersectingAreaArgs {
  bounds: WindowBounds;
  workArea: DisplayWorkArea;
}

function windowStatePath(userDataPath: string): string {
  return join(userDataPath, WINDOW_STATE_FILE_NAME);
}

function parsePersistedWindowStateFile(
  rawState: string,
): PersistedWindowStateFile | null {
  const parsedJson = JSON.parse(rawState);
  const parsedFile = persistedWindowStateFileSchema.safeParse(parsedJson);
  if (parsedFile.success) {
    return parsedFile.data;
  }

  const parsedLegacyState = persistedWindowStateSchema.safeParse(parsedJson);
  if (!parsedLegacyState.success) {
    return null;
  }

  return {
    windows: [
      {
        ...parsedLegacyState.data,
        stateKey: PRIMARY_WINDOW_STATE_KEY,
      },
    ],
  };
}

function intersectionArea(args: IntersectingAreaArgs): number {
  const left = Math.max(args.bounds.x, args.workArea.x);
  const right = Math.min(
    args.bounds.x + args.bounds.width,
    args.workArea.x + args.workArea.width,
  );
  const top = Math.max(args.bounds.y, args.workArea.y);
  const bottom = Math.min(
    args.bounds.y + args.bounds.height,
    args.workArea.y + args.workArea.height,
  );
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return width * height;
}

export function hasVisibleArea(args: HasVisibleAreaArgs): boolean {
  return args.displayWorkAreas.some(
    (workArea) =>
      intersectionArea({
        bounds: args.bounds,
        workArea,
      }) >= MIN_VISIBLE_AREA,
  );
}

export function restoreWindowState(
  args: RestoreWindowStateArgs,
): PersistedWindowState {
  if (args.persistedState === null) {
    return DEFAULT_WINDOW_STATE;
  }

  if (
    !hasVisibleArea({
      bounds: args.persistedState.bounds,
      displayWorkAreas: args.displayWorkAreas,
    })
  ) {
    return DEFAULT_WINDOW_STATE;
  }

  return args.persistedState;
}

export async function readPersistedWindowState(
  args: ReadPersistedWindowStateArgs,
): Promise<PersistedWindowState | null> {
  const entries = await readPersistedWindowStateEntries({
    userDataPath: args.userDataPath,
  });
  const entry = entries.find(
    (candidate) => candidate.stateKey === args.stateKey,
  );
  if (entry === undefined) {
    return null;
  }
  return {
    bounds: entry.bounds,
    isFullScreen: entry.isFullScreen,
    isMaximized: entry.isMaximized,
  };
}

export async function readPersistedWindowStateEntries(
  args: ReadPersistedWindowStateEntriesArgs,
): Promise<PersistedWindowStateEntry[]> {
  try {
    const rawState = await readFile(windowStatePath(args.userDataPath), "utf8");
    const parsed = parsePersistedWindowStateFile(rawState);
    if (parsed === null) {
      return [];
    }
    const seen = new Set<WindowStateKey>();
    const deduped: PersistedWindowStateEntry[] = [];
    for (const entry of parsed.windows) {
      if (seen.has(entry.stateKey)) {
        continue;
      }
      seen.add(entry.stateKey);
      deduped.push(entry);
    }
    return deduped;
  } catch {
    return [];
  }
}

export async function writePersistedWindowStateEntries(
  args: WritePersistedWindowStateEntriesArgs,
): Promise<void> {
  await mkdir(args.userDataPath, { recursive: true });
  const targetPath = windowStatePath(args.userDataPath);
  writeCounter += 1;
  const tempPath = `${targetPath}.${process.pid}.${writeCounter}.tmp`;
  const payload = `${JSON.stringify({ windows: args.entries }, null, 2)}\n`;
  try {
    await writeFile(tempPath, payload, "utf8");
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function getDisplayWorkAreas(): DisplayWorkArea[] {
  return screen.getAllDisplays().map((display) => display.workArea);
}

function isValidWindowBounds(bounds: WindowBounds): boolean {
  return (
    Number.isFinite(bounds.x) &&
    Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) &&
    Number.isFinite(bounds.height) &&
    Math.round(bounds.width) > 0 &&
    Math.round(bounds.height) > 0
  );
}

function browserWindowBounds(
  browserWindow: StatefulBrowserWindow,
): WindowBounds | null {
  const isNormalState =
    !browserWindow.isMaximized() &&
    !browserWindow.isFullScreen() &&
    !(browserWindow.isMinimized?.() ?? false);
  // In normal state, getBounds() is always authoritative; Electron's getNormalBounds()
  // can stay stale on Linux after unmaximizing. Only consult getNormalBounds() when
  // maximized, fullscreen, or minimized (avoids saving fullscreen or Windows -32000 bounds).
  const normalBounds = isNormalState
    ? undefined
    : browserWindow.getNormalBounds?.();
  const bounds =
    normalBounds !== undefined && isValidWindowBounds(normalBounds)
      ? normalBounds
      : browserWindow.getBounds();
  if (!isValidWindowBounds(bounds)) {
    return null;
  }
  return {
    height: Math.round(bounds.height),
    width: Math.round(bounds.width),
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
  };
}

export async function restoreBrowserWindowState(
  args: RestoreBrowserWindowStateArgs,
): Promise<PersistedWindowState> {
  return restoreWindowState({
    displayWorkAreas: args.displayWorkAreas ?? getDisplayWorkAreas(),
    persistedState: await readPersistedWindowState({
      stateKey: args.stateKey,
      userDataPath: args.userDataPath,
    }),
  });
}

export function snapshotBrowserWindowState(
  args: CreatePersistedWindowStateEntryArgs,
): PersistedWindowStateEntry | null {
  if (args.browserWindow.isDestroyed()) {
    return null;
  }
  const bounds = browserWindowBounds(args.browserWindow);
  if (bounds === null) {
    return null;
  }
  return {
    bounds,
    isFullScreen: args.browserWindow.isFullScreen(),
    isMaximized: args.browserWindow.isMaximized(),
    ...(args.route === null ? {} : { route: args.route }),
    stateKey: args.stateKey,
  };
}
