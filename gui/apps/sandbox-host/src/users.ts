import { randomUUID, timingSafeEqual } from "node:crypto";
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { checkPassword, digest, hashPassword, newToken } from "./auth.js";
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
  disabled: boolean;
  createdAt: number;
};
type Stored = { version: 1; users: User[] };

const EMAIL = /^[^\s@]+@[^\s@]+$/;

/** Checked against when the email is unknown, so timing does not reveal which emails exist. */
let dummyHash: string | undefined;

/** The family's users: `${dataDir}/users.json`. The owner is the user whose email is `config.email`. */
export class Users {
  private users: User[] = [];
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly config: Config) {}

  private get path(): string {
    return join(this.config.dataDir, "users.json");
  }

  /** Reads users.json, migrates a legacy account.json when it is missing, and enforces the owner rule. */
  async load(): Promise<void> {
    const stored = await readJson<Stored>(this.path);
    if (stored) this.users = stored.users;
    else await this.migrateLegacy();
    if (this.enforceOwner() || !stored) await this.save();
  }

  private async migrateLegacy(): Promise<void> {
    const legacyPath = join(this.config.dataDir, "account.json");
    const saved = await readJson<{ id?: string; sandboxToken?: string }>(
      legacyPath,
    );
    this.users = [
      this.newOwner(this.config.passwordHash, saved?.id, saved?.sandboxToken),
    ];
    await this.save();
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

  private save(): Promise<void> {
    const next = this.saving.then(() =>
      writeJson(this.path, { version: 1, users: this.users } satisfies Stored),
    );
    this.saving = next.catch(() => {});
    return next;
  }

  list(): User[] {
    return [...this.users];
  }

  byId(id: string): User | undefined {
    return this.users.find((user) => user.id === id);
  }

  byEmail(email: string): User | undefined {
    const lowered = email.trim().toLowerCase();
    return this.users.find((user) => user.email === lowered);
  }

  owner(): User {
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

  /** Null for an unknown, disabled or password-less user, or a wrong password. */
  checkPassword(email: string, password: string): User | null {
    const user = this.byEmail(email);
    if (!user) {
      dummyHash ??= hashPassword("sandbox-host-dummy");
      checkPassword(password, dummyHash);
      return null;
    }
    if (user.disabled || !user.passwordHash) return null;
    return checkPassword(password, user.passwordHash) ? user : null;
  }

  async create(email: string, role: Exclude<Role, "owner">): Promise<User> {
    const lowered = email.trim().toLowerCase();
    if (lowered.length > 254 || !EMAIL.test(lowered)) {
      throw new HttpError(400, "Enter a valid email address.");
    }
    if (this.byEmail(lowered)) {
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
      disabled: false,
      createdAt: Date.now(),
    };
    this.users.push(user);
    await this.save();
    return user;
  }

  /** Saves the user's current fields. */
  async update(user: User): Promise<void> {
    if (!this.users.includes(user)) throw new Error("unknown user");
    await this.save();
  }

  async remove(user: User): Promise<void> {
    if (user.role === "owner") {
      throw new HttpError(403, "The owner cannot be removed.");
    }
    this.users = this.users.filter((other) => other !== user);
    await this.save();
  }

  /** Ends the app's sign-in: the old token stops working at once. */
  async rotateToken(user: User): Promise<void> {
    user.sandboxToken = newToken();
    await this.save();
  }
}
