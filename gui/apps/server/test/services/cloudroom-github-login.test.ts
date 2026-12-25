// Connect GitHub's device flow for cloud sandboxes through the Cloudroom Agents GitHub App (#2084).
// GitHub and the website are mocked.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { beforeEach, expect, test, vi } from "vitest";

const saved: string[] = [];
const chosen: boolean[] = [];
let loggedIn = false;
let localToken = "";
let localAccount: { login: string | null } | null = null;
let userStatus = 200;
let userLogin = "davidondrej";
let saveFails = false;
let installStatus = 200;
let macRepos: { name: string; path: string; updatedAt: number; remote: string | null }[] = [];
const websiteAsks: unknown[] = [];
let websiteRepo: () => Promise<unknown> = async () => ({ branches: ["main"] });
vi.mock("node:timers/promises", () => ({ setTimeout: (_ms: number, _v: unknown, o?: { signal?: AbortSignal }) => new Promise<void>((resolve, reject) => { if (o?.signal?.aborted) return reject(o.signal.reason); o?.signal?.addEventListener("abort", () => reject(o.signal!.reason)); setImmediate(resolve); }) }));
vi.mock("../../src/services/cloudroom/commands.js", () => ({ cloudroom: () => ({ sync: {}, sandboxes: {
  account: async () => ({ id: "a" }), logins: async () => ({ github: loggedIn }), githubAccount: async () => null, removeLogin: async () => {},
  environment: async (request: unknown) => { websiteAsks.push(request); return websiteRepo(); },
  saveLogin: async (_name: string, entry: string, _only: unknown, _background: boolean, byHand: boolean) => { if (saveFails) throw new Error("website down"); saved.push(entry); chosen.push(byHand); loggedIn = true; },
} }) }));
vi.mock("../../src/services/cloudroom/sandboxes.js", async () => {
  const actual = await vi.importActual<typeof import("../../src/services/cloudroom/sandboxes.js")>("../../src/services/cloudroom/sandboxes.js");
  return {
    ...actual,
    macGithubToken: async () => localToken,
    macGithubAccount: async () => localAccount,
    sandboxGithubLogin: async (token: string) => JSON.stringify({ token }),
  };
});

vi.mock("../../src/services/cloudroom/local-repos.js", async (original) => ({ ...await original<object>(), localRepos: async () => macRepos }));

const { copyMacGithub, githubAuth } = await import("../../src/services/cloudroom/github-login.js");
const { ghHostsPath, parseGhHostsUser } = await import("../../src/services/cloudroom/sandboxes.js");
const deps = {} as never;
type Call = { url: string; body: Record<string, string>; auth: string | null };
let calls: Call[] = [];
let installs: number[] = [];
let tokenAnswers: Record<string, unknown>[] = [];
const until = async (test: () => boolean | Promise<boolean>) => { for (let i = 0; i < 2000; i++) { if (await test()) return; await new Promise((r) => setImmediate(r)); } throw new Error("timeout"); };

beforeEach(() => {
  calls = []; saved.length = 0; chosen.length = 0; loggedIn = false; localToken = ""; localAccount = null; userStatus = 200; userLogin = "davidondrej"; saveFails = false; installStatus = 200;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? "")));
    calls.push({ url, body, auth: (init?.headers as Record<string, string> | undefined)?.Authorization ?? null });
    const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
    if (url.endsWith("/login/device/code")) return json({ device_code: "dev", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 });
    if (url.endsWith("/login/oauth/access_token")) return json(tokenAnswers.shift() ?? { error: "authorization_pending" });
    if (url === "https://api.github.com/user") {
      if (userStatus !== 200) return new Response("{}", { status: userStatus });
      return json({ login: userLogin });
    }
    if (url.includes("/user/installations")) {
      if (installStatus !== 200) return new Response("{}", { status: installStatus });
      const count = installs.length > 1 ? installs.shift()! : installs[0];
      return json({ total_count: Math.abs(count), installations: Array.from({ length: Math.abs(count) }, () => ({ id: 1, suspended_at: count < 0 ? "2026-01-01T00:00:00Z" : null })) });
    }
    throw new Error("unexpected " + url);
  });
});

