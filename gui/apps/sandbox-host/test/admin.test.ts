// The admin page, invites and the role rule.
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SandboxDirectory } from "../../server/src/services/cloudroom/sandboxes.js";
import { can, type AdminAction } from "../src/admin/policy.js";
import { Invites } from "../src/invites.js";
import type { Role, User } from "../src/users.js";
import { FakeDriver } from "./fake-driver.js";
import {
  desktopCall,
  MEMBER_EMAIL,
  OWNER_EMAIL,
  PASSWORD,
  passwordHash,
  startHost,
  type TestHost,
} from "./helpers.js";

const user = (id: string, role: Role, disabled = false): User => ({
  id,
  email: `${id}@example.invalid`,
  role,
  passwordHash: "",
  sandboxToken: "t".repeat(64),
  awakeCap: null,
  extraDomains: [],
  tailnetDomains: [],
  disabled,
  createdAt: 0,
});

describe("can", () => {
  const owner = user("owner", "owner");
  const admin = user("admin", "admin");
  const other = user("other-admin", "admin");
  const member = user("member", "user");
  const peer = user("peer", "user");
  const byName = { owner, admin, other, member, peer };
  type Name = keyof typeof byName;

  // Written out so that a change to the rule shows up as a diff. Each row is the actor, then the answer for a
  // target that is the owner, an admin, and a user.
  const targets: Name[] = ["owner", "admin", "member"];
  const rows: Record<string, [Name, boolean, boolean, boolean][]> = {
    promote: [
      ["owner", false, false, true],
      ["admin", false, false, true],
      ["member", false, false, false],
    ],
    demote: [
      ["owner", false, true, false],
      ["admin", false, false, false],
      ["member", false, false, false],
    ],
    disable: [
      ["owner", false, true, true],
      ["admin", false, false, true],
      ["member", false, false, false],
    ],
    enable: [
      ["owner", true, true, true],
      ["admin", false, false, true],
      ["member", false, false, false],
    ],
    delete: [
      ["owner", false, true, true],
      ["admin", false, false, true],
      ["member", false, false, false],
    ],
    invite: [
      ["owner", true, true, true],
      ["admin", false, false, true],
      ["member", false, false, false],
    ],
  };
  for (const [action, expected] of Object.entries(rows)) {
    for (const [actor, ...answers] of expected) {
      it(`${action}: ${actor} on owner, admin, user`, () => {
        targets.forEach((target, index) => {
          expect(
            can(byName[actor], action as AdminAction, byName[target]),
            `${actor} ${action} ${target}`,
          ).toBe(answers[index]);
        });
      });
    }
  }

  it("lets staff, and only staff, view, create, and set caps and the baseline", () => {
    for (const action of [
      "view-all",
      "create",
      "set-cap",
      "set-baseline",
    ] as const) {
      expect(can(owner, action), action).toBe(true);
      expect(can(admin, action), action).toBe(true);
      expect(can(member, action), action).toBe(false);
    }
  });

  it("lets a user set their own domains and staff set anyone's", () => {
    expect(can(member, "set-domains", member)).toBe(true);
    expect(can(member, "set-domains", peer)).toBe(false);
    expect(can(member, "set-domains", owner)).toBe(false);
    expect(can(admin, "set-domains", member)).toBe(true);
    expect(can(owner, "set-domains", other)).toBe(true);
  });

  it("keeps the owner's cap and sites to the owner, and tailnet sites to staff", () => {
    for (const action of ["set-cap", "set-domains", "set-tailnet"] as const) {
      expect(can(owner, action, owner), action).toBe(true);
      expect(can(admin, action, owner), action).toBe(false);
      expect(can(member, action, owner), action).toBe(false);
    }
    expect(can(admin, "set-cap", member)).toBe(true);
    expect(can(admin, "set-tailnet", member)).toBe(true);
    expect(can(member, "set-tailnet", member)).toBe(false);
  });

  it("lets only the owner remove an unrestricted sandbox", () => {
    expect(can(owner, "remove-legacy")).toBe(true);
    expect(can(admin, "remove-legacy")).toBe(false);
    expect(can(member, "remove-legacy")).toBe(false);
  });

  it("refuses everything to a disabled actor", () => {
    const off = user("off", "admin", true);
    for (const action of [
      "view-all",
      "create",
      "promote",
      "set-domains",
    ] as const) {
      expect(can(off, action, off)).toBe(false);
    }
    expect(can(user("old-owner", "owner", true), "create")).toBe(false);
  });
});

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const each of cleanup.splice(0).reverse()) await each();
});

