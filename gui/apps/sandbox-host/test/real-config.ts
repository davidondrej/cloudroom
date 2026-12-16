// Unpacks skills into a real sandbox and reads them back, so `tar` and the agent's file ownership are the image's own.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConfig, type StoredConfig } from "../src/config-sync.js";
import { readConfigTar } from "../src/config-tar.js";
import { DEFAULTS } from "../src/config.js";
import type { Driver } from "../src/driver/index.js";
import { containerName, type SandboxRecord } from "../src/sandboxes.js";

async function pack(skills: string[]): Promise<StoredConfig> {
  const home = await mkdtemp(join(tmpdir(), "sbx-real-"));
  try {
    await mkdir(join(home, ".claude/skills"), { recursive: true });
    await writeFile(join(home, ".claude/CLAUDE.md"), "real rules\n");
    const files = [".claude/CLAUDE.md"];
    for (const skill of skills) {
      await mkdir(join(home, ".claude/skills", skill), { recursive: true });
      await writeFile(
        join(home, ".claude/skills", skill, "SKILL.md"),
        `${skill}\n`,
      );
      files.push(`.claude/skills/${skill}/SKILL.md`);
    }
    const tar = spawnSync(
      "tar",
      [
        "-czf",
        "-",
        "--no-recursion",
        "--format",
        "ustar",
        "-C",
        home,
        "--null",
        "-T",
        "-",
      ],
      {
        input: files.join("\0") + "\0",
        env: { ...process.env, COPYFILE_DISABLE: "1" },
        maxBuffer: 1 << 24,
      },
    );
    if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr}`);
    const gz = tar.stdout;
    const entries = readConfigTar(gz);
    return {
      gz,
      digest: createHash("sha256").update(gz).digest("hex"),
      files: entries.map((entry) => entry.path),
    };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Returns what the agent sees after each of two applies; throws when a command fails. */
export async function realApply(driver: Driver, runtime?: string) {
  const record = {
    owner: "u",
    thread: "t",
    id: randomBytes(10).toString("hex"),
  } as SandboxRecord;
  const name = containerName(record);
  const look = async () => {
    const result = await driver.exec(
      name,
      "cd /home/cloudroom-agent; cat .claude/CLAUDE.md; ls .claude/skills; stat -c '%U' .claude/CLAUDE.md; ls -A .cache/sandbox-host",
    );
    if (result.exitCode !== 0) throw new Error(`look failed: ${result.output}`);
    return result.output ?? "";
  };
  try {
    await driver.create(name, {
      image: DEFAULTS.image,
      memoryBytes: DEFAULTS.memoryBytes,
      ...(runtime ? { runtime } : {}),
    });
    await driver.start(name);
    await applyConfig(driver, record, await pack(["demo", "keep"]));
    const first = await look();
    await applyConfig(driver, record, await pack(["keep"]));
    const second = await look();
    return { first, second };
  } finally {
    await driver.remove(name).catch(() => {});
  }
}
