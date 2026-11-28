const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const HANDLE_ALPHABET = "abcdefghjkmnpqrstvwxyz23456789";
const SERVER_CACHE_MS = 15_000;
const SEEN_WRITE_INTERVAL_MS = 60_000;
const SESSION_SEEN_WRITE_INTERVAL_MS = 5 * 60_000;
export const SHARE_CODE_TTL_MS = 60_000;
/** The native app's one-time sign-in code (phone roadmap Phase 5): the browser sheet hands it to the app at once. */
export const APP_CODE_TTL_MS = 60_000;
/** Native app codes never use a port as their target. */
const APP_TARGET = "app";
export const SESSION_TTL_MS = 365 * 24 * 60 * 60_000;
export const DESKTOP_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

/** Most Macs on one account, and remote hosts on one Mac. Past these, a new one is refused. */
export const MACS_PER_ACCOUNT = 100;
const MACHINES_PER_MAC = 20;
/** Most link names one Mac or remote host keeps. Past this, its oldest unused one goes. */
const NAMES_PER_SERVER = 200;

/**
 * Most sessions and codes of each kind one owner keeps (2026-11-07). Sessions last up to a year, so without these one
 * account could fill the relay's shared database. A new one past the limit ends the oldest of its own kind and owner,
 * never another kind. Each kind's rows all get the same lifetime, so the newest are the ones that expire last. The `?`
 * is the owner. Phone sessions last a year and Mac-to-Mac ones 30 days, which is how `hasPhone` tells them apart too.
 */
export const KEEP = {
  /** Phones signed in with the account at app.cloudroom.run (ADR 0268), per account. */
  phones: { table: "session", rows: "user_id = ? AND target IS NULL AND revoked_at IS NULL", newest: 100 },
  /** Port-share sign-ins, per account. Share codes carry the account (migration 0004). */
  shares: { table: "session", rows: "user_id = ? AND target IS NOT NULL AND revoked_at IS NULL", newest: 200 },
  /** The desktop app's sign-ins to another Mac, per Mac. Each desktop only uses the newest one it made, so another
   *  desktop's sign-in ends only after 200 newer ones to the same Mac. Then the desktop signs in again by itself. */
  macToMac: {
    table: "session",
    rows: `server_id = ? AND target IS NULL AND user_id IS NULL AND revoked_at IS NULL AND expires_at - created_at <= ${DESKTOP_SESSION_TTL_MS}`,
    newest: 200,
  },
  /** Unused native app sign-in codes, per account. */
  appCodes: { table: "code", rows: "user_id = ? AND target = 'app'", newest: 20 },
  /** Unused port-share tickets, per account. */
  shareCodes: { table: "code", rows: "user_id = ? AND target IS NOT NULL AND target <> 'app'", newest: 20 },
} as const;

/**
 * Goes in the same batch, after the insert of `added`. If that insert happened, it keeps `added` and the owner's newest
 * other rows of the kind up to the limit, and ends the rest. A failed insert (a wrong code) ends nothing.
 */
function keepNewest(db: D1Database, kind: keyof typeof KEEP, owner: string, added: string): D1PreparedStatement {
  const { table, rows, newest } = KEEP[kind];
  const key = table === "session" ? "token_hash" : "code_hash";
  return db
    .prepare(
      `DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${rows} AND ${key} <> ? AND EXISTS (SELECT 1 FROM ${table} WHERE ${key} = ?) ORDER BY expires_at DESC, ${key} DESC LIMIT -1 OFFSET ?)`,
    )
    .bind(owner, added, added, newest - 1);
}

export interface Server {
  id: string;
  userId: string;
  handle: string;
  credentialHash: string;
  lastSeenAt: number | null;
  name: string | null;
  /** Set for a remote host: the Mac it runs threads for. */
  ownerServerId: string | null;
  /** An account's own VPS (ADR 0319): not a Mac, and its ports pass straight to the VPS. */
  vps: boolean;
  /** A Cloud-only account's stand-in for a Mac (`cloudServer`): no tunnel ever connects to it. */
  cloud: boolean;
}

export interface Session {
  id: string;
  tokenHash: string;
  serverId: string;
  target: string | null;
  userId: string | null;
  /** True for phone sign-ins (account-bound or 1-year paired), false for 30-day Mac-to-Mac sessions and port shares. */
  isPhone: boolean;
}

export type SessionLookup =
  | { status: "active"; session: Session }
  | { status: "revoked" }
  | { status: "missing" };

export type SessionWithServerLookup =
  | { status: "active"; session: Session; server: Server | null }
  | { status: "revoked" }
  | { status: "missing" };

export interface ActiveSession {
  id: string;
  kind: "phone" | "mac";
  label: string;
  createdAt: number;
  lastSeenAt: number;
  macHandle: string;
  macName: string | null;
}

/** What a readable link opens: a port of a Mac or of its remote host. */
export interface NamedShare {
  server: Server;
  port: string;
}

interface Cached<T> {
  value: T;
  expires: number;
}

const servers = new Map<string, Cached<Server | null>>();
const credentials = new Map<string, Cached<Server | null>>();
const shareNames = new Map<string, Cached<NamedShare | null>>();
const seenWrites = new Map<string, number>();
const sessionSeenWrites = new Map<string, number>();

/**
 * Caches finished lookups only, never a pending one. A pending lookup belongs to the request that started it. When that
 * request is canceled (the app aborts one on every keystroke), Cloudflare drops its lookup and its timers, so every
 * other request waiting on it hung until the app gave up: up to 30 minutes, sends included (2026-11-10).
 */
async function cached<T>(
  map: Map<string, Cached<T>>,
  key: string,
  ttl: number,
  load: () => Promise<T>,
  fresh = false,
): Promise<T> {
  const hit = map.get(key);
  if (!fresh && hit && hit.expires > Date.now()) return hit.value;
  const dropsBefore = drops;
  const value = await load();
  if (drops === dropsBefore) map.set(key, { value, expires: Date.now() + ttl });
  return value;
}

/** Counts every `drop`. A lookup that started before one may hold the old row, so it is not saved. */
let drops = 0;

/** Forgets a Mac or host whose row just changed (revoked, signed out, new key). */
function drop<T>(map: Map<string, Cached<T>>, key: string): void {
  drops += 1;
  map.delete(key);
}

function randomString(alphabet: string, length: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join("");
}

function randomToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

interface ServerRow {
  id: string;
  user_id: string;
  handle: string;
  credential_hash: string;
  last_seen_at: number | null;
  name?: string | null;
  owner_server_id?: string | null;
  kind?: string | null;
}