test("login uses the GitHub App's client ID with no scope, then waits for an install before saving", async () => {
  tokenAnswers = [{ error: "authorization_pending" }, { access_token: "ghu_test", token_type: "bearer", scope: "" }];
  installs = [0, 0, 0, 0, 0, 0];
  const first = await githubAuth(deps, "login", "req1");
  expect(first).toMatchObject({ state: "waiting", user_code: "ABCD-1234", verification_url: "https://github.com/login/device" });
  expect(calls[0].body).toEqual({ client_id: "Iv23lilRDA0DFyES7mNr" });
  await until(async () => (await githubAuth(deps)).user_code === null);
  const picking = await githubAuth(deps);
  expect(picking).toMatchObject({ state: "waiting", user_code: null, login_id: "req1", verification_url: "https://github.com/apps/cloudroom-agents/installations/new", message: expect.stringContaining("cancel and connect again") });
  expect(saved).toEqual([]);
  expect(calls.find((c) => c.url.includes("/user/installations"))?.auth).toBe("Bearer ghu_test");
  expect(calls.filter((c) => c.url.endsWith("access_token")).every((c) => c.body.client_id === "Iv23lilRDA0DFyES7mNr")).toBe(true);
  installs = [1];
  await until(() => saved.length === 1);
  expect(JSON.parse(saved[0]).token).toBe("ghu_test");
  expect(chosen).toEqual([true]);
  await until(async () => (await githubAuth(deps)).state === "connected");
  expect((await githubAuth(deps)).message).toBeNull();
});

test("a suspended install does not count as picked", async () => {
  tokenAnswers = [{ access_token: "ghu_test" }];
  installs = [-1];
  await githubAuth(deps, "login", "req4");
  await until(async () => (await githubAuth(deps)).user_code === null && (await githubAuth(deps)).state === "waiting");
  await until(() => calls.filter((c) => c.url.includes("/user/installations")).length >= 3);
  expect(saved).toEqual([]);
  await githubAuth(deps, "cancel", "req4");
});

test("a failed switch keeps the old login connected and says what failed", async () => {
  loggedIn = true;
  tokenAnswers = [{ error: "access_denied" }];
  await githubAuth(deps, "login", "req5");
  await until(async () => (await githubAuth(deps)).state === "connected");
  expect((await githubAuth(deps)).message).toBe("GitHub sign-in was declined.");
  expect(saved).toEqual([]);
});

test("GitHub refusing the new token ends the wait at once", async () => {
  loggedIn = true;
  tokenAnswers = [{ access_token: "ghu_test" }];
  installStatus = 401;
  await githubAuth(deps, "login", "req6");
  await until(async () => (await githubAuth(deps)).state === "connected");
  expect((await githubAuth(deps)).message).toContain("GitHub rejected the new login");
  expect(calls.filter((c) => c.url.includes("/user/installations")).length).toBe(1);
});

test("a failed save surfaces an error without marking connected", async () => {
  tokenAnswers = [{ access_token: "ghu_test" }];
  installs = [1];
  saveFails = true;
  await githubAuth(deps, "login", "req7");
  await until(async () => (await githubAuth(deps)).state === "error");
  expect((await githubAuth(deps)).message).toContain("website down");
});

test("already installed: saves right away without waiting on the install screen", async () => {
  tokenAnswers = [{ access_token: "ghu_test" }];
  installs = [1];
  await githubAuth(deps, "login", "req2");
  expect(calls[0].body).toEqual({ client_id: "Iv23lilRDA0DFyES7mNr" });
  await until(() => saved.length === 1);
  expect(JSON.parse(saved[0]).token).toBe("ghu_test");
  expect(calls.filter((c) => c.url.includes("/user/installations")).length).toBe(1);
});

test("cancel while picking repos saves nothing", async () => {
  tokenAnswers = [{ access_token: "ghu_test" }];
  installs = [0];
  await githubAuth(deps, "login", "req3");
  await until(async () => (await githubAuth(deps)).user_code === null && (await githubAuth(deps)).state === "waiting");
  await githubAuth(deps, "cancel", "req3");
  const polls = calls.length;
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  expect(calls.length).toBe(polls);
  expect(saved).toEqual([]);
  expect((await githubAuth(deps)).state).toBe("missing");
});

