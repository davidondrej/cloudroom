// /admin and /invite/<token>: the family host's user management, as plain forms with a session cookie and a CSRF field.
import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { hashPassword, newToken } from "../auth.js";
import { globalCap } from "../config.js";
import { MAX_EXTRA_DOMAINS, parseDomains } from "../egress/policy.js";

const MAX_TAILNET_DOMAINS = 20;
import type { Host } from "../context.js";
import { sendPage } from "../html.js";
import { HttpError, readText } from "../http.js";
import { INVITE_TOKEN } from "../invites.js";
import { recordKey } from "../sandboxes.js";
import type { User } from "../users.js";
import {
  dashboardPage,
  inviteDone,
  invitePage,
  inviteInvalid,
  loginPage,
} from "./page.js";
import { can, isStaff } from "./policy.js";
import { sessionCookie, type Notice, type Session } from "./session.js";

const MAX_FORM = 16 * 1024;
const WRONG_PASSWORD_DELAY_MS = 1_000;
const MIN_PASSWORD = 8;
const NOT_ALLOWED = "Not allowed.";

const secure = (host: Host) =>
  new URL(host.config.publicOrigin).protocol === "https:";

const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

async function form(request: IncomingMessage): Promise<URLSearchParams> {
  return new URLSearchParams(await readText(request, MAX_FORM));
}

function redirect(
  response: ServerResponse,
  headers: Record<string, string> = {},
): void {
  response.writeHead(303, {
    location: "/admin",
    "cache-control": "no-store",
    ...headers,
  });
  response.end();
}

/** The sign-in form is a small centered card like the app's; the dashboard is wide. */
const loginView = (
  response: ServerResponse,
  status: number,
  error?: string,
  email = "",
) =>
  sendPage(response, status, loginPage(error, email), {
    title: "Cloudroom host admin",
  });

const adminPage = (
  response: ServerResponse,
  status: number,
  body: string,
  headers?: Record<string, string>,
) =>
  sendPage(response, status, body, {
    title: "Cloudroom host admin",
    layout: "wide",
    ...(headers ? { headers } : {}),
  });

function checkNewPassword(password: string, confirm: string): void {
  if (password.length < MIN_PASSWORD) {
    throw new HttpError(
      400,
      `Use a password of at least ${MIN_PASSWORD} characters.`,
    );
  }
  if (password !== confirm) {
    throw new HttpError(400, "The two passwords do not match.");
  }
}

/** Handles /admin and /admin/*; returns false for other paths. */
export async function handleAdmin(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<boolean> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path !== "/admin" && !path.startsWith("/admin/")) return false;
  let session = host.sessions.fromRequest(request);
  let actor = session ? host.users.byId(session.userId) : undefined;
  if (session && (!actor || actor.disabled)) {
    host.sessions.end(session.id);
    session = null;
    actor = undefined;
  }
  try {
    await dispatch(host, request, response, path, session, actor);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (session && actor) {
      adminPage(
        response,
        error.status,
        dashboardPage(view(host, actor, session, undefined, error.message)),
      );
    } else {
      loginView(response, error.status, error.message);
    }
  }
  return true;
}

function view(
  host: Host,
  actor: User,
  session: Session,
  notice?: Notice,
  error?: string,
) {
  return {
    actor,
    csrf: session.csrf,
    users: host.users.list(),
    awake: (userId: string) => host.sandboxes.awakeRecords(userId).length,
    cap: (user: User) => host.capacity.capOf(user),
    total: host.sandboxes.awakeRecords().length,
    globalCap: globalCap(host.config),
    isolated: host.config.network !== undefined,
    shares: host.config.shares.map((share) => share.name),
    baseline: host.policy.baseline(),
    blocked: (userId: string) => host.blocked.summary(userId),
    legacy: host.sandboxes.legacyRecords(),
    notice,
    error,
  };
}

