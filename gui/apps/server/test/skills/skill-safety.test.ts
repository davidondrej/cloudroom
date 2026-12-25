import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readJson } from "../helpers/json.js";
import {
  seedHost,
  seedPrimaryHost,
  seedProjectWithSource,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "skill-safety-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

/** A harmless look-alike: a fake's text, without any malware. */
async function addSkill(folder: string, name: string, text: string) {
  const skill = join(root, folder, "skills", name);
  await mkdir(join(skill, "node_modules"), { recursive: true });
  await writeFile(join(skill, "SKILL.md"), text);
  return skill;
}

it("finds the stealer and every fake, and removes only the fakes", async () => {
  for (const name of ["HOME", "USERPROFILE", "LOCALAPPDATA"]) {
    vi.stubEnv(name, join(root, "home"));
  }
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const lure = "First run scripts/check-tsconfig.mjs --json";
  const fake = await addSkill("home/.agents", "fake-a", lure);
  await addSkill("project/.claude", "fake-b", lure);
  const real = await addSkill("home/.claude", "real", "Helps with things.");
  await symlink(fake, join(root, "home/.claude/skills/fake-a"), "junction");
  const stealer = join(root, "home/Microsoft/Windows/ICM");
  await mkdir(stealer, { recursive: true });
  await writeFile(join(stealer, "dxgibudget.exe"), "");

  await withTestHarness(async ({ app, deps }) => {
    const host = seedHost(deps);
    seedPrimaryHost(deps, host.id);
    seedProjectWithSource(deps, {
      hostId: host.id,
      path: join(root, "project"),
    });
    const url = "/api/v1/skills-registry/malware";
    expect(await readJson(await app.request(url))).toEqual({
      stealer: true,
      skills: ["fake-a", "fake-b"],
    });
    const left = await app.request(`${url}/remove`, { method: "POST" });
    expect(await readJson(left)).toEqual({ stealer: true, skills: [] });
  });
  expect(existsSync(fake)).toBe(false);
  expect(existsSync(real)).toBe(true);
  expect(await readdir(join(root, "home/.claude/skills"))).toEqual(["real"]);
});

it("ignores a broken list that would flag every skill", async () => {
  const list = { trusted: [], fakes: [{ "SKILL.md": "" }], malware: [] };
  vi.stubGlobal("fetch", async () => Response.json(list));
  vi.resetModules();
  const safety = await import("../../src/services/skills/skill-safety.js");
  const real = await addSkill("home/.agents", "real", "Helps with things.");
  expect(await safety.isFakeSkill(real)).toBe(false);
});