function toServer(row: ServerRow | null): Server | null {
  return row
    ? {
        id: row.id,
        userId: row.user_id,
        handle: row.handle,
        credentialHash: row.credential_hash,
        lastSeenAt: row.last_seen_at,
        name: row.name ?? null,
        ownerServerId: row.owner_server_id ?? null,
        vps: row.kind === "vps",
        cloud: row.kind === "cloud",
      }
    : null;
}

export function serverByHandle(
  db: D1Database,
  handle: string,
  fresh = false,
): Promise<Server | null> {
  return cached(
    servers,
    handle,
    SERVER_CACHE_MS,
    async () =>
      toServer(
        await db
          .prepare("SELECT * FROM server WHERE handle = ?")
          .bind(handle)
          .first<ServerRow>(),
      ),
    fresh,
  );
}

export async function serverByCredential(
  db: D1Database,
  credential: string,
): Promise<Server | null> {
  if (!credential) return null;
  return toServer(
    await db
      .prepare("SELECT * FROM server WHERE credential_hash = ?")
      .bind(await sha256Hex(credential))
      .first<ServerRow>(),
  );
}

/** A remote host's credential, cached briefly because its daemon sends it on every request. */
export async function machineByCredential(
  db: D1Database,
  credential: string,
): Promise<Server | null> {
  if (!credential) return null;
  const hash = await sha256Hex(credential);
  return cached(credentials, hash, SERVER_CACHE_MS, async () =>
    toServer(
      await db
        .prepare("SELECT * FROM server WHERE credential_hash = ? AND owner_server_id IS NOT NULL")
        .bind(hash)
        .first<ServerRow>(),
    ),
  );
}

export async function serverById(db: D1Database, id: string): Promise<Server | null> {
  return toServer(
    await db.prepare("SELECT * FROM server WHERE id = ?").bind(id).first<ServerRow>(),
  );
}

/** A tunnel's key, read fresh as it opens, and for a remote host whether its Mac has Remote access off (#5633). */
export async function tunnelKey(
  db: D1Database,
  handle: string,
): Promise<{ credentialHash: string; ownerOff: boolean } | null> {
  const row = await db
    .prepare(
      "SELECT server.credential_hash, server.owner_server_id, owner.credential_hash AS owner_hash FROM server LEFT JOIN server AS owner ON owner.id = server.owner_server_id WHERE server.handle = ?",
    )
    .bind(handle)
    .first<{
      credential_hash: string;
      owner_server_id: string | null;
      owner_hash: string | null;
    }>();
  if (!row) return null;
  const ownerOff =
    row.owner_server_id !== null &&
    (row.owner_hash === null || isRetired(row.owner_hash));
  return { credentialHash: row.credential_hash, ownerOff };
}

/** Every Mac on one Cloudroom account, oldest first. Remote hosts are not Macs you switch to. */
export async function accountServers(db: D1Database, userId: string): Promise<Server[]> {
  const { results } = await db
    .prepare("SELECT * FROM server WHERE user_id = ? AND owner_server_id IS NULL AND kind IS NULL ORDER BY created_at")
    .bind(userId)
    .all<ServerRow>();
  return results.map((row) => toServer(row)!);
}

/** Adds a remote host for this Mac. Refuses when this Mac's key was retired or it already has the most hosts allowed.
 *  Both checks live in the insert, so concurrent requests or a mid-flight password reset can't slip past. */
export async function createMachine(
  db: D1Database,
  owner: Server,
  name: string | null,
): Promise<
  | { kind: "ok"; id: string; handle: string; credential: string }
  | { kind: "retired" }
  | { kind: "limit" }
> {
  const id = crypto.randomUUID();
  const handle = randomString(HANDLE_ALPHABET, 10);
  const credential = randomToken();
  const created = await db
    .prepare(
      `INSERT INTO server (id, user_id, install_id, handle, credential_hash, name, owner_server_id, created_at) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${KEY_CURRENT} AND (SELECT COUNT(*) FROM server WHERE owner_server_id = ?) < ?`,
    )
    .bind(
      id,
      owner.userId,
      `machine:${id}`,
      handle,
      await sha256Hex(credential),
      name,
      owner.id,
      Date.now(),
      owner.id,
      owner.credentialHash,
      owner.id,
      MACHINES_PER_MAC,
    )
    .run();
  if (created.meta.changes === 1) return { kind: "ok", id, handle, credential };
  const current = await db
    .prepare("SELECT 1 FROM server WHERE id = ? AND credential_hash = ?")
    .bind(owner.id, owner.credentialHash)
    .first();
  return current === null ? { kind: "retired" } : { kind: "limit" };
}

/** Removes a remote host and everything signed in to its shares. Returns its handle, or null if it was not this Mac's. */
export async function deleteMachine(
  db: D1Database,
  ownerId: string,
  machineId: string,
): Promise<string | null> {
  const row = await db
    .prepare("DELETE FROM server WHERE id = ? AND owner_server_id = ? RETURNING handle, credential_hash")
    .bind(machineId, ownerId)
    .first<{ handle: string; credential_hash: string }>();
  if (!row) return null;
  drop(servers, row.handle);
  drop(credentials, row.credential_hash);
  return row.handle;
}

/** Which Mac a remote host belongs to, read fresh for each new connection. */
export async function machineOwner(db: D1Database, machineId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT owner_server_id FROM server WHERE id = ?")
    .bind(machineId)
    .first<{ owner_server_id: string | null }>();
  return row?.owner_server_id ?? null;
}

export async function setServerName(db: D1Database, serverId: string, name: string): Promise<void> {
  await db.prepare("UPDATE server SET name = ? WHERE id = ?").bind(name, serverId).run();
}

// A random hash nobody holds the key for: the server keeps its address and phones, but its old key stops working.
// `retired:` (#5633) says the connections that key opened are closed too; `retiring:` keeps them pending until closed.
const RETIRED = "retired:";
const RETIRING = "retiring:";
const RETIRED_HASH = `'${RETIRED}' || lower(hex(randomblob(32)))`;

/** Retires keys (sign-out, or the Mac signed in to another account), so they can't list or open the account's Macs.
 *  Defaults to `retiring:` so a failed close (password reset or register's second check) is still cleaned up on the next
 *  register; only `finishRetireMac` marks `retired:` once every connection has closed (#5633). */
async function retire(
  db: D1Database,
  where: string,
  values: string[],
  mark: typeof RETIRING | typeof RETIRED = RETIRING,
): Promise<string[]> {
  const { results } = await db
    .prepare(`UPDATE server SET credential_hash = '${mark}' || lower(hex(randomblob(32))) WHERE ${where} RETURNING handle`)
    .bind(...values)
    .all<{ handle: string }>();
  for (const row of results) drop(servers, row.handle);
  return results.map((row) => row.handle);
}