async function dispatch(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  session: Session | null,
  actor: User | undefined,
): Promise<void> {
  const method = request.method;
  if (path === "/admin" && method === "GET") {
    if (!session || !actor) return loginView(response, 200);
    const notice = session.notice;
    delete session.notice;
    return adminPage(
      response,
      200,
      dashboardPage(view(host, actor, session, notice)),
    );
  }
  if (method !== "POST") throw new HttpError(404, "Not found");

  if (path === "/admin/login") return login(host, request, response, session);

  if (!session || !actor) {
    throw new HttpError(401, "Sign in again.");
  }
  const fields = await form(request);
  if (!same(fields.get("csrf") ?? "", session.csrf)) {
    throw new HttpError(
      403,
      "The form expired. Reload the page and try again.",
    );
  }
  if (path === "/admin/logout") {
    host.sessions.end(session.id);
    return redirect(response, {
      "set-cookie": sessionCookie(null, secure(host)),
    });
  }
  if (path === "/admin/password") {
    return changePassword(host, response, actor, fields);
  }
  if (path === "/admin/baseline") {
    if (!can(actor, "set-baseline")) throw new HttpError(403, NOT_ALLOWED);
    await host.policy.setBaseline(parseDomains(fields.get("baseline") ?? ""));
    session.notice = { kind: "ok", text: "Saved the baseline sites." };
    return redirect(response);
  }
  if (path === "/admin/users") {
    return createUser(host, response, session, actor, fields);
  }
  const target = /^\/admin\/users\/([A-Za-z0-9-]{1,64})$/.exec(path)?.[1];
  if (target) return userOp(host, response, session, actor, target, fields);
  throw new HttpError(404, "Not found");
}

async function login(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  old: Session | null,
): Promise<void> {
  const fields = await form(request);
  const email = fields.get("email") ?? "";
  let user;
  try {
    user = await host.users.checkPassword(email, fields.get("password") ?? "");
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) {
      return loginView(response, 429, error.message, email);
    }
    throw error;
  }
  if (!user) {
    await sleep(WRONG_PASSWORD_DELAY_MS);
    return loginView(response, 401, "Wrong email or password.", email);
  }
  if (old) host.sessions.end(old.id);
  const session = host.sessions.create(user.id);
  redirect(response, { "set-cookie": sessionCookie(session, secure(host)) });
}

const inviteLink = (host: Host, token: string) =>
  `${host.config.publicOrigin}/invite/${token}`;

async function createUser(
  host: Host,
  response: ServerResponse,
  session: Session,
  actor: User,
  fields: URLSearchParams,
): Promise<void> {
  if (!can(actor, "create")) throw new HttpError(403, NOT_ALLOWED);
  const role = fields.get("role") === "admin" ? "admin" : "user";
  if (role === "admin" && !isStaff(actor)) {
    throw new HttpError(403, NOT_ALLOWED);
  }
  const user = await host.users.create(fields.get("email") ?? "", role);
  const token = await host.invites.issue(user.id);
  session.notice = {
    kind: "ok",
    text: `Added ${user.email}.`,
    link: inviteLink(host, token),
  };
  redirect(response);
}

