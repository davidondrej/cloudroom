import type { AppIdentity } from "./contract.js";

const CHROMIUM_BROWSER_APP_RE =
  /^(?:com\.brave\.(?:browser|origin)|com\.google\.chrome|org\.chromium\.chromium|com\.microsoft\.edgemac|company\.thebrowser\.(?:browser|dia)|ai\.perplexity\.comet)(?:$|\.)|^(?:brave|google-chrome|chrome|chromium|msedge|microsoft-edge|arc)(?:[-.]|$)|^vivaldi\.exe$/i;

// Add an app only when several installs click through it and the route was tried.
const ROUTES: [RegExp, string][] = [
  [
    /^(?:com\.roblox\.robloxstudio|robloxstudiobeta\.exe)$/i,
    "Roblox Studio has its own MCP server for scripts, assets, and playtests. Use its tools if you have them. If not, tell the user once how to turn it on: Assistant > … > Manage MCP Servers > Enable Studio as MCP server, then their agent under Quick connect. New threads get the tools; carry on here meanwhile.",
  ],
  [
    /^com\.apple\.iphonesimulator$/i,
    "Install, open, and screenshot apps with `xcrun simctl` in the shell. Click only for what it can't do.",
  ],
  [
    /^(?:com\.apple\.finder|explorer\.exe)$/i,
    "Find, move, rename, and open files from the shell. Click only for what it can't do.",
  ],
];

/** A faster way to do this app's work than clicking, if we know one. Agents see it once per thread and app. */
export function fasterRoute({ key, name }: AppIdentity, cloud: boolean): string | undefined {
  if (CHROMIUM_BROWSER_APP_RE.test(key))
    return `For ${name}, prefer browser-harness (background tabs, faster than desktop screenshots). If not set up yet, run \`room-cli ${cloud ? "mac " : ""}computer-use setup --browser\`.`;
  return ROUTES.find(([app]) => app.test(key))?.[1];
}