/** Whether a Mac's key is retired or still retiring (#5633). One retired before that shipped looks current. */
const isRetired = (hash: string) =>
  hash.startsWith(RETIRING) || hash.startsWith(RETIRED);

/**
 * Remote access off, sign-out, or another account (#5633), step 1: the Mac's key stops working at once. Its row stays
 * findable by the same key, so the app's retry after a failed close (`PhoneRelay.retirePending`) can still finish.
 */
export async function beginRetireMac(
  db: D1Database,
  credential: string,
): Promise<Server | null> {
  if (!credential) return null;
  const hash = await sha256Hex(credential);
  const row = await db
    .prepare(
      "UPDATE server SET credential_hash = ?1 WHERE credential_hash IN (?1, ?2) AND owner_server_id IS NULL AND kind IS NULL RETURNING *",
    )
    .bind(`${RETIRING}${hash}`, hash)
    .first<ServerRow>();
  if (row) drop(servers, row.handle);
  return toServer(row);
}

/** Step 2, once its connections are closed: the key retires for good. A Mac that registered again meanwhile keeps its new key. */
export async function finishRetireMac(
  db: D1Database,
  mac: Server,
): Promise<void> {
  await retire(
    db,
    "id = ? AND credential_hash = ?",
    [mac.id, mac.credentialHash],
    RETIRED,
  );
}

export async function retireKey(db: D1Database, credential: string): Promise<string[]> {
  return retire(db, "credential_hash = ?", [await sha256Hex(credential)]);
}

/** Retires every Mac key on the account (#1920). Each Mac registers again once its desktop app is signed in again.
 *  Mac-owned remote hosts keep theirs; password reset disconnects any BYO VPS separately via `/api/vps/revoke` (#4677). */
export function retireAccountMacs(db: D1Database, userId: string): Promise<string[]> {
  return retire(db, "user_id = ? AND owner_server_id IS NULL AND kind IS NULL", [userId]);
}

/** Retires an account's VPS relay credential before closing its tunnel (#2754).
 *  Returns each retired handle and hash so deletion after close only removes the retired row. */
export async function retireAccountVps(
  db: D1Database,
  userId: string,
): Promise<{ handle: string; credentialHash: string }[]> {
  const { results } = await db
    .prepare(`UPDATE server SET credential_hash = ${RETIRED_HASH} WHERE user_id = ? AND kind = 'vps' RETURNING handle, credential_hash`)
    .bind(userId)
    .all<{ handle: string; credential_hash: string }>();
  for (const row of results) drop(servers, row.handle);
  return results.map((row) => ({ handle: row.handle, credentialHash: row.credential_hash }));
}

/** Deletes VPS rows previously retired by `retireAccountVps`, matching handle and retired hash so a concurrent re-pair is untouched. */
export async function deleteRetiredVps(
  db: D1Database,
  userId: string,
  retired: { handle: string; credentialHash: string }[],
): Promise<void> {
  if (retired.length === 0) return;
  await db.batch(
    retired.map(({ handle, credentialHash }) =>
      db
        .prepare("DELETE FROM server WHERE user_id = ? AND kind = 'vps' AND handle = ? AND credential_hash = ?")
        .bind(userId, handle, credentialHash),
    ),
  );
  for (const { handle } of retired) drop(servers, handle);
}

/** Removes a server row matching `credential` (e.g. a VPS registration that raced with disconnect). */
export async function deleteServerByCredential(
  db: D1Database,
  credential: string,
): Promise<string | null> {
  const hash = await sha256Hex(credential);
  const row = await db
    .prepare("DELETE FROM server WHERE credential_hash = ? RETURNING handle")
    .bind(hash)
    .first<{ handle: string }>();
  if (!row) return null;
  drop(servers, row.handle);
  drop(credentials, hash);
  return row.handle;
}

/** Retires every server key on the account (Macs, remote hosts, and VPS) during account deletion. */
export async function retireAccountServers(db: D1Database, userId: string): Promise<string[]> {
  const { results: before } = await db
    .prepare("SELECT handle, credential_hash FROM server WHERE user_id = ?")
    .bind(userId)
    .all<{ handle: string; credential_hash: string }>();
  const handles = await retire(db, "user_id = ?", [userId]);
  for (const row of before) {
    drop(servers, row.handle);
    drop(credentials, row.credential_hash);
  }
  return handles;
}

/** Deletes every relay row for a deleted account (servers, remote hosts, VPS, sessions, and codes). Safe to repeat. */
export async function deleteAccountServers(db: D1Database, userId: string): Promise<void> {
  const { results } = await db
    .prepare("SELECT handle, credential_hash FROM server WHERE user_id = ?")
    .bind(userId)
    .all<{ handle: string; credential_hash: string }>();
  await db.batch([
    db.prepare("DELETE FROM code WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM session WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM server WHERE user_id = ? AND owner_server_id IS NOT NULL").bind(userId),
    db.prepare("DELETE FROM server WHERE user_id = ?").bind(userId),
  ]);
  for (const row of results) {
    drop(servers, row.handle);
    drop(credentials, row.credential_hash);
  }
}

/** Before a Mac registers (#5633): its install's rows on other accounts start retiring, unless their connections were
 *  closed already, and come back with its own row if that one's sign-out is unfinished. The caller closes their
 *  connections before the Mac gets a new key, then `finishRetireMac`. Until then each old key can still retry its own
 *  sign-out. */
export async function retireStaleMacs(
  db: D1Database,
  userId: string,
  installId: string,
): Promise<Server[]> {
  const [others, own] = await db.batch<ServerRow>([
    db
      .prepare(
        `UPDATE server SET credential_hash = CASE WHEN credential_hash LIKE '${RETIRING}%' THEN credential_hash ELSE '${RETIRING}' || credential_hash END
         WHERE install_id = ? AND user_id <> ? AND credential_hash NOT LIKE '${RETIRED}%' RETURNING *`,
      )
      .bind(installId, userId),
    db
      .prepare(
        `SELECT * FROM server WHERE user_id = ? AND install_id = ? AND credential_hash LIKE '${RETIRING}%'`,
      )
      .bind(userId, installId),
  ]);
  const rows = [...others!.results, ...own!.results];
  for (const row of rows) drop(servers, row.handle);
  return rows.map((row) => toServer(row)!);
}

