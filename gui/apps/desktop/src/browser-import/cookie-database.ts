import { readdirSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DesktopBrowserImportFailureReason } from "@cloudroom/host-daemon-contract";
import { ensureDataTempDir } from "@cloudroom/process-utils";

export interface ImportedCookie {
  url: string;
  name: string;
  value: string;
  domain: string | undefined;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  expirationDate: number | undefined;
  sameSite: "unspecified" | "no_restriction" | "lax" | "strict";
}

export interface CookieReadResult {
  cookies: ImportedCookie[];
  undecryptable: number;
  undecryptableHosts: string[];
}

export class BrowserImportError extends Error {
  readonly reason: DesktopBrowserImportFailureReason;
  constructor(
    reason: DesktopBrowserImportFailureReason,
    message?: string,
    options?: { cause?: unknown },
  ) {
    super(message ?? `Browser import failed: ${reason}`, options);
    this.name = "BrowserImportError";
    this.reason = reason;
  }
}

export function bareHost(host: string): string {
  return host.startsWith(".") ? host.slice(1) : host;
}

export function cookieScope(
  host: string,
  path: string,
  secure: boolean,
): { url: string; domain: string | undefined } {
  const isDomainCookie = host.startsWith(".");
  const unwrappedHost = bareHost(host);
  const authority =
    unwrappedHost.includes(":") &&
    !(unwrappedHost.startsWith("[") && unwrappedHost.endsWith("]"))
      ? `[${unwrappedHost}]`
      : unwrappedHost;
  return {
    url: `${secure ? "https" : "http"}://${authority}${path}`,
    domain: isDomainCookie ? host : undefined,
  };
}

export function openReadOnlyDatabase(path: string): DatabaseSync {
  return new DatabaseSync(path, { readOnly: true });
}

const SNAPSHOT_PREFIX = "room-cookie-import-";
let sweptRoot: string | undefined;

// The app's own `.cloudroom-tmp`, not the OS temp folder, where a sandboxed
// agent could swap the snapshot for its own database before it is read
// (#6145). A crash leaves real cookies there, so this run's first snapshot
// removes old ones, in one synchronous step before any of its own exists. One
// app runs per data folder.
function snapshotRoot(dataDir: string): string {
  const root = ensureDataTempDir(dataDir);
  if (sweptRoot !== root) {
    sweptRoot = root;
    for (const name of readdirSync(root))
      if (name.startsWith(SNAPSHOT_PREFIX))
        rmSync(join(root, name), { recursive: true, force: true });
  }
  return root;
}

export async function withCookieDatabaseSnapshot<T>(
  cookiePath: string,
  dataDir: string,
  use: (database: DatabaseSync) => T | Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(snapshotRoot(dataDir), SNAPSHOT_PREFIX));
  const snapshotPath = join(directory, basename(cookiePath));
  try {
    const source = openReadOnlyDatabase(cookiePath);
    try {
      source.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
    } finally {
      source.close();
    }
    const snapshot = openReadOnlyDatabase(snapshotPath);
    try {
      return await use(snapshot);
    } finally {
      snapshot.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export function countRows(path: string, query: string): number | undefined {
  try {
    const database = openReadOnlyDatabase(path);
    try {
      const row = database.prepare(query).get() as
        | { count?: unknown }
        | undefined;
      return typeof row?.count === "number" ? row.count : undefined;
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}