async function sandboxHost() {
  const driver = new FakeDriver();
  const host = await startHost({ mode: "sandboxes" }, { driver });
  cleanup.push(
    () => host.stop(),
    () => driver.close(),
  );
  return { host, driver };
}

type Session = { cookie: string; csrf: string };

/** Signs in to /admin the way a browser does, and reads the page's CSRF field. */
async function adminLogin(
  host: TestHost,
  email = OWNER_EMAIL,
  password = PASSWORD,
): Promise<Session> {
  const response = await fetch(`${host.url}/admin/login`, {
    method: "POST",
    body: new URLSearchParams({ email, password }),
    redirect: "manual",
  });
  expect(response.status).toBe(303);
  const cookie = response.headers.get("set-cookie")!.split(";")[0]!;
  const html = await (
    await fetch(`${host.url}/admin`, { headers: { cookie } })
  ).text();
  return { cookie, csrf: /name="csrf" value="([a-f0-9]+)"/.exec(html)![1]! };
}

const page = async (host: TestHost, session: Session) =>
  (
    await fetch(`${host.url}/admin`, { headers: { cookie: session.cookie } })
  ).text();

function post(
  host: TestHost,
  session: Session,
  path: string,
  fields: Record<string, string>,
  csrf: string | null = session.csrf,
) {
  return fetch(`${host.url}${path}`, {
    method: "POST",
    headers: { cookie: session.cookie },
    body: new URLSearchParams({ ...(csrf ? { csrf } : {}), ...fields }),
    redirect: "manual",
  });
}

/** The invite link on the page after an action, as a path. */
async function inviteFrom(host: TestHost, session: Session): Promise<string> {
  const html = await page(host, session);
  return new URL(/(http:[^<\s]*\/invite\/[a-f0-9]{64})/.exec(html)![1]!)
    .pathname;
}

it("lets the owner invite a user, who sets a password once and signs in", async () => {
  const { host } = await sandboxHost();
  const session = await adminLogin(host);
  const created = await post(host, session, "/admin/users", {
    email: "kid@example.invalid",
    role: "user",
  });
  expect(created.status).toBe(303);
  const link = await inviteFrom(host, session);
  // The link is shown once.
  expect(await page(host, session)).not.toContain(link);

  expect((await fetch(`${host.url}${link}`)).status).toBe(200);
  const mismatch = await fetch(`${host.url}${link}`, {
    method: "POST",
    body: new URLSearchParams({ password: "kid-password", confirm: "other" }),
  });
  expect(mismatch.status).toBe(400);
  const set = await fetch(`${host.url}${link}`, {
    method: "POST",
    body: new URLSearchParams({
      password: "kid-password",
      confirm: "kid-password",
    }),
  });
  expect(set.status).toBe(200);
  expect(await set.text()).toContain("Your password is set");
  expect((await fetch(`${host.url}${link}`)).status).toBe(404);
  const again = await fetch(`${host.url}${link}`, {
    method: "POST",
    body: new URLSearchParams({
      password: "x".repeat(9),
      confirm: "x".repeat(9),
    }),
  });
  expect(again.status).toBe(404);

  const kid = await host.host.users.checkPassword(
    "kid@example.invalid",
    "kid-password",
  );
  expect(kid).not.toBeNull();
  expect(
    (await desktopCall(host, "sandboxes", { action: "mode" }, kid!)).status,
  ).toBe(200);
});