async function userOp(
  host: Host,
  response: ServerResponse,
  session: Session,
  actor: User,
  targetId: string,
  fields: URLSearchParams,
): Promise<void> {
  const target = host.users.byId(targetId);
  const op = fields.get("op") ?? "";
  if (!target) throw new HttpError(404, "No such user.");
  const done = (text: string, link?: string) => {
    session.notice = { kind: "ok", text, ...(link ? { link } : {}) };
    redirect(response);
  };
  const allow = (action: Parameters<typeof can>[1]) => {
    if (!can(actor, action, target)) throw new HttpError(403, NOT_ALLOWED);
  };
  switch (op) {
    case "promote":
      allow("promote");
      target.role = "admin";
      await host.users.update(target);
      return done(`${target.email} is now an admin.`);
    case "demote":
      allow("demote");
      target.role = "user";
      await host.users.update(target);
      return done(`${target.email} is now a user.`);
    case "enable":
      allow("enable");
      target.disabled = false;
      await host.users.update(target);
      return done(`${target.email} is enabled.`);
    case "disable": {
      allow("disable");
      target.disabled = true;
      await host.users.update(target);
      await host.users.rotateToken(target);
      host.sessions.endFor(target.id);
      for (const record of host.sandboxes.awakeRecords(target.id)) {
        await host.sandboxes.serial(recordKey(record), () =>
          record.state === "awake"
            ? host.lifecycle.sleep(record, true)
            : Promise.resolve(true),
        );
      }
      return done(`${target.email} is disabled and signed out.`);
    }
    case "delete":
      allow("delete");
      if (fields.get("confirm") !== "1") {
        throw new HttpError(400, "Tick the box to delete this user.");
      }
      await host.lifecycle.removeAll(target.id);
      await host.logins.drop(target.id);
      await host.configs.drop(target.id);
      await host.invites.dropFor(target.id);
      host.sessions.endFor(target.id);
      await host.users.remove(target);
      return done(`Deleted ${target.email}.`);
    case "invite": {
      allow("invite");
      const token = await host.invites.issue(target.id);
      return done(
        `Made an invite link for ${target.email}.`,
        inviteLink(host, token),
      );
    }
    case "cap": {
      allow("set-cap");
      const raw = (fields.get("cap") ?? "").trim();
      const cap = raw === "" ? null : Number(raw);
      if (cap !== null && (!Number.isInteger(cap) || cap < 0 || cap > 10)) {
        throw new HttpError(400, "A cap is a whole number from 0 to 10.");
      }
      target.awakeCap = cap;
      await host.users.update(target);
      return done(`Saved the cap for ${target.email}.`);
    }
    case "domains": {
      allow("set-domains");
      const domains = parseDomains(fields.get("domains") ?? "");
      if (domains.length > MAX_EXTRA_DOMAINS) {
        throw new HttpError(
          400,
          `At most ${MAX_EXTRA_DOMAINS} sites per user.`,
        );
      }
      target.extraDomains = domains;
      await host.users.update(target);
      return done(`Saved the sites for ${target.email}.`);
    }
    case "tailnet": {
      allow("set-tailnet");
      const domains = parseDomains(fields.get("tailnet") ?? "");
      if (domains.length > MAX_TAILNET_DOMAINS) {
        throw new HttpError(
          400,
          `At most ${MAX_TAILNET_DOMAINS} tailnet sites per user.`,
        );
      }
      target.tailnetDomains = domains;
      await host.users.update(target);
      return done(`Saved the tailnet sites for ${target.email}.`);
    }
    case "allow": {
      allow("set-domains");
      const site = (fields.get("host") ?? "").trim().toLowerCase();
      const [added] = parseDomains(site);
      if (!added || added.startsWith("*.")) {
        throw new HttpError(400, "Allow one exact site name.");
      }
      if (target.extraDomains.length >= MAX_EXTRA_DOMAINS) {
        throw new HttpError(
          400,
          `At most ${MAX_EXTRA_DOMAINS} sites per user.`,
        );
      }
      if (!target.extraDomains.includes(added)) {
        target.extraDomains = [...target.extraDomains, added];
        await host.users.update(target);
      }
      return done(`${added} is allowed for ${target.email}.`);
    }
    case "remove-sandbox": {
      allow("remove-legacy");
      const thread = fields.get("thread") ?? "";
      if (!host.sandboxes.record(target.id, thread)?.legacy) {
        throw new HttpError(404, "No such unrestricted sandbox.");
      }
      await host.lifecycle.remove(target.id, thread);
      return done(`Removed the sandbox for thread ${thread}.`);
    }
    default:
      throw new HttpError(404, "Not found");
  }
}

async function changePassword(
  host: Host,
  response: ServerResponse,
  actor: User,
  fields: URLSearchParams,
): Promise<void> {
  if (
    !(await host.users.checkPassword(actor.email, fields.get("current") ?? ""))
  ) {
    await sleep(WRONG_PASSWORD_DELAY_MS);
    throw new HttpError(403, "The current password is wrong.");
  }
  checkNewPassword(fields.get("password") ?? "", fields.get("confirm") ?? "");
  actor.passwordHash = hashPassword(fields.get("password") ?? "");
  await host.users.update(actor);
  // The app's sign-in ends with the old password: a stolen password must not keep the app's token alive.
  await host.users.rotateToken(actor);
  // Every other session of this user ends; this one carries on.
  host.sessions.endFor(actor.id);
  const next = host.sessions.create(actor.id);
  next.notice = { kind: "ok", text: "Your password is changed." };
  redirect(response, { "set-cookie": sessionCookie(next, secure(host)) });
}

/** GET /invite/<token> shows the password form; POST sets the password and uses the link up. */
export async function handleInvite(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const token = url.pathname.slice("/invite/".length);
  const show = (status: number, body: string) =>
    sendPage(response, status, body, { title: "Cloudroom invite" });
  const invite = INVITE_TOKEN.test(token)
    ? await host.invites.find(token)
    : null;
  const user = invite ? host.users.byId(invite.userId) : undefined;
  if (!invite || !user) return show(404, inviteInvalid());
  if (request.method === "GET") return show(200, invitePage(user.email));
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
  const fields = await form(request);
  try {
    checkNewPassword(fields.get("password") ?? "", fields.get("confirm") ?? "");
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return show(400, invitePage(user.email, error.message));
  }
  // Take the invite first: of two requests with the same link, only one gets it.
  if ((await host.invites.use(token)) !== user.id) {
    return show(404, inviteInvalid());
  }
  user.passwordHash = hashPassword(fields.get("password") ?? "");
  // A new sign-in token ends any old sign-in of this user.
  user.sandboxToken = newToken();
  await host.users.update(user);
  host.sessions.endFor(user.id);
  show(200, inviteDone(user.email));
}