/** Null when this install is new and the account already has `MACS_PER_ACCOUNT` Macs. A known install always registers.
 *  Call `retireStaleMacs` first. */
export async function registerServer(
  db: D1Database,
  userId: string,
  installId: string,
): Promise<{ handle: string; credential: string } | null> {
  const credential = randomToken();
  const credentialHash = await sha256Hex(credential);
  const existing = await db
    .prepare(
      "UPDATE server SET credential_hash = ? WHERE user_id = ? AND install_id = ? RETURNING handle",
    )
    .bind(credentialHash, userId, installId)
    .first<{ handle: string }>();
  if (existing) {
    drop(servers, existing.handle);
    return { handle: existing.handle, credential };
  }
  const handle = randomString(HANDLE_ALPHABET, 10);
  const created = await db
    .prepare(
      "INSERT INTO server (id, user_id, install_id, handle, credential_hash, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM server WHERE user_id = ? AND owner_server_id IS NULL AND kind IS NULL) < ?",
    )
    .bind(crypto.randomUUID(), userId, installId, handle, credentialHash, Date.now(), userId, MACS_PER_ACCOUNT)
    .run();
  return created.meta.changes === 1 ? { handle, credential } : null;
}

export const newHandle = () => randomString(HANDLE_ALPHABET, 10);

/**
 * What a phone session of an account with no Mac points at (phone roadmap, Phase 4): one row per account, made on its
 * first such sign-in. No credential reaches it and no tunnel connects, so it is always offline and the phone gets the
 * cloud copy. Mac lists skip it (`kind`), and a real Mac that comes online takes over the session, as a Mac switch does.
 */
export async function cloudServer(db: D1Database, userId: string): Promise<Server> {
  const installId = `cloud-${userId}`;
  await db
    .prepare("INSERT OR IGNORE INTO server (id, user_id, install_id, handle, credential_hash, kind, created_at) VALUES (?, ?, ?, ?, ?, 'cloud', ?)")
    .bind(crypto.randomUUID(), userId, installId, newHandle(), await sha256Hex(randomToken()), Date.now())
    .run();
  const row = await db.prepare("SELECT * FROM server WHERE user_id = ? AND install_id = ?").bind(userId, installId).first<ServerRow>();
  if (!row) throw new Error("cloud server row missing");
  return toServer(row)!;
}

/** Gives one of an account's VPSs its address (ADR 0319). Each VPS has its own row, keyed by its VPS token, so an
 *  account can connect several. Registering again replaces that VPS's old row, so the website's saved handle, which it
 *  got before this ran, is always the live one. A row from before several VPSs (keyed by the account) goes too: if it
 *  was another VPS's, that VPS registers again under its own key the next time it connects. */
export async function registerVps(db: D1Database, userId: string, token: string, handle: string, name: string | null): Promise<{ credential: string; replacedHandles: string[] }> {
  const installId = `vps:${await sha256Hex(token)}`;
  const credential = randomToken();
  const old = await db
    .prepare("DELETE FROM server WHERE user_id = ? AND kind = 'vps' AND install_id IN (?, ?) RETURNING handle")
    .bind(userId, installId, `vps-${userId}`)
    .all<{ handle: string }>();
  for (const row of old.results) drop(servers, row.handle);
  await db
    .prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, name, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, 'vps', ?)")
    .bind(crypto.randomUUID(), userId, installId, handle, await sha256Hex(credential), name, Date.now())
    .run();
  return { credential, replacedHandles: old.results.map((row) => row.handle) };
}

export async function markServerSeen(
  db: D1Database,
  serverId: string,
): Promise<void> {
  const now = Date.now();
  const previous = seenWrites.get(serverId);
  if (previous !== undefined && now - previous < SEEN_WRITE_INTERVAL_MS) return;
  seenWrites.set(serverId, now);
  await db
    .prepare("UPDATE server SET last_seen_at = ? WHERE id = ?")
    .bind(now, serverId)
    .run();
}

/** In an insert by a Mac: only while the key it asked with is still current. A key retired while its request waited
 *  (password reset, #1920) makes nothing. Binds the Mac's ID and key hash. */
const KEY_CURRENT = "EXISTS (SELECT 1 FROM server WHERE id = ? AND credential_hash = ?)";

/** What a readable link opens now. Null for a name nobody has, or whose port shows another app. */
export async function shareByName(db: D1Database, name: string, fresh = false): Promise<NamedShare | null> {
  const share = await cached(
    shareNames,
    name,
    SERVER_CACHE_MS,
    async () => {
      const row = await db
        .prepare(
          "SELECT server.*, share_name.port AS share_port FROM share_name JOIN server ON server.id = share_name.server_id WHERE share_name.name = ? AND share_name.port IS NOT NULL AND server.kind IS NULL",
        )
        .bind(name)
        .first<ServerRow & { share_port: string }>();
      return row ? { server: toServer(row)!, port: row.share_port } : null;
    },
    fresh,
  );
  // A free name can be taken at any moment, so a miss is never kept.
  if (share === null) shareNames.delete(name);
  return share;
}

/** Points the first of `names` that is free, or this host's already, at its port. Null when others have them all. The
 *  port's last name stops opening it, since another app runs there now. */
export async function claimShareName(
  db: D1Database,
  mac: Server,
  host: Server,
  port: string,
  names: string[],
): Promise<string | null> {
  const claimed = "EXISTS (SELECT 1 FROM share_name WHERE name = ? AND server_id = ? AND port = ?)";
  for (const name of names) {
    const mine = [name, host.id, port];
    const [taken, parked] = await db.batch<{ name: string }>([
      db
        .prepare(
          `INSERT INTO share_name (name, server_id, port, created_at) SELECT ?, ?, ?, ? WHERE ${KEY_CURRENT}
           ON CONFLICT (name) DO UPDATE SET port = excluded.port WHERE share_name.server_id = excluded.server_id`,
        )
        .bind(...mine, Date.now(), mac.id, mac.credentialHash),
      db
        .prepare(`UPDATE share_name SET port = NULL WHERE server_id = ? AND port = ? AND name <> ? AND ${claimed} RETURNING name`)
        .bind(host.id, port, name, ...mine),
      db
        .prepare(
          `DELETE FROM share_name WHERE name IN (SELECT name FROM share_name WHERE server_id = ? AND name <> ? ORDER BY port IS NULL, created_at DESC LIMIT -1 OFFSET ?) AND ${claimed}`,
        )
        .bind(host.id, name, NAMES_PER_SERVER - 1, ...mine),
    ]);
    if (taken!.meta.changes !== 1) continue;
    for (const changed of [name, ...parked!.results.map((row) => row.name)]) drop(shareNames, changed);
    return name;
  }
  return null;
}

