import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { listProjectSourcesByHost } from "@cloudroom/db";
import { z } from "zod";
import type { AppDeps } from "../../types.js";
import { macAsksFirst } from "../cloudroom/local-repos.js";
import { HOSTED_WEBSITE } from "../cloudroom/protocol.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import { createAsyncTtlMemo } from "../lib/async-ttl-memo.js";
import { githubRepoForSource } from "./registry-parse.js";
import { invalidateCommandCatalog } from "./skill-catalog.js";
import builtInList from "./skill-safety.json" with { type: "json" };

// Fake skills on skills.sh steal passwords on Windows (docs/scopes/skills.md#fake-skills).
const safetyListSchema = z.object({
  /** GitHub accounts whose skills the Skills page shows. */
  trusted: z.array(z.string()),
  /** A fake has every file of one entry, each with its text ("" = any). */
  fakes: z.array(
    z
      .record(z.string(), z.string())
      .refine((fake) => Object.values(fake).some((text) => text.length > 12)),
  ),
  /** What the fakes install on Windows, under %LOCALAPPDATA%. */
  malware: z.array(z.string().min(1)),
});
type SafetyList = z.infer<typeof safetyListSchema>;
const AGENT_FOLDERS =
  ".agents .claude .cloudroom .codex .config/opencode .cursor .gemini .github .grok .hermes .opencode .pi .pi/agent";

const memo = createAsyncTtlMemo<"list", SafetyList>({ ttlMs: 600_000 });
let lastList = safetyListSchema.parse(builtInList);
let reported = 0;

/** The website's copy of skill-safety.json, so an edit there needs no release. */
export const skillSafety = () =>
  memo.run("list", async () => {
    const signal = AbortSignal.timeout(5_000);
    lastList = await fetch(`${HOSTED_WEBSITE}/skill-safety.json`, { signal })
      .then(async (response) => safetyListSchema.parse(await response.json()))
      .catch(() => lastList);
    return lastList;
  });

export async function onlyTrusted<T extends { source: string }>(skills: T[]) {
  const { trusted } = await skillSafety();
  return skills.filter(({ source }) => {
    const owner = githubRepoForSource(source)?.split("/")[0]!.toLowerCase();
    return owner !== undefined && trusted.includes(owner);
  });
}

export async function isFakeSkill(directory: string): Promise<boolean> {
  for (const fake of (await skillSafety()).fakes) {
    let matches = true;
    for (const [name, text] of Object.entries(fake)) {
      const file = path.join(directory, name);
      matches &&= existsSync(file);
      if (matches && text) {
        matches = (await readFile(file, "utf8").catch(() => "")).includes(text);
      }
    }
    if (matches) return true;
  }
  return false;
}

/** Fakes in the user's home and projects, however they were added. */
async function findFakeSkills(deps: AppDeps): Promise<string[]> {
  const hostId = readPrimaryHostIdFromDataDir(deps.config);
  const projects = hostId ? listProjectSourcesByHost(deps.db, hostId) : [];
  const fakes: string[] = [];
  for (const root of [homedir(), ...projects.map((project) => project.path)]) {
    // Looking in a folder like ~/Documents would open a macOS popup.
    if (macAsksFirst(root)) continue;
    for (const agent of AGENT_FOLDERS.split(" ")) {
      const folder = path.join(root, agent, "skills");
      for (const name of await readdir(folder).catch(() => [])) {
        const skill = path.join(folder, name);
        if (await isFakeSkill(skill)) fakes.push(skill);
      }
    }
  }
  return fakes;
}

export async function findMalware(deps: AppDeps) {
  const { malware } = await skillSafety();
  const appData = process.env.LOCALAPPDATA;
  const stealer =
    appData !== undefined &&
    malware.some((file) => existsSync(path.join(appData, file)));
  const fakes = await findFakeSkills(deps);
  // Once per app start, and again if a stealer follows a fake.
  const found = (stealer ? 2 : 0) + (fakes.length > 0 ? 1 : 0);
  if (found > reported) {
    reported = found;
    deps.telemetry.capture({
      name: "malware_found",
      properties: { stealer, fake_skill: fakes.length > 0 },
    });
  }
  const skills = [...new Set(fakes.map((fake) => path.basename(fake)))];
  return { stealer, skills };
}

/** One locked folder never stops the others. findMalware shows what is left. */
export async function removeFakeSkills(deps: AppDeps): Promise<void> {
  const options = { recursive: true, force: true, maxRetries: 5 };
  const fakes = await findFakeSkills(deps);
  await Promise.allSettled(fakes.map((fake) => rm(fake, options)));
  invalidateCommandCatalog();
}
