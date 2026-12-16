import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { readJson, writeJson } from "./state.js";

type Invite = { tokenHash: string; userId: string; expires: number };
type Stored = { version: 1; invites: Invite[] };

const TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_TOKEN = /^[a-f0-9]{64}$/;
const hashOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

/** Invite links: only a sha256 of each token is stored. The CLI and the service both write invites.json,
 *  so every operation reads the file, changes it and writes it, and keeps nothing in memory. */
export class Invites {
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private get path() {
    return join(this.dataDir, "invites.json");
  }

  private async read(): Promise<Invite[]> {
    const stored = await readJson<Stored>(this.path);
    return (stored?.invites ?? []).filter((each) => each.expires > this.now());
  }

  private mutate<T>(change: (invites: Invite[]) => T): Promise<T> {
    const next = this.saving.then(async () => {
      const invites = await this.read();
      const result = change(invites);
      await writeJson(this.path, { version: 1, invites } satisfies Stored);
      return result;
    });
    this.saving = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  /** Drops expired entries. */
  load(): Promise<void> {
    return this.mutate(() => {});
  }

  /** A 32-byte token, valid for 7 days, replacing the user's earlier invite. */
  issue(userId: string): Promise<string> {
    const token = randomBytes(32).toString("hex");
    return this.mutate((invites) => {
      const kept = invites.filter((each) => each.userId !== userId);
      invites.splice(0, invites.length, ...kept, {
        tokenHash: hashOf(token),
        userId,
        expires: this.now() + TTL_MS,
      });
      return token;
    });
  }

  /** Constant-time lookup of an unexpired invite. */
  async find(token: string): Promise<Invite | null> {
    if (!INVITE_TOKEN.test(token)) return null;
    const wanted = Buffer.from(hashOf(token));
    let found: Invite | null = null;
    for (const invite of await this.read()) {
      if (timingSafeEqual(wanted, Buffer.from(invite.tokenHash)))
        found = invite;
    }
    return found;
  }

  /** Deletes the invite and returns its user: a link works once. The lookup and the delete are one step,
   *  so two requests with the same link cannot both get the user. */
  async use(token: string): Promise<string | null> {
    if (!INVITE_TOKEN.test(token)) return null;
    const wanted = Buffer.from(hashOf(token));
    return this.mutate((invites) => {
      const at = invites.findIndex(
        (each) =>
          each.expires > this.now() &&
          timingSafeEqual(wanted, Buffer.from(each.tokenHash)),
      );
      if (at < 0) return null;
      const [invite] = invites.splice(at, 1);
      return invite?.userId ?? null;
    });
  }

  async dropFor(userId: string): Promise<void> {
    await this.mutate((invites) => {
      invites.splice(
        0,
        invites.length,
        ...invites.filter((each) => each.userId !== userId),
      );
    });
  }
}
