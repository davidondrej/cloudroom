import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type {
  AcpNativeRootsResolver,
  AcpResolvedSkillRoot,
} from "./resolver.js";
import { isPathWithinDirectory, readJsonFile } from "./shared.js";

const skillsJsonSchema = z
  .object({ entries: z.array(z.unknown()) })
  .passthrough();

// Cloudroom writes these into skills.json itself at launch (provider-bridge-acp/src/antigravity.ts). The first two are
// declared roots already, and ~/.cloudroom/skills lists as Cloudroom's own skills.
const ADDED_BY_CLOUDROOM = [
  ".agents/skills",
  ".claude/skills",
  ".cloudroom/skills",
];
// The same limits as the host daemon's scanner (command-discovery.ts), and the contract's resolved-root cap.
const MAX_ENTRIES = 5_000;
const FRONTMATTER_READ_BYTES = 8 * 1024;
const MAX_SKILLS = 256;
// The scanner reads a whole SKILL.md only when its first 8 KiB open frontmatter they don't close (same patterns).
const OPEN_FRONTMATTER = /^\s*---\r?\n/u;
const CLOSED_FRONTMATTER = /^\uFEFF?---[\s\S]*?\r?\n---(?:\r?\n|$)/u;

/** True when `skill` and its SKILL.md are inside `folder` (after links) and the frontmatter fits in its first 8 KiB. */
async function listable(folder: string, skill: string): Promise<boolean> {
  if (!isPathWithinDirectory(folder, await fs.realpath(skill))) return false;
  const file = await fs.realpath(path.join(skill, "SKILL.md"));
  if (!isPathWithinDirectory(folder, file) || !(await fs.stat(file)).isFile())
    return false;
  const handle = await fs.open(file, "r");
  try {
    const buffer = Buffer.alloc(FRONTMATTER_READ_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const head = buffer.toString("utf8", 0, bytesRead);
    return (
      bytesRead < buffer.length ||
      !OPEN_FRONTMATTER.test(head) ||
      CLOSED_FRONTMATTER.test(head)
    );
  } finally {
    await handle.close();
  }
}

/** The skills in the folders the user listed in agy's global ~/.gemini/config/skills.json, one root per skill. agy needs
 *  absolute paths. Left out: a folder with an `exclude` (its skills are only partly or not at all on), the home folder
 *  or one above it, a skill folder or SKILL.md whose real path is outside its folder, and everything past 5,000 folder entries. */
export const resolveAntigravityNativeRoots: AcpNativeRootsResolver = async (
  args,
) => {
  const config = await readJsonFile(
    path.join(args.homeDir, ".gemini", "config", "skills.json"),
    skillsJsonSchema,
  );
  const own = new Set(
    ADDED_BY_CLOUDROOM.map((folder) => path.join(args.homeDir, folder)),
  );
  const home = await fs.realpath(args.homeDir).catch(() => args.homeDir);
  const skills: AcpResolvedSkillRoot[] = [];
  let remaining = MAX_ENTRIES;
  for (const entry of config?.entries ?? []) {
    if (remaining === 0 || skills.length === MAX_SKILLS) break;
    const { path: listed, exclude } = (entry ?? {}) as {
      path?: unknown;
      exclude?: unknown;
    };
    if (typeof listed !== "string" || !path.isAbsolute(listed)) continue;
    if (Array.isArray(exclude) ? exclude.length > 0 : Boolean(exclude))
      continue;
    const folder = path.resolve(listed);
    const real = await fs.realpath(folder).catch(() => null);
    if (real === null || own.has(folder) || isPathWithinDirectory(real, home))
      continue;
    // Reads entries one at a time and stops at the budget, so a huge folder is never loaded whole.
    const children = await fs.opendir(folder).catch(() => null);
    for await (const child of children ?? []) {
      if (remaining === 0 || skills.length === MAX_SKILLS) break;
      remaining -= 1;
      const skill = path.join(folder, child.name);
      if (await listable(real, skill).catch(() => false))
        skills.push({
          path: skill,
          origin: "user",
          recursive: false,
          shape: "skill",
        });
    }
  }
  return { skills };
};