test("local gh is detected offline without connecting, then verified and copied once on click", async () => {
  localToken = "gho_local";
  localAccount = { login: "davidondrej" };
  expect(await githubAuth(deps)).toMatchObject({ state: "missing", local_github: { login: "davidondrej" } });
  expect(calls).toEqual([]);
  expect(saved).toEqual([]);

  const result = await copyMacGithub(deps, "DavidOndrej");
  expect(result.state).toBe("connected");
  expect(calls.find((c) => c.url === "https://api.github.com/user")?.auth).toBe("Bearer gho_local");
  expect(JSON.parse(saved[0]).token).toBe("gho_local");
  expect(chosen).toEqual([true]);
  expect((await githubAuth(deps)).state).toBe("connected");
});

test("copyMacGithub rejects missing, revoked, mismatched, unverified, or failed uploads", async () => {
  localToken = "";
  await expect(copyMacGithub(deps)).rejects.toMatchObject({ status: 409 });

  localToken = "gho_revoked";
  userStatus = 401;
  await expect(copyMacGithub(deps, "davidondrej")).rejects.toMatchObject({ status: 409, body: { code: "github_auth_invalid" } });
  expect(saved).toEqual([]);

  userStatus = 200;
  userLogin = "other-user";
  await expect(copyMacGithub(deps, "davidondrej")).rejects.toMatchObject({ status: 409, body: { code: "github_auth_mismatch" } });
  expect(saved).toEqual([]);

  userStatus = 500;
  await expect(copyMacGithub(deps, "davidondrej")).rejects.toMatchObject({ status: 503 });
  expect(saved).toEqual([]);

  userStatus = 200;
  userLogin = "davidondrej";
  saveFails = true;
  await expect(copyMacGithub(deps, "davidondrej")).rejects.toMatchObject({ status: 503 });
});

test("parseGhHostsUser and ghHostsPath handle multi-account hosts.yml and Windows XDG precedence", () => {
  expect(parseGhHostsUser("github.com:\n    git_protocol: https\n    users:\n        alice:\n        bob:\n    user: bob\n")).toBe("bob");
  expect(parseGhHostsUser("enterprise.example.com:\r\n  user: corp\r\n\"github.com\":\r\n  # comment\r\n  user: \"davidondrej\" # active\r\n")).toBe("davidondrej");
  expect(parseGhHostsUser("enterprise.example.com:\n  user: corp\n")).toBeNull();
  expect(parseGhHostsUser("github.com:\n  user: bad user!\n")).toBeNull();
  expect(ghHostsPath("win32", { XDG_CONFIG_HOME: "/xdg", APPDATA: "/appdata" })).toBe("/xdg/gh/hosts.yml");
  expect(ghHostsPath("win32", { APPDATA: "/appdata" })).toBe("/appdata/GitHub CLI/hosts.yml");
  expect(ghHostsPath("darwin", { GH_CONFIG_DIR: "/custom", XDG_CONFIG_HOME: "/xdg" })).toBe("/custom/hosts.yml");
});

test("route still accepts legacy repos flag and always uses the GitHub App", async () => {
  const { installCloudroomRoutes } = await import("../../src/services/cloudroom/routes.js");
  const app = new Hono();
  installCloudroomRoutes(app, deps, {} as never);
  for (const [requestId, repos] of [["legacy_true", true], ["legacy_false", false]] as const) {
    calls = [];
    const response = await app.request("/api/v1/cloudroom/account/github/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, repos }),
    });
    expect(response.status).toBe(200);
    expect(calls[0]?.body).toEqual({ client_id: "Iv23lilRDA0DFyES7mNr" });
    await githubAuth(deps, "cancel", requestId);
  }
});

