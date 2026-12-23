import type { HostPlatform } from "./workspaces.js";

// What UI text calls the user's own computer: "Mac" on macOS, "computer" on Linux (ADR 0180).
// Node also reports "MacIntel" on macOS, so the server and the desktop app use it too.
// iPhones and iPads say "Mac": nearly every phone user pairs with one.
// Read through globalThis: the Workers demo server has no DOM types.
const platform = (globalThis as { navigator?: { platform?: string } }).navigator?.platform ?? "";
const isMac = /Mac|iPhone|iPad/u.test(platform);

export const COMPUTER = isMac ? "Mac" : "computer";
export const COMPUTER_TITLE = isMac ? "Mac" : "Computer";

// The same names from a host's own OS, for a screen that shows another computer: a Mac viewing a Windows PC's
// Cloudroom must not call it "This Mac". An unknown OS keeps this client's guess.
export function computerName(host: HostPlatform | null | undefined): {
  name: string;
  title: string;
} {
  const mac = !host || host === "unknown" ? isMac : host === "darwin";
  return mac
    ? { name: "Mac", title: "Mac" }
    : { name: "computer", title: "Computer" };
}
