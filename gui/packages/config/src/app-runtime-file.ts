import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import {
  CALLER_TOKEN_HEADER,
  canReadServerKey,
  createServerProofFetch,
  isLocalCallerProofTarget,
  LOOP_GRANT_HEADER,
  SERVER_CALLER_PROOF_PATH,
  SERVER_READ_PROOF_PATH,
} from "./caller-proof.js";
import { resolveConfiguredDataDir, resolveProdDataDir } from "./runtime.js";
import { isProcessRunning } from "./verified-process-stop.js";

const ROOM_APP_RUNTIME_FILE_NAME = "room-runtime.json";
const LEGACY_ROOM_APP_RUNTIME_FILE_NAME = "bb-app-runtime.json";

const roomAppRuntimeFileSchema = z.object({
  entryPath: z.string().min(1),
  pid: z.number().int().positive(),
  surface: z.string().min(1),
  serverUrl: z.string().min(1),
  startedAt: z.string().min(1),
  version: z.string().min(1),
  // This app's server signs every reply (#4456). Older apps leave it out, and older readers ignore it.
  signsReplies: z.literal(true).optional(),
});

export type RoomAppRuntimeFile = z.infer<typeof roomAppRuntimeFileSchema>;

interface WriteRoomAppRuntimeFileArgs {
  dataDir: string;
  entryPath: string;
  pid: number;
  serverUrl: string;
  startedAt: string;
  surface: string;
  version: string;
}

export function formatRoomAppRuntimeFilePath(dataDir: string): string {
  return join(dataDir, ROOM_APP_RUNTIME_FILE_NAME);
}

// Thread history and credentials live here, so other accounts on this computer
// must not read it (#2537). Runs at every start, so old 0755 folders are fixed.
// Windows has no mode bits: the folder is in the user's profile.
async function makeDataDirOwnerOnly(dataDir: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return;
  const info = await stat(dataDir);
  if (info.uid !== process.getuid?.()) {
    throw new Error(`${dataDir} must be owned by this account`);
  }
  if ((info.mode & 0o077) !== 0) await chmod(dataDir, 0o700);
}

export async function writeRoomAppRuntimeFile(
  args: WriteRoomAppRuntimeFileArgs,
): Promise<void> {
  const runtimeFile: RoomAppRuntimeFile = {
    entryPath: args.entryPath,
    pid: args.pid,
    serverUrl: args.serverUrl,
    startedAt: args.startedAt,
    surface: args.surface,
    version: args.version,
    signsReplies: true,
  };
  await makeDataDirOwnerOnly(args.dataDir);
  await writeFile(
    formatRoomAppRuntimeFilePath(args.dataDir),
    `${JSON.stringify(runtimeFile, null, 2)}\n`,
    "utf8",
  );
}

export async function claimRoomAppRuntimeFile(
  args: WriteRoomAppRuntimeFileArgs & { isRunning?: (pid: number) => boolean },
): Promise<boolean> {
  const isRunning = args.isRunning ?? isProcessRunning;
  // The app starts even when it loses the claim, so lock the folder first.
  await makeDataDirOwnerOnly(args.dataDir);
  const existing = await readRoomAppRuntimeFile(args.dataDir);
  if (
    existing !== null &&
    existing.pid !== args.pid &&
    isRunning(existing.pid)
  ) {
    return false;
  }
  await writeRoomAppRuntimeFile(args);
  return true;
}

async function clearRoomAppRuntimeFile(dataDir: string): Promise<void> {
  await rm(formatRoomAppRuntimeFilePath(dataDir), { force: true });
  await rm(join(dataDir, LEGACY_ROOM_APP_RUNTIME_FILE_NAME), { force: true });
}

export async function clearOwnRoomAppRuntimeFile(args: {
  dataDir: string;
  pid: number;
}): Promise<boolean> {
  const runtimeFile = await readRoomAppRuntimeFile(args.dataDir);
  if (runtimeFile === null || runtimeFile.pid !== args.pid) {
    return false;
  }
  await clearRoomAppRuntimeFile(args.dataDir);
  return true;
}

export function roomAppRuntimeVerifyTokens(entryPath: string): string[] {
  return [entryPath, basename(entryPath)];
}

