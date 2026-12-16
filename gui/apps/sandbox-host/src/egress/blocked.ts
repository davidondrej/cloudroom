// What the egress proxy refused, newest last, so the admin page can offer to allow it.
export type Blocked = {
  at: number;
  host: string;
  port: number;
  reason: "not-listed" | "private" | "port" | "invalid";
};

const KEEP = 200;

/** In memory: a restart forgets it. 200 entries per user. */
export class BlockLog {
  private readonly entries = new Map<string, Blocked[]>();

  add(userId: string, entry: Blocked): void {
    const list = this.entries.get(userId) ?? [];
    list.push(entry);
    if (list.length > KEEP) list.splice(0, list.length - KEEP);
    this.entries.set(userId, list);
  }

  recent(userId: string): Blocked[] {
    return [...(this.entries.get(userId) ?? [])];
  }

  /** The last `limit` distinct hosts, newest first, with how often each was refused. */
  summary(
    userId: string,
    limit = 20,
  ): { host: string; count: number; reason: Blocked["reason"] }[] {
    const byHost = new Map<
      string,
      { host: string; count: number; reason: Blocked["reason"]; at: number }
    >();
    for (const entry of this.recent(userId)) {
      const seen = byHost.get(entry.host);
      byHost.set(entry.host, {
        host: entry.host,
        count: (seen?.count ?? 0) + 1,
        reason: entry.reason,
        at: entry.at,
      });
    }
    return [...byHost.values()]
      .sort((a, b) => b.at - a.at)
      .slice(0, limit)
      .map(({ host, count, reason }) => ({ host, count, reason }));
  }
}
