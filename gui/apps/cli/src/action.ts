import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { readMachineProxyUrl } from "@cloudroom/config/caller-proof";
import { isLoopbackHostname } from "@cloudroom/config/loopback";
import { RoomHttpError } from "@cloudroom/sdk/node";
import { getErrorMessage } from "./commands/helpers.js";
import { MACHINE_DATA_ROOTS } from "./commands/machine-enrollment.js";

/** One key for a URL, with every loopback name (localhost, 127.0.0.1, ::1) as the same host. */
function urlKey(raw: string | null | undefined): string | undefined {
  const url = raw ? URL.parse(raw) : null;
  if (!url) return undefined;
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return `${url.protocol}//${isLoopbackHostname(url.hostname) ? "loopback" : url.hostname}:${port}`;
}

/** A thread another Cloudroom app started is known only to that app, even while this computer runs it (#3365): a
 *  miss names the app asked and the other apps this computer runs threads for (enrollments whose daemon saved its
 *  proxy). The app asked is the enrollment whose proxy is ROOM_SERVER_URL, or with none set this computer's own app.
 *  Anything unclear (no match, several, a folder name twice, ROOM_DATA_DIR naming another enrollment, a read error)
 *  gives no hint, as before. */
export function threadNotFoundHint(env = process.env, home = homedir()): string {
  try {
    const roots = MACHINE_DATA_ROOTS.map((dir) => resolve(home, dir));
    const all = roots.flatMap((root) =>
      existsSync(root)
        ? readdirSync(root, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => ({ name: entry.name, dir: join(root, entry.name), proxy: urlKey(readMachineProxyUrl(join(root, entry.name))) }))
        : [],
    );
    if (new Set(all.map((e) => e.name)).size !== all.length) return "";
    const server = env.ROOM_SERVER_URL === undefined ? undefined : urlKey(env.ROOM_SERVER_URL);
    const asked = all.filter((e) => server !== undefined && e.proxy === server);
    if (env.ROOM_SERVER_URL !== undefined && asked.length !== 1) return "";
    const current = env.ROOM_DATA_DIR ? resolve(env.ROOM_DATA_DIR) : undefined;
    if (asked[0] && current && roots.includes(dirname(current)) && current !== asked[0].dir) return "";
    const others = all.filter((e) => e.proxy !== undefined && e !== asked[0]);
    if (others.length === 0) return "";
    const app = asked[0] ? `the Cloudroom app at ${asked[0].name}` : "this computer's own Cloudroom app";
    return ` (asked ${app}). This computer also runs threads for ${others.map((e) => `the Cloudroom app at ${e.name}`).join(", ")}: a thread started in one of those is found only there, even while it runs on this computer. Look it up in that app, or from one of its threads.`;
  } catch {
    return "";
  }
}

export class CliExitError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "CliExitError";
    this.exitCode = exitCode;
  }
}

export function action<TArgs extends readonly unknown[]>(
  handler: (...args: TArgs) => Promise<void>,
): (...args: TArgs) => Promise<void> {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (caught: unknown) {
      if (caught instanceof Error && caught.message.startsWith("process.exit:")) throw caught;
      const code = caught instanceof CliExitError ? caught.exitCode : 1;
      let text = caught instanceof CliExitError ? caught.message : getErrorMessage(caught);
      if (caught instanceof RoomHttpError && caught.code === "thread_not_found") text += threadNotFoundHint();
      console.error(`Error: ${text}`);
      // Set first: a long `thread wait` can outlive its release folder, and with it this chunk (#3872).
      process.exitCode = code;
      const proxy = await import("./plugin-cli-proxy.js").catch(
        () => undefined,
      );
      // Tear down sockets gracefully instead of hard process.exit to avoid Windows UV_HANDLE_CLOSING crashes and hanging requests (#828, #1815).
      await proxy?.exitWhenIdle(code, true);
    }
  };
}