export async function createShareCode(
  db: D1Database,
  hostId: string,
  port: string,
  userId: string,
  sessionToken: string,
): Promise<string | null> {
  const now = Date.now();
  const code = randomString(CODE_ALPHABET, 8);
  const codeHash = await sha256Hex(code);
  const [, created] = await db.batch([
    db.prepare("DELETE FROM code WHERE expires_at < ?").bind(now),
    db
      .prepare(
        "INSERT INTO code (code_hash, server_id, target, expires_at, user_id, parent_session_id) SELECT ?, ?, ?, ?, ?, COALESCE(id, substr(token_hash, 1, 16)) FROM session WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?",
      )
      .bind(codeHash, hostId, port, now + SHARE_CODE_TTL_MS, userId, await sha256Hex(sessionToken), now),
    keepNewest(db, "shareCodes", userId, codeHash),
  ]);
  return created?.meta.changes === 1 ? code : null;
}

/**
 * A one-time code for the native app (phone roadmap Phase 5), made after the relay checked the website login. It is
 * stored under the SHA-256 of the code and the app's PKCE challenge, so only the app holding the verifier can spend it.
 */
export async function createAppCode(db: D1Database, mac: Server, userId: string, challenge: string): Promise<string> {
  const now = Date.now();
  const code = randomToken();
  const codeHash = await sha256Hex(`${code}:${challenge}`);
  await db.batch([
    db.prepare("DELETE FROM code WHERE expires_at < ?").bind(now),
    db
      .prepare("INSERT INTO code (code_hash, server_id, target, expires_at, user_id) VALUES (?, ?, ?, ?, ?)")
      .bind(codeHash, mac.id, APP_TARGET, now + APP_CODE_TTL_MS, userId),
    keepNewest(db, "appCodes", userId, codeHash),
  ]);
  return code;
}

/**
 * Spends an app code once and starts the phone's account session in the same batch, so Sign out all phones can't fall
 * between the two and miss it. Null for a wrong, used or expired code or verifier, or a Mac no longer on the account.
 */
export async function redeemAppCode(
  db: D1Database,
  code: string,
  verifier: string,
  label: string | null,
): Promise<{ token: string; serverId: string; userId: string } | null> {
  const now = Date.now();
  const codeHash = await sha256Hex(`${code}:${await sha256Hex(verifier)}`);
  const row = await db
    .prepare("SELECT code.server_id, code.user_id FROM code JOIN server ON server.id = code.server_id AND server.user_id = code.user_id WHERE code.code_hash = ? AND code.target = ? AND code.expires_at > ?")
    .bind(codeHash, APP_TARGET, now)
    .first<{ server_id: string; user_id: string }>();
  if (!row) return null;
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const [, created] = await db.batch([
    db.prepare("DELETE FROM session WHERE expires_at < ?").bind(now),
    db
      .prepare(
        "INSERT INTO session (token_hash, server_id, target, expires_at, created_at, user_id, id, label, last_seen_at) SELECT ?, server_id, NULL, ?, ?, user_id, ?, ?, ? FROM code WHERE code_hash = ? AND target = ? AND expires_at > ?",
      )
      .bind(tokenHash, now + SESSION_TTL_MS, now, crypto.randomUUID(), label, now, codeHash, APP_TARGET, now),
    db.prepare("DELETE FROM code WHERE code_hash = ? AND target = ?").bind(codeHash, APP_TARGET),
    keepNewest(db, "phones", row.user_id, tokenHash),
  ]);
  return created?.meta.changes === 1 ? { token, serverId: row.server_id, userId: row.user_id } : null;
}

/** Ends an app code that was issued for a login the website no longer accepts. */
export async function dropAppCode(db: D1Database, code: string, challenge: string): Promise<void> {
  await db.prepare("DELETE FROM code WHERE code_hash = ? AND target = ?").bind(await sha256Hex(`${code}:${challenge}`), APP_TARGET).run();
}

/** Short, human-readable device label from User-Agent (never raw UA strings), max 64 chars. */
export function deviceLabelFromUserAgent(userAgent: string | null, fallback = "Phone"): string {
  const ua = userAgent ?? "";
  if (!ua) return fallback;
  const device =
    /\biPhone\b/i.test(ua) ? "iPhone"
    : /\biPad\b/i.test(ua) ? "iPad"
    : /\bAndroid\b/i.test(ua) ? "Android"
    : /\bMacintosh|Mac OS X\b/i.test(ua) ? "Mac"
    : /\bWindows\b/i.test(ua) ? "Windows"
    : /\bLinux\b/i.test(ua) ? "Linux"
    : null;
  const browser =
    /\bEdg(?:A|iOS)?\//i.test(ua) ? "Edge"
    : /\b(?:Firefox|FxiOS)\//i.test(ua) ? "Firefox"
    : /\b(?:Chrome|CriOS)\//i.test(ua) ? "Chrome"
    : /\bSafari\//i.test(ua) ? "Safari"
    : null;
  if (device && browser) return `${device} · ${browser}`;
  return device ?? browser ?? fallback;
}

/** A share ticket can only create a session for its specific port. A share made from a desktop's 30-day sign-in ends
 *  with it (#5633), so ending that sign-in can always find it; one made from a phone lasts a year. */
export async function redeemShareCode(
  db: D1Database,
  code: string,
  server: Server,
  port: string,
): Promise<string | null> {
  if (code.length !== 8 || ![...code].every((c) => CODE_ALPHABET.includes(c))) return null;
  const now = Date.now();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const codeHash = await sha256Hex(code);
  const [created] = await db.batch([
    db
      .prepare(
        `INSERT INTO session (token_hash, server_id, target, expires_at, created_at, user_id, id, last_seen_at, parent_session_id)
         SELECT ?, server_id, target, COALESCE((SELECT parent.expires_at FROM session AS parent WHERE parent.id = code.parent_session_id AND parent.target IS NULL AND parent.expires_at - parent.created_at <= ${DESKTOP_SESSION_TTL_MS}), ?), ?, user_id, ?, ?, parent_session_id
         FROM code WHERE code_hash = ? AND server_id = ? AND target = ? AND expires_at > ?`,
      )
      .bind(tokenHash, now + SESSION_TTL_MS, now, crypto.randomUUID(), now, codeHash, server.id, port, now),
    db.prepare("DELETE FROM code WHERE code_hash = ? AND server_id = ? AND target = ?").bind(codeHash, server.id, port),
    keepNewest(db, "shares", server.userId, tokenHash),
  ]);
  return created?.meta.changes === 1 ? token : null;
}