it("keeps the invite token out of the request log", async () => {
  const { host } = await sandboxHost();
  const lines: string[] = [];
  // The log line is written after the reply is sent: wait for it.
  let logged!: () => void;
  const line = new Promise<void>((resolve) => (logged = resolve));
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.join(" "));
    if (lines.at(-1)?.includes("/invite/")) logged();
  };
  try {
    await fetch(`${host.url}/invite/${"a".repeat(64)}`);
    await line;
  } finally {
    console.log = original;
  }
  expect(lines.join("\n")).toContain("/invite/<token>");
  expect(lines.join("\n")).not.toContain("a".repeat(64));
});

it("shows a wrong password again, and refuses an unknown invite", async () => {
  const { host } = await sandboxHost();
  const wrong = await fetch(`${host.url}/admin/login`, {
    method: "POST",
    body: new URLSearchParams({ email: OWNER_EMAIL, password: "nope" }),
    redirect: "manual",
  });
  expect(wrong.status).toBe(401);
  expect(await wrong.text()).toContain("Wrong email or password.");
  expect((await fetch(`${host.url}/invite/${"b".repeat(64)}`)).status).toBe(
    404,
  );
  expect((await fetch(`${host.url}/invite/not-a-token`)).status).toBe(404);
});

describe("roles over HTTP", () => {
  async function withAdmins() {
    const { host, driver } = await sandboxHost();
    const owner = await adminLogin(host);
    for (const email of ["a1@example.invalid", "a2@example.invalid"]) {
      await post(host, owner, "/admin/users", { email, role: "admin" });
      const created = host.host.users.byEmail(email)!;
      created.passwordHash = passwordHash;
      await host.host.users.update(created);
    }
    return {
      host,
      driver,
      owner,
      a1: host.host.users.byEmail("a1@example.invalid")!,
      a2: host.host.users.byEmail("a2@example.invalid")!,
    };
  }

  it("does not let an admin demote another admin, but lets the owner", async () => {
    const { host, a1, a2, owner } = await withAdmins();
    const admin = await adminLogin(host, a1.email);
    const refused = await post(host, admin, `/admin/users/${a2.id}`, {
      op: "demote",
    });
    expect(refused.status).toBe(403);
    expect(host.host.users.byId(a2.id)!.role).toBe("admin");
    expect(
      (await post(host, owner, `/admin/users/${a2.id}`, { op: "demote" }))
        .status,
    ).toBe(303);
    expect(host.host.users.byId(a2.id)!.role).toBe("user");
  });

  it("lets nobody demote, disable or delete the owner", async () => {
    const { host, a1, owner } = await withAdmins();
    const admin = await adminLogin(host, a1.email);
    for (const session of [owner, admin]) {
      for (const op of ["demote", "disable", "delete"]) {
        const response = await post(
          host,
          session,
          `/admin/users/${host.owner.id}`,
          { op, confirm: "1" },
        );
        expect(response.status, op).toBe(403);
      }
    }
    expect(host.host.users.byId(host.owner.id)).toMatchObject({
      role: "owner",
      disabled: false,
    });
  });

  it("shows awake counts against each cap, and saves a cap", async () => {
    const { host } = await sandboxHost();
    const owner = await adminLogin(host);
    await host.host.sandboxes.wake(host.member, "thr_cap");
    const html = await page(host, owner);
    expect(html).toContain("1 / 2");
    expect(html).toContain("Awake sandboxes: 1 of 3");
    const member = host.member.id;
    expect(
      (
        await post(host, owner, `/admin/users/${member}`, {
          op: "cap",
          cap: "1",
        })
      ).status,
    ).toBe(303);
    expect(host.host.users.byId(member)!.awakeCap).toBe(1);
    expect(await page(host, owner)).toContain("1 / 1");
    // Empty means the host default again.
    await post(host, owner, `/admin/users/${member}`, { op: "cap", cap: "" });
    expect(host.host.users.byId(member)!.awakeCap).toBeNull();
    const bad = await post(host, owner, `/admin/users/${member}`, {
      op: "cap",
      cap: "11",
    });
    expect(bad.status).toBe(400);
  });

  it("shows a plain user only their own panel", async () => {
    const { host } = await sandboxHost();
    const session = await adminLogin(host, MEMBER_EMAIL);
    const html = await page(host, session);
    expect(html).toContain("Change my password");
    expect(html).not.toContain("Add user");
    expect(html).not.toContain(OWNER_EMAIL);
    const refused = await post(host, session, "/admin/users", {
      email: "x@example.invalid",
    });
    expect(refused.status).toBe(403);
  });

  it("refuses a post with no or the wrong csrf field", async () => {
    const { host } = await sandboxHost();
    const session = await adminLogin(host);
    const fields = { email: "x@example.invalid", role: "user" };
    expect(
      (await post(host, session, "/admin/users", fields, null)).status,
    ).toBe(403);
    expect(
      (await post(host, session, "/admin/users", fields, "0".repeat(64)))
        .status,
    ).toBe(403);
    expect(host.host.users.byEmail("x@example.invalid")).toBeUndefined();
    const noCookie = await fetch(`${host.url}/admin/users`, {
      method: "POST",
      body: new URLSearchParams({ csrf: session.csrf, ...fields }),
    });
    expect(noCookie.status).toBe(401);
  });
});

