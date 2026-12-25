import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { listProjectSourcesByHost } from "@cloudroom/db";
import {
  existsWithoutLinks,
  readWithoutLinks,
  removeWithoutLinks,
} from "@cloudroom/process-utils";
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
/** The biggest skill Cloudroom installs (MAX_SKILL_BYTES in registry-skill-install.ts), so its check reads all of it. */
const MAX_TEXT_BYTES = 10 * 1024 * 1024;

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

/** Whether `folder`, a real path, has every file of a known fake. A sandboxed agent can write a project's skills, so
 *  no file below it is read through a link or from a FIFO (docs/scopes/security.md). */
async function matchesFake(folder: string): Promise<boolean> {
  for (const fake of (await skillSafety()).fakes) {
    let matches = true;
    for (const [name, text] of Object.entries(fake)) {
      matches = text
        ? ((await readWithoutLinks(folder, name, MAX_TEXT_BYTES))
            ?.toString("utf8")
            .includes(text) ?? false)
        : await existsWithoutLinks(folder, name);
      if (!matches) break;
    }
    if (matches) return true;
  }
  return false;
}

export async function isFakeSkill(directory: string): Promise<boolean> {
  const folder = await realpath(directory).catch(() => null);
  return folder !== null && (await matchesFake(folder).catch(() => false));
}

function projectPaths(deps: AppDeps): string[] {
  const hostId = readPrimaryHostIdFromDataDir(deps.config);
  if (!hostId) return [];
  return listProjectSourcesByHost(deps.db, hostId).map(
    (project) => project.path,
  );
}

/** A fake skill: `name` in `folder`, a skills folder's real path. */
interface FakeSkill {
  folder: string;
  name: string;
  /** `folder` is one of the home folder's own skills folders: not linked, and in no project. */
  home: boolean;
}

/** Fakes in the user's home and projects, however they were added. */
async function findFakeSkills(deps: AppDeps): Promise<FakeSkill[]> {
  // Each resolved once. Looking in a folder like ~/Documents would open a macOS popup.
  const [home, ...projects] = await Promise.all(
    [homedir(), ...projectPaths(deps)].map(async (root) => {
      const real = macAsksFirst(root)
        ? null
        : await realpath(root).catch(() => null);
      return real === null || macAsksFirst(real) ? null : real;
    }),
  );
  const roots = [home, ...projects].filter((root) => root !== null);
  const fakes: FakeSkill[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    for (const agent of AGENT_FOLDERS.split(" ")) {
      // Resolved once, so a linked agent or skills folder (dotfiles) still counts.
      const own = path.join(root, agent, "skills");
      const folder = await realpath(own).catch(() => null);
      if (folder === null || macAsksFirst(folder) || seen.has(folder)) continue;
      seen.add(folder);
      const inHome =
        root === home &&
        folder === own &&
        !projects.some(
          (project) => project !== null && isInside(project, folder),
        );
      for (const name of await readdir(folder).catch(() => [])) {
        // `npx skills add` links each agent's copy to .agents/skills, so a link is checked where it leads.
        const skill = await realpath(path.join(folder, name)).catch(() => null);
        // Never a home or project folder, or one that holds one: an agent can link its skills folder above its
        // project, and the whole project would look like one fake.
        if (
          skill === null ||
          macAsksFirst(skill) ||
          roots.some((other) => isInside(skill, other))
        )
          continue;
        if (await matchesFake(skill).catch(() => false))
          fakes.push({ folder, name, home: inHome });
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
  const skills = [...new Set(fakes.map((fake) => fake.name))];
  // Where each one is, so the user can remove what Remove leaves.
  const paths = [
    ...new Set(fakes.map((fake) => path.join(fake.folder, fake.name))),
  ];
  return { stealer, skills, paths };
}

/** One locked folder never stops the others. findMalware shows what is left. */
export async function removeFakeSkills(deps: AppDeps): Promise<void> {
  for (const { folder, name, home } of await findFakeSkills(deps)) {
    // Windows can't remove without following a junction swapped in meanwhile, so it removes only in the home folder's
    // own skills folders, which no sandbox writes. The user removes the rest (docs/scopes/security.md).
    if (process.platform === "win32" && !home) continue;
    // A linked skill goes as the link. Nothing follows a link, even one an agent swaps in now.
    await removeWithoutLinks(folder, name).catch(() => {});
  }
  invalidateCommandCatalog();
}

/** Whether `candidate` is `folder` or below it. */
function isInside(folder: string, candidate: string): boolean {
  const relative = path.relative(folder, candidate);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}
