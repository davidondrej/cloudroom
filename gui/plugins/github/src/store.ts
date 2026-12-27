import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import type { CachedItem, ThreadLink } from "./contract.js";
import type { RepoItem } from "./gh.js";

type PluginDb = ReturnType<RoomPluginApi["storage"]["database"]>;

// Preserves the exact byte-for-byte migration SQL hashed by host-policy.ts on existing user installs.
export const GITHUB_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS items (
       repo TEXT NOT NULL,
       number INTEGER NOT NULL,
       kind TEXT NOT NULL,
       title TEXT NOT NULL,
       state TEXT NOT NULL,
       author TEXT NOT NULL,
       labels TEXT NOT NULL,
       url TEXT NOT NULL,
       body TEXT NOT NULL,
       updated_at TEXT NOT NULL,
       PRIMARY KEY (repo, kind, number)
     )`,
  `ALTER TABLE items ADD COLUMN assignees TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE items ADD COLUMN author_association TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE items ADD COLUMN head_ref_name TEXT`,
  `ALTER TABLE items ADD COLUMN created_at TEXT`,
];

interface RawRow {
  repo: string;
  number: number;
  kind: "issue" | "pr";
  title: string;
  state: string;
  author: string;
  author_association: string;
  labels: string;
  assignees: string;
  url: string;
  body: string;
  updated_at: string;
}

const parseJsonList = (raw: string): string[] => {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

const toItem = (r: RawRow): CachedItem => ({
  repo: r.repo,
  number: r.number,
  kind: r.kind,
  title: r.title,
  state: r.state,
  author: r.author,
  authorAssociation: r.author_association,
  labels: parseJsonList(r.labels),
  assignees: parseJsonList(r.assignees),
  url: r.url,
  body: r.body,
  updatedAt: r.updated_at,
});

export class GithubStore {
  #db: PluginDb;
  #kv: RoomPluginApi["storage"]["kv"];

  constructor(api: RoomPluginApi) {
    this.#db = api.storage.database();
    api.storage.migrate(this.#db, [...GITHUB_MIGRATIONS]);
    this.#kv = api.storage.kv;
  }

  replaceRepoItems(repo: string, items: readonly RepoItem[]): void {
    const remove = this.#db.prepare("DELETE FROM items WHERE repo = ?");
    const upsert = this.#db.prepare(
      `INSERT OR REPLACE INTO items
        (repo, number, kind, title, state, author, author_association, labels, assignees, url, body, updated_at, head_ref_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const tx = this.#db.transaction(() => {
      remove.run(repo);
      for (const it of items) {
        upsert.run(
          it.repo,
          it.number,
          it.kind,
          it.title,
          it.state,
          it.author,
          it.authorAssociation,
          JSON.stringify(it.labels),
          JSON.stringify(it.assignees),
          it.url,
          it.body,
          it.updatedAt,
          it.headRefName ?? null,
          it.createdAt ?? null,
        );
      }
    });
    tx();
  }

  pruneExcept(repos: readonly string[]): void {
    if (repos.length === 0) {
      this.#db.prepare("DELETE FROM items").run();
      return;
    }
    const placeholders = repos.map(() => "?").join(", ");
    this.#db.prepare(`DELETE FROM items WHERE repo NOT IN (${placeholders})`).run(...repos);
  }

  pullBranches(repo: string) {
    return this.#db.prepare(
      `SELECT number, head_ref_name AS branch, created_at AS createdAt FROM items
       WHERE repo = ? COLLATE NOCASE AND kind = 'pr' AND head_ref_name IS NOT NULL AND created_at IS NOT NULL`,
    ).all(repo) as { number: number; branch: string; createdAt: string }[];
  }

  updateField(repo: string, kind: "issue" | "pr", num: number, patch: { state?: string; labels?: string[]; assignees?: string[] }): void {
    if (patch.state !== undefined) {
      this.#db.prepare("UPDATE items SET state = ? WHERE repo = ? AND kind = ? AND number = ?").run(patch.state, repo, kind, num);
    }
    if (patch.labels !== undefined) {
      this.#db.prepare("UPDATE items SET labels = ? WHERE repo = ? AND kind = ? AND number = ?").run(JSON.stringify(patch.labels), repo, kind, num);
    }
    if (patch.assignees !== undefined) {
      this.#db.prepare("UPDATE items SET assignees = ? WHERE repo = ? AND kind = ? AND number = ?").run(JSON.stringify(patch.assignees), repo, kind, num);
    }
  }

  findItem(repo: string, kind: "issue" | "pr", num: number): CachedItem | null {
    const row = this.#db
      .prepare("SELECT * FROM items WHERE repo = ? AND kind = ? AND number = ?")
      .get(repo, kind, num) as RawRow | undefined;
    return row ? toItem(row) : null;
  }

  listItems(opts: { kind?: "issue" | "pr"; repo?: string; state?: "open" | "closed"; query?: string; viewerLogin?: string }): CachedItem[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (opts.kind) {
      clauses.push("kind = ?");
      params.push(opts.kind);
    }
    if (opts.repo) {
      clauses.push("LOWER(repo) = LOWER(?)");
      params.push(opts.repo);
    }
    if (opts.state === "open") {
      clauses.push("UPPER(state) = 'OPEN'");
    } else if (opts.state === "closed") {
      clauses.push("UPPER(state) != 'OPEN'");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#db
      .prepare(`SELECT * FROM items ${where} ORDER BY updated_at DESC, number DESC LIMIT 500`)
      .all(...params) as RawRow[];

    let items = rows.map(toItem);
    if (opts.viewerLogin) {
      const me = opts.viewerLogin.toLowerCase();
      items = items.filter((i) => i.author.toLowerCase() === me || i.assignees.some((a) => a.toLowerCase() === me));
    }
    if (opts.query?.trim()) {
      const needle = opts.query.trim().toLowerCase();
      items = items.filter((i) => `${i.title} #${i.number} ${i.repo}`.toLowerCase().includes(needle));
    }
    return items;
  }

  async lastSyncedAt(): Promise<string | null> {
    const cursor = await this.#kv.get<{ lastSyncedAt?: string; at?: string }>("sync-cursor");
    const ts = cursor?.lastSyncedAt ?? cursor?.at;
    return typeof ts === "string" ? ts : null;
  }

  async markSynced(at = new Date().toISOString()): Promise<void> {
    await this.#kv.set("sync-cursor", { lastSyncedAt: at });
  }

  linkKey(kind: "issue" | "pr", repo: string, num: number): string {
    return `link:${kind}:${repo}#${num}`;
  }

  async addLink(link: ThreadLink): Promise<string> {
    const key = this.linkKey(link.kind, link.repo, link.number);
    const cur = (await this.#kv.get<ThreadLink[]>(key)) ?? [];
    if (!cur.some((l) => l.threadId === link.threadId)) {
      await this.#kv.set(key, [...cur, link]);
    }
    return key;
  }

  async listLinks(): Promise<Record<string, ThreadLink[]>> {
    const keys = await this.#kv.list("link:");
    const out: Record<string, ThreadLink[]> = {};
    for (const k of keys) {
      const list = await this.#kv.get<ThreadLink[]>(k);
      if (Array.isArray(list) && list.length > 0) out[k.slice("link:".length)] = list;
    }
    return out;
  }
}