export async function readRoomAppRuntimeFile(
  dataDir: string,
): Promise<RoomAppRuntimeFile | null> {
  for (const filePath of [
    formatRoomAppRuntimeFilePath(dataDir),
    join(dataDir, LEGACY_ROOM_APP_RUNTIME_FILE_NAME),
  ]) {
    let rawContents: string;
    try {
      rawContents = await readFile(filePath, "utf8");
    } catch {
      continue;
    }

    try {
      const parsed = roomAppRuntimeFileSchema.safeParse(
        JSON.parse(rawContents),
      );
      if (parsed.success) return parsed.data;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The data folder of the running Cloudroom app whose server is `serverUrl`, when this caller shares it (#4456): the
 * folder's record names that server and says it signs its replies, its app still runs, and this caller can read the
 * server's key. Null for anything else (an app from before signing, a joined or tunneled machine, a sandbox that hides
 * the key, the app stopped), which stays as it was.
 */
async function sharedServerDataDir(
  serverUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = homedir(),
): Promise<string | null> {
  if (!isLocalCallerProofTarget(serverUrl)) return null;
  try {
    const dataDir = resolveConfiguredDataDir({
      defaultDataDir: resolveProdDataDir({ homeDir }),
      env,
      homeDir,
    });
    const record = await readRoomAppRuntimeFile(dataDir);
    return record?.signsReplies === true &&
      new URL(record.serverUrl).host === new URL(serverUrl).host &&
      isProcessRunning(record.pid) &&
      canReadServerKey(dataDir)
      ? dataDir
      : null;
  } catch {
    return null;
  }
}

/**
 * `fetchImpl` room-cli opts into for its own requests (#4456); the SDK doesn't use it. For a server in this caller's
 * data folder (sharedServerDataDir), every reply must prove it is that app (createServerProofFetch), so no caller-proof
 * file is written for another program on its port. A request with a body or auth header also needs a fresh proven reply
 * first: a caller-proof exchange grants one-shot credit for the immediate next request, else a proven GET /health goes
 * before it so a restart or reconnect can't expose data to a replacement listener. Other servers are reached as before.
 */
export function createSharedServerProofFetch(
  fetchImpl: typeof fetch,
  env: NodeJS.ProcessEnv = process.env,
): typeof fetch {
  const checkedFetches = new Map<string, Promise<typeof fetch | null>>();
  // One-shot proof credit earned by a proven caller-proof exchange for the immediate next request.
  const proofCredits = new Set<string>();
  const wrapped = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    const url = URL.parse(input instanceof Request ? input.url : String(input));
    if (url === null || !isLocalCallerProofTarget(url.origin)) {
      return fetchImpl(input, init);
    }
    const { origin } = url;
    let pending = checkedFetches.get(origin);
    if (pending === undefined) {
      pending = sharedServerDataDir(origin, env).then((dataDir) =>
        dataDir === null
          ? null
          : createServerProofFetch(() => dataDir, fetchImpl),
      );
      checkedFetches.set(origin, pending);
    }
    const checked = await pending;
    if (checked === null) return fetchImpl(input, init);
    const isProofStart =
      url.pathname === SERVER_CALLER_PROOF_PATH ||
      url.pathname === SERVER_READ_PROOF_PATH;
    const isProofPath = url.pathname.startsWith(SERVER_CALLER_PROOF_PATH);
    // Match createServerProofFetch: merge Request headers with init.headers so
    // no credential header on either side goes out before the server proves itself.
    const headers = new Headers(
      input instanceof Request ? input.headers : undefined,
    );
    new Headers(init?.headers).forEach((value, name) => {
      headers.set(name, value);
    });
    const sendsContent =
      (init?.body ?? (input instanceof Request ? input.body : null)) != null ||
      headers.has(CALLER_TOKEN_HEADER) ||
      headers.has(LOOP_GRANT_HEADER) ||
      headers.has("authorization");
    if (sendsContent && !isProofStart && !proofCredits.delete(origin)) {
      const signal =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const health = await checked(new URL("/health", origin), { signal });
      await health.body?.cancel().catch(() => {});
    }
    const response = await checked(input, init);
    if (isProofPath) proofCredits.add(origin);
    return response;
  };
  return wrapped as typeof fetch;
}
