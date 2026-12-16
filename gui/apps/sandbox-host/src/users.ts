import { randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import {
  checkPassword,
  digest,
  hashPassword,
  newToken,
  SignInThrottle,
} from "./auth.js";
import type { Config } from "./config.js";
import { HttpError } from "./http.js";
import { readJson, writeJson } from "./state.js";

export type Role = "owner" | "admin" | "user";
export type User = {
  id: string; // uuid; the owner keeps the id from account.json
  email: string; // lowercased
  role: Role;
  passwordHash: string; // "" until the invite is accepted
  sandboxToken: string; // 64 hex, the app's desktop token
  awakeCap: number | null; // null: config.defaultAwakeCap
  extraDomains: string[];
  /** Sites that may resolve into the tailnet. Only staff edit this: a user's own list never opens it. */
  tailnetDomains: string[];
  disabled: boolean;
  createdAt: number;
};
type Stored = { version: 1; users: User[] };

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Checked against when the email is unknown, so timing does not reveal which emails exist. */
let dummyHash: string | undefined;

/** The family's users: `${dataDir}/users.json`. The owner is the user whose email is `config.email`.
 *  The service and the CLI both write that file, so neither trusts its memory: reads pick up a file another
 *  process replaced, and every write reloads the file first and changes only what it means to change. */
export class Users {
  private users: User[] = [];
  private readonly throttle = new SignInThrottle();
  private saving: Promise<void> = Promise.resolve();
  /** Identity of the users.json last read or written, to notice another process's write. */
  private stamp: string | null = null;

  constructor(private readonly config: Config) {}

  private get path(): string {
    return join(this.config.dataDir, "users.json");
  }

  /** Reads users.json, migrates a legacy account.json when it is missing, and enforces the owner rule. */
  async load(): Promise<void> {
    const stored = await readJson<Stored>(this.path);
    if (stored) {
      this.stamp = this.fileStamp();
      this.adopt(stored.users);
    } else await this.migrateLegacy();
    if (this.enforceOwner() || !stored) await this.mutate(() => {});
  }

  private fileStamp(): string | null {
    try {
      const stat = statSync(this.path);
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return null;
    }
  }

  /** Makes memory match `stored`, keeping the User objects callers hold. */
  private adopt(stored: User[]): void {
    for (const user of stored) {
      // Before tailnetDomains existed, a user's own tailnet names (.ts.net) were what opened the tailnet.
      user.tailnetDomains ??= (user.extraDomains ?? []).filter((each) =>
        each.endsWith(".ts.net"),
      );
    }
    const ids = new Set(stored.map((user) => user.id));
    this.users = this.users.filter((user) => ids.has(user.id));
    for (const user of stored) {
      const existing = this.users.find((each) => each.id === user.id);
      if (existing) Object.assign(existing, user);
      else this.users.push(user);
    }
  }

  /** Reads users.json again when another process replaced it, or always with `force`. Writes are atomic renames. */
  private refresh(force = false): void {
    const stamp = this.fileStamp();
    if (stamp === null || (!force && stamp === this.stamp)) return;
    try {
      const stored = JSON.parse(readFileSync(this.path, "utf8")) as Stored;
      this.stamp = stamp;
      this.adopt(stored.users);
      this.enforceOwner();
    } catch {
      // Unreadable for a moment: keep what is in memory.
    }
  }

  private async migrateLegacy(): Promise<void> {
    const legacyPath = join(this.config.dataDir, "account.json");
    const saved = await readJson<{ id?: string; sandboxToken?: string }>(
      legacyPath,
    );
    this.users = [
      this.newOwner(this.config.passwordHash, saved?.id, saved?.sandboxToken),
    ];
    await this.mutate(() => {});
    if (saved) await rename(legacyPath, `${legacyPath}.migrated`);
  }

  private newOwner(
    passwordHash: string,
    id: string = randomUUID(),
    sandboxToken: string = newToken(),
  ): User {
    return {
      id,
      email: this.config.email.toLowerCase(),
      role: "owner",
      passwordHash,
      sandboxToken,
      awakeCap: null,
      extraDomains: [],
      tailnetDomains: [],
      disabled: false,
      createdAt: Date.now(),
    };
  }

  /** True when it changed something. */
  private enforceOwner(): boolean {
    let changed = false;
    const ownerEmail = this.config.email.toLowerCase();
    let owner = this.users.find((user) => user.email === ownerEmail);
    if (!owner) {
      owner = this.newOwner("");
      this.users.push(owner);
      console.log(JSON.stringify({ owner_created: true }));
      changed = true;
    }
    if (owner.role !== "owner" || owner.disabled) {
      owner.role = "owner";
      owner.disabled = false;
      changed = true;
    }
    for (const user of this.users) {
      if (user !== owner && user.role === "owner") {
        user.role = "admin";
        console.log(JSON.stringify({ owner_downgraded: user.id }));
        changed = true;
      }
    }
    return changed;
  }

  /** Runs one change after the ones before it: reload the file, apply `change`, write. */
  private mutate<T>(change: () => T): Promise<T> {
    const next = this.saving.then(async () => {
      this.refresh(true);
      const result = change();
      await writeJson(this.path, {
        version: 1,
        users: this.users,
      } satisfies Stored);
      this.stamp = this.fileStamp();
      return result;
    });
    this.saving = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  list(): User[] {
    this.refresh();
    return [...this.users];
  }

  byId(id: string): User | undefined {
    this.refresh();
    return this.users.find((user) => user.id === id);
  }

  byEmail(email: string): User | undefined {
    this.refresh();
    const lowered = email.trim().toLowerCase();
    return this.users.find((user) => user.email === lowered);
  }

  owner(): User {
    this.refresh();
    const owner = this.users.find((user) => user.role === "owner");
    if (!owner) throw new Error("users.json has no owner");
    return owner;
  }

  /** Basic base64(id:token) for an enabled user, digests compared in constant time. */
  authenticate(header: string | undefined): User | null {
    const encoded = /^Basic ([A-Za-z0-9+/=]+)$/.exec(header ?? "")?.[1];
    if (!encoded) return null;
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    const user = this.byId(decoded.slice(0, Math.max(decoded.indexOf(":"), 0)));
    const presented = digest(decoded);
    const expected = digest(`${user?.id}:${user?.sandboxToken}`);
    const same = timingSafeEqual(presented, expected);
    return user && same && !user.disabled ? user : null;
  }

  /** Null for an unknown, disabled or password-less user, or a wrong password. Throws 429 after repeated
   *  wrong passwords for the same email, until the wait is over. */
  async checkPassword(email: string, password: string): Promise<User | null> {
    const key = email.trim().toLowerCase();
    this.throttle.check(key);
    const user = this.byEmail(email);
    let ok = false;
    if (!user) {
      dummyHash ??= hashPassword("sandbox-host-dummy");
      await checkPassword(password, dummyHash);
    } else if (!user.disabled && user.passwordHash) {
      ok = await checkPassword(password, user.passwordHash);
    }
    if (ok) this.throttle.succeed(key);
    else this.throttle.fail(key);
    return ok ? (user ?? null) : null;
  }

  async create(email: string, role: Exclude<Role, "owner">): Promise<User> {
    const lowered = email.trim().toLowerCase();
    if (lowered.length > 254 || !EMAIL.test(lowered)) {
      throw new HttpError(400, "Enter a valid email address.");
    }
    return this.mutate(() => {
      if (this.users.some((user) => user.email === lowered)) {
        throw new HttpError(409, "That email already has a user.");
      }
      if (this.users.length >= this.config.maxUsers) {
        throw new HttpError(409, "The host already has its most users.");
      }
      const user: User = {
        id: randomUUID(),
        email: lowered,
        role,
        passwordHash: "",
        sandboxToken: newToken(),
        awakeCap: null,
        extraDomains: [],
        tailnetDomains: [],
        disabled: false,
        createdAt: Date.now(),
      };
      this.users.push(user);
      return user;
    });
  }

  /** Saves the user's current fields, leaving every other user as the file has them. */
  async update(user: User): Promise<void> {
    const fields = { ...user };
    await this.mutate(() => {
      const target = this.users.find((each) => each.id === user.id);
      if (!target) throw new Error("unknown user");
      Object.assign(target, fields);
    });
  }

  async remove(user: User): Promise<void> {
    if (user.role === "owner") {
      throw new HttpError(403, "The owner cannot be removed.");
    }
    await this.mutate(() => {
      this.users = this.users.filter((other) => other.id !== user.id);
    });
  }

  /** Ends the app's sign-in: the old token stops working at once. */
  async rotateToken(user: User): Promise<void> {
    await this.mutate(() => {
      const target = this.users.find((each) => each.id === user.id);
      if (target) target.sandboxToken = newToken();
    });
  }
}