/** A phone signed in with the account (ADR 0268), starting on `serverId`. It can switch to the account's other Macs. */
export async function createPhoneSession(
  db: D1Database,
  serverId: string,
  userId: string,
  label: string | null = null,
): Promise<string | null> {
  const now = Date.now();
  const id = crypto.randomUUID();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const [, created] = await db.batch([
    db.prepare("DELETE FROM session WHERE expires_at < ?").bind(now),
    db
      .prepare(
        "INSERT INTO session (token_hash, server_id, target, expires_at, created_at, user_id, id, label, last_seen_at) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)",
      )
      .bind(tokenHash, serverId, now + SESSION_TTL_MS, now, userId, id, label, now),
    keepNewest(db, "phones", userId, tokenHash),
  ]);
  return created?.meta.changes === 1 ? token : null;
}

/** The desktop app's sign-in from `issuer` to another Mac on its account. Replaces any active session from the same
 *  issuer so reconnects don't pile up or re-alert, while preserving its session id for revocation and port shares.
 *  Null if the issuer's key was retired, "off" if the target's was (#5633): checked in the insert, so a sign-in can't
 *  slip in after the target's sign-out revoked the others. */
export async function createMacSession(
  db: D1Database,
  serverId: string,
  issuer: Server,
  label: string | null = null,
): Promise<{ token: string; replaced: boolean } | "off" | null> {
  const now = Date.now();
  const id = crypto.randomUUID();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const [, created, removed] = await db.batch([
    db.prepare("DELETE FROM session WHERE expires_at < ?").bind(now),
    db
      .prepare(
        `INSERT INTO session (token_hash, server_id, target, expires_at, created_at, user_id, id, label, last_seen_at, issuer_server_id)
         SELECT ?, ?, NULL, ?, ?, NULL,
           COALESCE(
             (SELECT id FROM session WHERE server_id = ? AND issuer_server_id = ? AND target IS NULL AND user_id IS NULL AND revoked_at IS NULL AND expires_at > ? AND id IS NOT NULL ORDER BY created_at DESC LIMIT 1),
             ?
           ),
           ?, ?, ?
         WHERE ${KEY_CURRENT} AND EXISTS (SELECT 1 FROM server WHERE id = ? AND credential_hash NOT LIKE '${RETIRING}%' AND credential_hash NOT LIKE '${RETIRED}%')`,
      )
      .bind(
        tokenHash,
        serverId,
        now + DESKTOP_SESSION_TTL_MS,
        now,
        serverId,
        issuer.id,
        now,
        id,
        label,
        now,
        issuer.id,
        issuer.id,
        issuer.credentialHash,
        serverId,
      ),
    db
      .prepare(
        "DELETE FROM session WHERE server_id = ? AND issuer_server_id = ? AND target IS NULL AND user_id IS NULL AND revoked_at IS NULL AND expires_at > ? AND token_hash <> ? AND EXISTS (SELECT 1 FROM session WHERE token_hash = ?)",
      )
      .bind(serverId, issuer.id, now, tokenHash, tokenHash),
    keepNewest(db, "macToMac", serverId, tokenHash),
  ]);
  if (created?.meta.changes === 1)
    return { token, replaced: (removed?.meta.changes ?? 0) > 0 };
  const current = await db
    .prepare("SELECT 1 FROM server WHERE id = ? AND credential_hash = ?")
    .bind(issuer.id, issuer.credentialHash)
    .first();
  return current === null ? null : "off";
}

export async function endSession(db: D1Database, token: string): Promise<void> {
  await db.prepare("DELETE FROM session WHERE token_hash = ?").bind(await sha256Hex(token)).run();
}

function toSession(
  tokenHash: string,
  row: { id: string | null; server_id: string; target: string | null; user_id: string | null; created_at: number; expires_at: number },
): Session {
  return {
    id: row.id ?? tokenHash.slice(0, 16),
    tokenHash,
    serverId: row.server_id,
    target: row.target,
    userId: row.user_id,
    isPhone: row.target === null && (row.user_id !== null || row.expires_at - row.created_at > DESKTOP_SESSION_TTL_MS),
  };
}

export async function sessionLookup(
  db: D1Database,
  token: string,
): Promise<SessionLookup> {
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      "SELECT id, server_id, target, user_id, created_at, expires_at, revoked_at FROM session WHERE token_hash = ? AND expires_at > ?",
    )
    .bind(tokenHash, Date.now())
    .first<{ id: string | null; server_id: string; target: string | null; user_id: string | null; created_at: number; expires_at: number; revoked_at: number | null }>();
  if (!row) return { status: "missing" };
  if (row.revoked_at !== null) return { status: "revoked" };
  return { status: "active", session: toSession(tokenHash, row) };
}

/** Single-query auth + picked server lookup for app.cloudroom.run (replaces sequential sessionLookup + serverById). */
export async function sessionWithServerLookup(
  db: D1Database,
  token: string,
): Promise<SessionWithServerLookup> {
  const tokenHash = await sha256Hex(token);
  const row = await db
    .prepare(
      `SELECT
         session.id, session.server_id, session.target, session.user_id, session.created_at, session.expires_at, session.revoked_at,
         server.id AS srv_id, server.user_id AS srv_user_id, server.handle AS srv_handle,
         server.credential_hash AS srv_credential_hash, server.last_seen_at AS srv_last_seen_at,
         server.name AS srv_name, server.owner_server_id AS srv_owner_server_id, server.kind AS srv_kind
       FROM session
       LEFT JOIN server ON server.id = session.server_id
       WHERE session.token_hash = ? AND session.expires_at > ?`,
    )
    .bind(tokenHash, Date.now())
    .first<{
      id: string | null;
      server_id: string;
      target: string | null;
      user_id: string | null;
      created_at: number;
      expires_at: number;
      revoked_at: number | null;
      srv_id: string | null;
      srv_user_id: string | null;
      srv_handle: string | null;
      srv_credential_hash: string | null;
      srv_last_seen_at: number | null;
      srv_name: string | null;
      srv_owner_server_id: string | null;
      srv_kind: string | null;
    }>();
  if (!row) return { status: "missing" };
  if (row.revoked_at !== null) return { status: "revoked" };
  const server =
    row.srv_id !== null && row.srv_user_id !== null && row.srv_handle !== null && row.srv_credential_hash !== null
      ? toServer({
          id: row.srv_id,
          user_id: row.srv_user_id,
          handle: row.srv_handle,
          credential_hash: row.srv_credential_hash,
          last_seen_at: row.srv_last_seen_at,
          name: row.srv_name,
          owner_server_id: row.srv_owner_server_id,
          kind: row.srv_kind,
        })
      : null;
  return { status: "active", session: toSession(tokenHash, row), server };
}