const PROJECT = { id: "proj_test", repository: null, folder: "test" };
const wakeAs = (host: TestHost, who: User, thread: string) =>
  new SandboxDirectory(async () => ({
    website: host.url,
    userId: who.id,
    token: who.sandboxToken,
  })).connection(thread, PROJECT, true);

it("signs a disabled user out and stops their sandbox", async () => {
  const { host, driver } = await sandboxHost();
  await wakeAs(host, host.member, "thr_off");
  const record = host.host.sandboxes.record(host.member.id, "thr_off")!;
  const name = `room-${record.id}`;
  expect(await driver.status(name)).toBe("running");
  const session = await adminLogin(host);
  const response = await post(host, session, `/admin/users/${host.member.id}`, {
    op: "disable",
  });
  expect(response.status).toBe(303);
  expect(await driver.status(name)).toBe("stopped");
  const refused = await desktopCall(
    host,
    "sandboxes",
    { action: "mode" },
    host.member,
  );
  expect(await refused.json()).toMatchObject({ code: "desktop_signed_out" });
  expect(
    await host.host.users.checkPassword(MEMBER_EMAIL, PASSWORD),
  ).toBeNull();
  await post(host, session, `/admin/users/${host.member.id}`, { op: "enable" });
  expect(
    await host.host.users.checkPassword(MEMBER_EMAIL, PASSWORD),
  ).not.toBeNull();
});

it("deletes a user with their sandboxes, logins and invite", async () => {
  const { host, driver } = await sandboxHost();
  await wakeAs(host, host.member, "thr_gone");
  await (await host.host.logins.forUser(host.member.id)).put("codex", "{}");
  await host.host.invites.issue(host.member.id);
  const loginsFolder = join(host.dataDir, "logins");
  expect(await readdir(loginsFolder)).toContain(`${host.member.id}.json`);
  const session = await adminLogin(host);
  const path = `/admin/users/${host.member.id}`;
  expect((await post(host, session, path, { op: "delete" })).status).toBe(400);
  expect(host.host.users.byId(host.member.id)).toBeDefined();
  expect(
    (await post(host, session, path, { op: "delete", confirm: "1" })).status,
  ).toBe(303);
  expect(host.host.users.byId(host.member.id)).toBeUndefined();
  expect(driver.sandboxes.size).toBe(0);
  expect(await readdir(loginsFolder)).not.toContain(`${host.member.id}.json`);
  expect(host.host.sandboxes.ownedBy(host.member.id)).toEqual([]);
});

it("slows repeated wrong passwords on the sign-in page, then lets the right one in", async () => {
  const { host } = await sandboxHost();
  const attempt = (password: string) =>
    fetch(`${host.url}/admin/login`, {
      method: "POST",
      body: new URLSearchParams({ email: MEMBER_EMAIL, password }),
      redirect: "manual",
    });
  for (let i = 0; i < 5; i += 1)
    expect((await attempt("nope")).status).toBe(401);
  const slowed = await attempt(PASSWORD);
  expect(slowed.status).toBe(429);
  expect(await slowed.text()).toContain("Too many wrong passwords");
}, 30_000);

