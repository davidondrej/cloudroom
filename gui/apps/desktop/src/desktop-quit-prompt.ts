import { app, BrowserWindow, dialog, type MessageBoxOptions } from "electron";
import { localServerFetch } from "./local-caller-auth.js";

// Asks before a quit while agents are working, so an accidental Cmd+Q never stops them.
let allowed = false;
let checking = false;

// The system is shutting down, restarting, or logging out: never hold it up.
export function allowQuitWithoutAsking(): void {
  allowed = true;
}

// True when the quit can go ahead now. Otherwise asks the server what is
// running, asks the user if anything is, and calls `retry` to quit.
export function canQuitNow(serverUrl: string | null, retry: () => void): boolean {
  if (allowed) return true;
  if (!checking) {
    checking = true;
    // Never trap the user on a stalled server, but ask before quitting if we couldn't verify.
    const giveUp = new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000));
    void Promise.race([countWorkingAgents(serverUrl), giveUp])
      .catch(() => null)
      .then((count) => count === 0 || askToQuit(count))
      .catch(() => true)
      .then((quit) => {
        checking = false;
        if (!quit) return;
        allowed = true;
        retry();
      });
  }
  return false;
}

// Starting or active threads in every project, Local and Cloud; null when the server couldn't answer.
async function countWorkingAgents(serverUrl: string | null): Promise<number | null> {
  if (serverUrl === null) return 0;
  const response = await localServerFetch(
    `${serverUrl.replace(/\/$/u, "")}/api/v1/threads/running`,
    { signal: AbortSignal.timeout(2_000) },
  );
  if (!response.ok) return null;
  const running: unknown = await response.json();
  return Array.isArray(running) ? running.length : null;
}

async function askToQuit(count: number | null): Promise<boolean> {
  // Quit from the Dock leaves another app in front; bring the box to the user.
  if (process.platform === "darwin") app.focus({ steal: true });
  const options: MessageBoxOptions = {
    buttons: ["Quit", "Cancel"],
    cancelId: 1,
    defaultId: 1,
    detail: "Quitting stops Local agents. Cloud agents keep running.",
    message:
      count === null
        ? "Cloudroom couldn't check if agents are still working."
        : count === 1
          ? "1 agent is still working."
          : `${count} agents are still working.`,
    noLink: true,
    type: "warning",
  };
  const parent = BrowserWindow.getFocusedWindow();
  const { response } =
    parent === null
      ? await dialog.showMessageBox(options)
      : await dialog.showMessageBox(parent, options);
  return response === 0;
}