export async function sessionByToken(
  db: D1Database,
  token: string,
): Promise<Session | null> {
  const lookup = await sessionLookup(db, token);
  return lookup.status === "active" ? lookup.session : null;
}

export async function markSessionSeenByHash(db: D1Database, tokenHash: string): Promise<void> {
  const now = Date.now();
  const previous = sessionSeenWrites.get(tokenHash);
  if (previous !== undefined && now - previous < SESSION_SEEN_WRITE_INTERVAL_MS) return;
  if (sessionSeenWrites.size >= 4096) sessionSeenWrites.clear();
  sessionSeenWrites.set(tokenHash, now);
  await db
    .prepare("UPDATE session SET last_seen_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(now, tokenHash)
    .run();
}

export async function markSessionSeen(db: D1Database, token: string): Promise<void> {
  await markSessionSeenByHash(db, await sha256Hex(token));
}

/** Active remote device sessions (phones and Mac-to-Mac) for one account, newest activity first. Never returns tokens. */
export async function listSessions(db: D1Database, userId: string): Promise<ActiveSession[]> {
  const now = Date.now();
  const { results } = await db
    .prepare(
      `SELECT id, fallback_id, label, created_at, expires_at, last_seen_at, mac_handle, mac_name
       FROM (
         SELECT session.id, substr(session.token_hash, 1, 16) AS fallback_id, session.label, session.created_at, session.expires_at, session.last_seen_at, server.handle AS mac_handle, server.name AS mac_name
         FROM session JOIN server ON server.id = session.server_id
         WHERE session.user_id = ? AND session.target IS NULL AND session.revoked_at IS NULL AND session.expires_at > ?
         UNION ALL
         SELECT session.id, substr(session.token_hash, 1, 16) AS fallback_id, session.label, session.created_at, session.expires_at, session.last_seen_at, server.handle AS mac_handle, server.name AS mac_name
         FROM server CROSS JOIN session ON session.server_id = server.id
         WHERE server.user_id = ? AND session.user_id IS NULL AND session.target IS NULL AND session.revoked_at IS NULL AND session.expires_at > ?
       )
       ORDER BY COALESCE(last_seen_at, created_at) DESC`,
    )
    .bind(userId, now, userId, now)
    .all<{
      id: string | null;
      fallback_id: string;
      label: string | null;
      created_at: number;
      expires_at: number;
      last_seen_at: number | null;
      mac_handle: string;
      mac_name: string | null;
    }>();
  return results.map((row) => {
    const kind: "phone" | "mac" = row.expires_at - row.created_at > DESKTOP_SESSION_TTL_MS ? "phone" : "mac";
    return {
      id: row.id ?? row.fallback_id,
      kind,
      label: row.label ?? (kind === "phone" ? "Phone" : "Mac"),
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at ?? row.created_at,
      macHandle: row.mac_handle,
      macName: row.mac_name,
    };
  });
}

/**
 * Phase 1 of per-device sign-out: marks the target session and its port-share children revoked (and removes
 * unused share codes) while keeping `closed_at` NULL until every Durable Object closes their sockets.
 * Retrying after a 503 still finds the same unclosed rows.
 */
export async function beginRevokeSession(
  db: D1Database,
  userId: string,
  sessionId: string,
): Promise<{ sessionIds: string[]; tokenHashes: string[] }> {
  const now = Date.now();
  const cap = now + DESKTOP_SESSION_TTL_MS;
  type Row = { token_hash: string; id: string | null; user_id: string | null; server_user_id: string };
  let target = await db
    .prepare(
      `SELECT session.token_hash, session.id, session.user_id, server.user_id AS server_user_id
       FROM session JOIN server ON server.id = session.server_id
       WHERE session.id = ? AND session.target IS NULL AND session.closed_at IS NULL AND session.expires_at > ?`,
    )
    .bind(sessionId, now)
    .first<Row>();
  if (!target && /^[a-f0-9]{16}$/.test(sessionId)) {
    target = await db
      .prepare(
        `SELECT session.token_hash, session.id, session.user_id, server.user_id AS server_user_id
         FROM session JOIN server ON server.id = session.server_id
         WHERE session.token_hash >= ? AND session.token_hash < ? AND session.id IS NULL AND session.target IS NULL AND session.closed_at IS NULL AND session.expires_at > ?`,
      )
      .bind(sessionId, `${sessionId}g`, now)
      .first<Row>();
  }
  if (!target || (target.user_id !== userId && target.server_user_id !== userId)) {
    return { sessionIds: [], tokenHashes: [] };
  }
  const parentId = target.id ?? target.token_hash.slice(0, 16);
  const { results: children } = await db
    .prepare(
      `SELECT token_hash, COALESCE(id, substr(token_hash, 1, 16)) AS sid
       FROM session
       WHERE parent_session_id = ? AND closed_at IS NULL AND expires_at > ?`,
    )
    .bind(parentId, now)
    .all<{ token_hash: string; sid: string }>();
  await db.batch([
    db.prepare("DELETE FROM code WHERE parent_session_id = ?").bind(parentId),
    db
      .prepare("UPDATE session SET revoked_at = COALESCE(revoked_at, ?), expires_at = MIN(expires_at, ?) WHERE token_hash = ?")
      .bind(now, cap, target.token_hash),
    db
      .prepare("UPDATE session SET revoked_at = COALESCE(revoked_at, ?), expires_at = MIN(expires_at, ?) WHERE parent_session_id = ? AND closed_at IS NULL")
      .bind(now, cap, parentId),
  ]);
  return {
    sessionIds: [parentId, ...children.map((child) => child.sid)],
    tokenHashes: [target.token_hash, ...children.map((child) => child.token_hash)],
  };
}

/**
 * Phase 1 of ending a Mac's relay access (#5633), like `beginRevokeSession`: the Mac-to-Mac sign-ins it made to the
 * account's other Macs, the ones they made to it, and their port shares are revoked, and their unused share codes go.
 * Phones and their shares stay. Also returns the Mac's remote hosts, whose tunnels close too. One batch.
 */
export async function beginRevokeMacSessions(
  db: D1Database,
  mac: Server,
): Promise<{ sessionIds: string[]; tokenHashes: string[]; hosts: string[] }> {
  const now = Date.now();
  // Only `createMacSession` sets `issuer_server_id`; older incoming ones are told from phones by their 30-day life. Both
  // halves read the (server_id, issuer_server_id) index: the account's Macs bound `server_id` in the first. A top-level
  // `user_id IS NULL` filter would pick its index instead, which holds every Mac-to-Mac sign-in on the relay.
  const made = `WITH made AS (
    SELECT token_hash, COALESCE(id, substr(token_hash, 1, 16)) AS sid FROM session
    WHERE issuer_server_id = ?1 AND server_id IN (SELECT id FROM server WHERE user_id = ?2) AND closed_at IS NULL AND expires_at > ?3
    UNION
    SELECT token_hash, COALESCE(id, substr(token_hash, 1, 16)) FROM session
    WHERE server_id = ?1 AND closed_at IS NULL AND expires_at > ?3
    AND (issuer_server_id IS NOT NULL OR (user_id IS NULL AND target IS NULL AND expires_at - created_at <= ${DESKTOP_SESSION_TTL_MS})))`;
  const [, revoked, hosts] = await db.batch([
    db
      .prepare(
        `${made} DELETE FROM code WHERE parent_session_id IN (SELECT sid FROM made)`,
      )
      .bind(mac.id, mac.userId, now),
    db
      .prepare(
        `${made} UPDATE session SET revoked_at = COALESCE(revoked_at, ?3), expires_at = MIN(expires_at, ?4)
         WHERE token_hash IN (SELECT token_hash FROM made) OR (parent_session_id IN (SELECT sid FROM made) AND closed_at IS NULL)
         RETURNING token_hash, COALESCE(id, substr(token_hash, 1, 16)) AS sid`,
      )
      .bind(mac.id, mac.userId, now, now + DESKTOP_SESSION_TTL_MS),
    db
      .prepare("SELECT handle FROM server WHERE owner_server_id = ?")
      .bind(mac.id),
  ]);
  const rows = revoked!.results as { token_hash: string; sid: string }[];
  return {
    sessionIds: rows.map((row) => row.sid),
    tokenHashes: rows.map((row) => row.token_hash),
    hosts: (hosts!.results as { handle: string }[]).map((row) => row.handle),
  };
}

/** Phase 2 of revocation: marks sockets closed after every Durable Object succeeded. Keeps tombstones until expiry. */
export async function completeRevokeSessions(db: D1Database, tokenHashes: string[]): Promise<void> {
  if (tokenHashes.length === 0) return;
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < tokenHashes.length; i += 50) {
    const chunk = tokenHashes.slice(i, i + 50);
    const placeholders = chunk.map(() => "?").join(", ");
    statements.push(
      db
        .prepare(`UPDATE session SET closed_at = ? WHERE closed_at IS NULL AND token_hash IN (${placeholders})`)
        .bind(now, ...chunk),
    );
  }
  await db.batch(statements);
}

