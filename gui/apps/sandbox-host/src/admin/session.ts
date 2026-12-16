import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** One thing to tell the user once, after a redirect. `link` is an invite link, shown only this once. */
export type Notice = { kind: "ok" | "error"; text: string; link?: string };
export type Session = {
  id: string;
  userId: string;
  csrf: string;
  expires: number;
  notice?: Notice;
};

const TTL_MS = 12 * 60 * 60 * 1000;
export const COOKIE = "sbx_admin";

/** Admin sessions, in memory: a restart signs everyone out of /admin. */
export class Sessions {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly now: () => number = Date.now) {}

  create(userId: string): Session {
    const session: Session = {
      id: randomBytes(32).toString("hex"),
      userId,
      csrf: randomBytes(32).toString("hex"),
      expires: this.now() + TTL_MS,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  fromRequest(request: IncomingMessage): Session | null {
    const cookie = request.headers.cookie ?? "";
    const id = new RegExp(`(?:^|;\\s*)${COOKIE}=([a-f0-9]{64})(?:;|$)`).exec(
      cookie,
    )?.[1];
    const session = id ? this.sessions.get(id) : undefined;
    if (!session) return null;
    if (session.expires <= this.now()) {
      this.sessions.delete(session.id);
      return null;
    }
    return session;
  }

  end(id: string): void {
    this.sessions.delete(id);
  }

  /** On disable, delete or password change. */
  endFor(userId: string): void {
    for (const session of this.sessions.values()) {
      if (session.userId === userId) this.sessions.delete(session.id);
    }
  }
}

export function sessionCookie(
  session: Session | null,
  secure: boolean,
): string {
  const attributes = `Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
  return session
    ? `${COOKIE}=${session.id}; ${attributes}; Max-Age=${TTL_MS / 1000}`
    : `${COOKIE}=; ${attributes}; Max-Age=0`;
}