test("repo suggestions keep every GitHub repo the Mac's login lists, so the picker's search finds older ones, in one request", async () => {
  const { repoSuggestions } = await import("../../src/services/cloudroom/repo-suggestions.js");
  const { initDb } = await import("../../src/db.js");
  localToken = "gho_mac";
  // A repo cloned on this Mac shows once, as its folder, with its `owner/name` so a pasted link finds it.
  macRepos = [{ name: "repo-0", path: "/home/me/code/repo-0", updatedAt: 1, remote: "git@github.com:me/repo-0.git" }];
  const repos = Array.from({ length: 30 }, (_, index) => ({ id: index + 1, full_name: `me/repo-${index}`, pushed_at: new Date(Date.UTC(2026, 0, 30 - index)).toISOString() }));
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push({ url, body: {}, auth: null });
    return new Response(JSON.stringify(repos), { status: 200 });
  });
  try {
    const { repos: suggested } = await repoSuggestions({ db: initDb(":memory:") } as never);
    expect(calls.map((call) => call.url)).toEqual(["https://api.github.com/user/repos?sort=pushed&per_page=100"]);
    expect(suggested[0]).toEqual({ source: "mac", name: "repo-0", path: "/home/me/code/repo-0", updatedAt: 1, repo: "me/repo-0" });
    expect(suggested.slice(1).map((repo) => repo.source === "github" && repo.repo)).toEqual(repos.slice(1).map((repo) => repo.full_name));
  } finally {
    macRepos = [];
  }
});

test("a typed GitHub repo is added only when a GitHub login can read it; a project already on it is reused, unhidden only when hidden", async () => {
  const { addGithubRepo } = await import("../../src/services/cloudroom/repo-suggestions.js");
  const { CloudroomError } = await import("../../src/services/cloudroom/client.js");
  const { initDb } = await import("../../src/db.js");
  const { NotificationHub } = await import("../../src/ws/hub.js");
  const { getProject, listPublicProjects, setProjectHidden } = await import("@cloudroom/db");
  const db = initDb(":memory:"), hub = new NotificationHub();
  const appDeps = { db, hub, config: { dataDir: await mkdtemp(join(tmpdir(), "cloudroom-add-repo-")) } } as never;
  localToken = "gho_mac";
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push({ url, body: {}, auth: null });
    return /\/(repos\/me\/real|repositories\/4242)$/.test(url) ? new Response(JSON.stringify({ id: 4242, full_name: "Me/Real" }), { status: 200 }) : new Response("{}", { status: 404 });
  });
  const count = () => listPublicProjects(db, "all").length;
  const before = count();
  websiteAsks.length = 0;
  // Neither this Mac's GitHub login nor the website's finds it: a clear error, and no project.
  websiteRepo = async () => { throw new CloudroomError("me/typo: not found, or your GitHub login can't read it.", 400); };
  await expect(addGithubRepo(appDeps, "me/typo", true)).rejects.toMatchObject({ status: 409, message: "me/typo: not found, or your GitHub login can't read it." });
  expect(websiteAsks).toEqual([{ action: "githubBranches", repo: "me/typo" }]);
  websiteRepo = async () => { throw new CloudroomError("Sign in to Cloudroom to use cloud sandboxes.", 401); };
  await expect(addGithubRepo(appDeps, "src/app", true)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Couldn't find src/app on GitHub") });
  expect(count()).toBe(before);
  // The website's login can read a repo this Mac's can't.
  websiteRepo = async () => ({ branches: ["main"] });
  await addGithubRepo(appDeps, "me/private", true);
  expect(count()).toBe(before + 1);
  // Found by this Mac's login: saved under GitHub's spelling and ID, with no website call.
  websiteAsks.length = 0;
  const { projectId } = await addGithubRepo(appDeps, "me/real", true);
  expect(websiteAsks).toEqual([]);
  expect(getProject(db, projectId)).toMatchObject({ name: "Real", gitRemoteUrl: "https://github.com/Me/Real.git", githubRepoId: 4242 });
  // Again: the same project, and a visible one isn't touched (no re-sort).
  db.$client.prepare("UPDATE projects SET updated_at = 1 WHERE id = ?").run(projectId);
  expect(await addGithubRepo(appDeps, "me/real", true)).toEqual({ projectId });
  expect(getProject(db, projectId)!.updatedAt).toBe(1);
  setProjectHidden(db, hub, projectId, true);
  expect(await addGithubRepo(appDeps, "me/real", true)).toEqual({ projectId });
  expect(getProject(db, projectId)!.hiddenAt).toBeNull();
  expect(count()).toBe(before + 2);
});