export async function pickServer(db: D1Database, token: string, server: Server): Promise<boolean> {
  const result = await db
    .prepare("UPDATE session SET server_id = ? WHERE token_hash = ? AND user_id = ? AND target IS NULL AND revoked_at IS NULL")
    .bind(server.id, await sha256Hex(token), server.userId)
    .run();
  return result.meta.changes === 1;
}

export async function phoneUser(db: D1Database, token: string): Promise<string | null> {
  const row = await db
    .prepare(
      "SELECT server.user_id FROM session JOIN server ON server.id = session.server_id WHERE session.token_hash = ? AND session.target IS NULL AND session.revoked_at IS NULL AND session.expires_at > ?",
    )
    .bind(await sha256Hex(token), Date.now())
    .first<{ user_id: string }>();
  return row?.user_id ?? null;
}

/** Which of these phone sessions (by token hash) are still signed in to the account: the website asks before it
 *  pushes, so a phone signed out by any path (one phone, all phones, expiry) gets no more thread text. One read. */
export async function liveSessions(db: D1Database, userId: string, hashes: string[]): Promise<string[]> {
  if (!hashes.length) return [];
  const { results } = await db
    .prepare(
      `SELECT session.token_hash FROM session JOIN server ON server.id = session.server_id WHERE server.user_id = ? AND session.target IS NULL AND session.revoked_at IS NULL AND session.expires_at > ? AND session.token_hash IN (${hashes.map(() => "?").join(",")})`,
    )
    .bind(userId, Date.now(), ...hashes)
    .all<{ token_hash: string }>();
  return results.map((row) => row.token_hash);
}

/** Whether a phone is signed in to the account, on any of its Macs. Phone sessions last a year, Mac-to-Mac ones 30 days. */
export async function hasPhone(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 FROM session JOIN server ON server.id = session.server_id WHERE server.user_id = ? AND session.target IS NULL AND session.revoked_at IS NULL AND session.expires_at > ? AND session.expires_at - session.created_at > ? LIMIT 1",
    )
    .bind(userId, Date.now(), DESKTOP_SESSION_TTL_MS)
    .first();
  return row !== null;
}

export async function accountHandles(db: D1Database, userId: string): Promise<string[]> {
  const { results } = await db
    .prepare("SELECT handle FROM server WHERE user_id = ?")
    .bind(userId)
    .all<{ handle: string }>();
  return results.map((row) => row.handle);
}

export async function beginRevokeAllSessions(db: D1Database, userId: string): Promise<{ revoked: number; tokenHashes: string[] }> {
  const now = Date.now();
  const cap = now + DESKTOP_SESSION_TTL_MS;
  const { results } = await db
    .prepare(
      `SELECT token_hash FROM session WHERE user_id = ? AND closed_at IS NULL AND expires_at > ?
       UNION
       SELECT session.token_hash FROM server CROSS JOIN session ON session.server_id = server.id
       WHERE server.user_id = ? AND session.closed_at IS NULL AND session.expires_at > ?`,
    )
    .bind(userId, now, userId, now)
    .all<{ token_hash: string }>();
  const tokenHashes = results.map((row) => row.token_hash);
  await db.batch([
    db
      .prepare("DELETE FROM code WHERE user_id = ? OR server_id IN (SELECT id FROM server WHERE user_id = ?)")
      .bind(userId, userId),
    db
      .prepare("UPDATE session SET revoked_at = COALESCE(revoked_at, ?), expires_at = MIN(expires_at, ?) WHERE user_id = ? AND closed_at IS NULL")
      .bind(now, cap, userId),
    db
      .prepare("UPDATE session SET revoked_at = COALESCE(revoked_at, ?), expires_at = MIN(expires_at, ?) WHERE server_id IN (SELECT id FROM server WHERE user_id = ?) AND closed_at IS NULL")
      .bind(now, cap, userId),
  ]);
  return { revoked: tokenHashes.length, tokenHashes };
}