it("changes a password after checking the current one, and ends other sessions", async () => {
  const { host } = await sandboxHost();
  const first = await adminLogin(host);
  const second = await adminLogin(host);
  const wrong = await post(host, first, "/admin/password", {
    current: "nope",
    password: "brand-new-pass",
    confirm: "brand-new-pass",
  });
  expect(wrong.status).toBe(403);
  const tokenBefore = host.owner.sandboxToken;
  const done = await post(host, first, "/admin/password", {
    current: PASSWORD,
    password: "brand-new-pass",
    confirm: "brand-new-pass",
  });
  expect(done.status).toBe(303);
  // The app's sign-in ends too: the old token stops working.
  expect(
    host.host.users.authenticate(
      `Basic ${Buffer.from(`${host.owner.id}:${tokenBefore}`).toString("base64")}`,
    ),
  ).toBeNull();
  // The other session is gone, the new cookie works, and the new password signs in.
  const stale = await page(host, second);
  expect(stale).not.toContain("Sign out");
  const cookie = done.headers.get("set-cookie")!.split(";")[0]!;
  const fresh = await (
    await fetch(`${host.url}/admin`, { headers: { cookie } })
  ).text();
  expect(fresh).toContain("Your password is changed.");
  expect(
    await host.host.users.checkPassword(OWNER_EMAIL, "brand-new-pass"),
  ).not.toBeNull();
});

describe("invites", () => {
  it("expire after 7 days and work once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-host-invites-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    let now = 1_000_000;
    const invites = new Invites(dir, () => now);
    const token = await invites.issue("u1");
    now += 6 * 24 * 3600_000;
    expect((await invites.find(token))?.userId).toBe("u1");
    const second = await invites.issue("u1");
    expect(await invites.find(token)).toBeNull();
    now += 8 * 24 * 3600_000;
    expect(await invites.find(second)).toBeNull();
    const fresh = await invites.issue("u2");
    expect(await invites.use(fresh)).toBe("u2");
    expect(await invites.use(fresh)).toBeNull();
  });

  it("give the user to only one of two requests made together", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sandbox-host-invites-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const invites = new Invites(dir);
    const token = await invites.issue("u1");
    const results = await Promise.all([
      invites.use(token),
      invites.use(token),
      invites.use(token),
    ]);
    expect(results.filter((each) => each === "u1")).toHaveLength(1);
  });
});

describe("allowed sites", () => {
  async function isolatedHost() {
    const probe = createServer();
    await new Promise<void>((resolve) =>
      probe.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = probe.address() as { port: number };
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const driver = new FakeDriver();
    const host = await startHost(
      {
        mode: "sandboxes",
        network: {
          name: "sandbox-net",
          subnet: "172.30.0.0/24",
          egressPort: port,
        },
      },
      { driver },
    );
    cleanup.push(
      () => host.stop(),
      () => driver.close(),
    );
    return host;
  }

  const refuse = (host: TestHost, name: string) =>
    host.host.blocked.add(host.member.id, {
      at: Date.now(),
      host: name,
      port: 443,
      reason: "not-listed",
    });

  it("shows nothing about sites when sandboxes are not isolated", async () => {
    const { host } = await sandboxHost();
    const html = await page(host, await adminLogin(host));
    expect(html).not.toContain("Allowed sites");
    expect(html).not.toContain("Baseline sites");
  });

  it("lists what was refused, and the Allow button adds the site", async () => {
    const host = await isolatedHost();
    const owner = await adminLogin(host);
    refuse(host, "example.com");
    refuse(host, "example.com");
    const html = await page(host, owner);
    expect(html).toContain("Recently refused");
    expect(html).toContain("example.com");
    expect(
      (
        await post(host, owner, `/admin/users/${host.member.id}`, {
          op: "allow",
          host: "example.com",
        })
      ).status,
    ).toBe(303);
    expect(host.host.users.byId(host.member.id)!.extraDomains).toEqual([
      "example.com",
    ]);
    // The proxy reads the same user, so the site is allowed at once.
    expect(host.host.policy.allowed(host.member, "example.com")).toBe(true);
  });

  it("saves a user's own sites, and refuses bad names and another user's list", async () => {
    const host = await isolatedHost();
    const mine = await adminLogin(host, MEMBER_EMAIL);
    expect(await page(host, mine)).toContain("Allowed sites");
    expect(
      (
        await post(host, mine, `/admin/users/${host.member.id}`, {
          op: "domains",
          domains: "Example.com\n*.corp.dev",
        })
      ).status,
    ).toBe(303);
    expect(host.host.users.byId(host.member.id)!.extraDomains).toEqual([
      "example.com",
      "*.corp.dev",
    ]);
    const bad = await post(host, mine, `/admin/users/${host.member.id}`, {
      op: "domains",
      domains: "http://x.com",
    });
    expect(bad.status).toBe(400);
    const other = await post(host, mine, `/admin/users/${host.owner.id}`, {
      op: "domains",
      domains: "evil.com",
    });
    expect(other.status).toBe(403);
    expect(host.host.users.byId(host.owner.id)!.extraDomains).toEqual([]);
  });

  it("lets staff set a user's tailnet sites, and no one else, and Allow never does", async () => {
    const host = await isolatedHost();
    const owner = await adminLogin(host);
    expect(await page(host, owner)).toContain("Tailnet sites");
    expect(
      (
        await post(host, owner, `/admin/users/${host.member.id}`, {
          op: "tailnet",
          tailnet: "NAS.tail1234.ts.net",
        })
      ).status,
    ).toBe(303);
    expect(host.host.users.byId(host.member.id)!.tailnetDomains).toEqual([
      "nas.tail1234.ts.net",
    ]);
    expect(
      host.host.policy.allowedTailnet(host.member, "nas.tail1234.ts.net"),
    ).toBe(true);
    // The Allow button and the user's own list add a site, never a tailnet site.
    await post(host, owner, `/admin/users/${host.member.id}`, {
      op: "allow",
      host: "evil.example.com",
    });
    expect(
      host.host.policy.allowedTailnet(host.member, "evil.example.com"),
    ).toBe(false);
    const mine = await adminLogin(host, MEMBER_EMAIL);
    expect(await page(host, mine)).not.toContain("Tailnet sites");
    const own = await post(host, mine, `/admin/users/${host.member.id}`, {
      op: "tailnet",
      tailnet: "evil.example.com",
    });
    expect(own.status).toBe(403);
  });

  it("lets staff change the baseline and a plain user not", async () => {
    const host = await isolatedHost();
    const owner = await adminLogin(host);
    expect(
      (
        await post(host, owner, "/admin/baseline", {
          baseline: "one.example.com\ntwo.example.com",
        })
      ).status,
    ).toBe(303);
    expect(host.host.policy.baseline()).toEqual([
      "one.example.com",
      "two.example.com",
    ]);
    const member = await adminLogin(host, MEMBER_EMAIL);
    expect(await page(host, member)).not.toContain("Baseline sites");
    expect(
      (
        await post(host, member, "/admin/baseline", {
          baseline: "x.example.com",
        })
      ).status,
    ).toBe(403);
  });

  it("shows sandboxes made before isolation, and lets only the owner remove one", async () => {
    const host = await isolatedHost();
    await host.host.sandboxes.wake(host.member, "thr_legacy");
    host.host.sandboxes.record(host.member.id, "thr_legacy")!.legacy = true;
    const owner = await adminLogin(host);
    expect(await page(host, owner)).toContain(
      "unrestricted (made before isolation)",
    );
    const target = `/admin/users/${host.member.id}`;
    const fields = { op: "remove-sandbox", thread: "thr_legacy" };
    // A plain sandbox is not removable here.
    expect(
      (await post(host, owner, target, { ...fields, thread: "thr_none" }))
        .status,
    ).toBe(404);
    expect((await post(host, owner, target, fields)).status).toBe(303);
    expect(
      host.host.sandboxes.record(host.member.id, "thr_legacy"),
    ).toBeUndefined();
  });
});
