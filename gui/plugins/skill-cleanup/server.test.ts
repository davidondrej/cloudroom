import { lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createSkillCleanupPlugin, skillCleanupRpcContract } from "./server.js";
import type { AiCompleteFn } from "./src/rewriter.js";
import { archiveProposal } from "./src/scanner.js";
import type { CleanupState } from "./src/types.js";

const DAY_MS = 86_400_000;
const NOW = Date.UTC(2026, 11, 9, 10, 0, 0);

const dirs: string[] = [];

async function makeTempHome(): Promise<{ homeDir: string; archiveDir: string }> {
  const root = await mkdtemp(join(tmpdir(), "skill-cleanup-test-"));
  dirs.push(root);
  const homeDir = join(root, "home");
  const archiveDir = join(root, "archive");
  await mkdir(homeDir, { recursive: true });
  return { homeDir, archiveDir };
}

async function createSkill(baseDir: string, rel: string, content: string, ageDays: number): Promise<string> {
  const dir = join(baseDir, rel);
  await mkdir(dir, { recursive: true });
  const md = join(dir, "SKILL.md");
  await writeFile(md, content, "utf8");
  const mtime = new Date(NOW - ageDays * DAY_MS);
  await utimes(md, mtime, mtime);
  return dir;
}

const exists = (p: string) => lstat(p).then(() => true, () => false);

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function boot(args: {
  homeDir: string;
  archiveDir: string;
  usedSkills?: Record<string, number>;
  completeAi?: AiCompleteFn;
}) {
  const spawned: unknown[] = [];
  const usedList = Object.entries(args.usedSkills ?? {}).map(([name, total]) => ({ name, total, daily: [total] }));
  const host = createFakePluginHost({
    pluginId: "skill-cleanup",
    sdk: {
      system: {
        skillUsage: async () => ({ days: 90, startDate: "2026-09-10", skills: usedList }) as never,
      },
      threads: {
        spawn: async (req: unknown) => {
          spawned.push(req);
          return { id: `thr_${spawned.length}` } as never;
        },
      },
    },
  });

  await createSkillCleanupPlugin({
    homeDir: args.homeDir,
    archiveDir: args.archiveDir,
    now: () => NOW,
    completeAi: args.completeAi ?? (async () => ({ shouldRewrite: false, reason: "already tight", rewrittenMarkdown: "" })),
  })(host.bb);

  const call = <K extends keyof typeof skillCleanupRpcContract>(method: K, input: unknown) =>
    host.harness.callRpc(method, input) as Promise<CleanupState>;

  return { host, call, spawned };
}

describe("skill-cleanup plugin", () => {
  it("scans global + third-party skills, respects symlinks and mtime guard, and supports archive -> restore", async () => {
    const { homeDir, archiveDir } = await makeTempHome();
    const agentsRoot = join(homeDir, ".agents/skills");
    const oldDir = await createSkill(agentsRoot, "old-unused", "---\nname: old-unused\n---\nOld skill\n", 120);
    await createSkill(agentsRoot, "brand-new", "---\nname: brand-new\n---\nNew skill\n", 5);
    await createSkill(agentsRoot, "active-skill", "---\nname: active-skill\n---\nUsed skill\n", 150);
    // Claude Code's synced/ folder (reached via the ~/.claude/skills symlink below) re-syncs, so it's never proposed.
    await createSkill(agentsRoot, "synced/uuid_1/dup", "---\nname: dup\n---\nDup\n", 10);
    await createSkill(join(homeDir, ".hermes/skills"), "cat/hermes-dead", "---\nname: hermes-dead\n---\nDead\n", 140);

    // Directory symlink (~/.claude/skills -> ~/.agents/skills) must not double-count.
    await mkdir(join(homeDir, ".claude"), { recursive: true });
    await symlink(agentsRoot, join(homeDir, ".claude/skills"));

    // Per-skill symlink (~/.cursor/skills/old-unused -> oldDir) should be removed on archive and recreated on restore.
    await mkdir(join(homeDir, ".cursor/skills"), { recursive: true });
    const cursorLink = join(homeDir, ".cursor/skills/old-unused");
    await symlink(oldDir, cursorLink);

    const { call, host } = await boot({ homeDir, archiveDir, usedSkills: { "active-skill": 12 } });
    const scanned = await call("runScan", {});

    expect(scanned.lastSummary).toMatchObject({ scanned: 4, used: 1, unused: 2, duplicates: 0 });
    expect(scanned.proposals.map((p) => p.skillName).sort()).toEqual(["hermes-dead", "old-unused"]);

    // Even a saved or late proposal for that folder is refused at archive time.
    const synced = { ...scanned.proposals[0]!, path: join(homeDir, ".claude/skills/synced") };
    await expect(archiveProposal({ proposal: synced, homeDir, archiveRoot: archiveDir, now: NOW })).rejects.toThrow(/synced/);
    expect(await exists(join(agentsRoot, "synced/uuid_1/dup"))).toBe(true);
    // ...also while synced/ is missing, so Claude recreating it mid-archive can't slip past the guard.
    await rm(join(agentsRoot, "synced"), { recursive: true });
    await expect(archiveProposal({ proposal: synced, homeDir, archiveRoot: archiveDir, now: NOW })).rejects.toThrow(/Refused to archive Claude/);

    // Default mode is propose: nothing touched on disk yet.
    expect(await exists(oldDir)).toBe(true);
    expect(await exists(cursorLink)).toBe(true);

    // Approve archiving old-unused -> directory and per-skill symlink removed.
    const oldProp = scanned.proposals.find((p) => p.skillName === "old-unused")!;
    const afterArchive = await call("applyProposal", { id: oldProp.id });
    expect(await exists(oldDir)).toBe(false);
    expect(await exists(cursorLink)).toBe(false);
    expect(afterArchive.history).toHaveLength(1);

    // 1-click Restore brings back both the skill folder and its symlink.
    const entryId = afterArchive.history[0]!.id;
    const afterRestore = await call("restoreEntry", { id: entryId });
    expect(await exists(oldDir)).toBe(true);
    expect(await exists(cursorLink)).toBe(true);
    expect(afterRestore.history[0]!.restoredAt).toBe(NOW);

    // CLI dismiss drops the proposal and keeps it out of the next scan.
    const hermesId = scanned.proposals.find((p) => p.skillName === "hermes-dead")!.id;
    expect((await host.harness.runCli(["dismiss", hermesId])).exitCode).toBe(0);
    expect((await call("runScan", {})).proposals.map((p) => p.skillName)).toEqual(["old-unused"]);
  });

  it("supports hybrid mode (auto-archive dead, ask to rewrite) and autonomous rewrite + restore", async () => {
    const { homeDir, archiveDir } = await makeTempHome();
    const agentsRoot = join(homeDir, ".agents/skills");
    const deadDir = await createSkill(agentsRoot, "dead-skill", "---\nname: dead-skill\n---\nDead\n", 100);
    const bloatedOriginal = `---\nname: bloated\n---\n${Array.from({ length: 220 }, (_, i) => `Line ${i}`).join("\n")}\n`;
    const bloatedDir = await createSkill(agentsRoot, "bloated", bloatedOriginal, 100);
    const shortRewritten = `---\nname: bloated\n---\n${Array.from({ length: 40 }, (_, i) => `Tight ${i}`).join("\n")}\n`;

    const { call } = await boot({
      homeDir,
      archiveDir,
      usedSkills: { bloated: 25 },
      completeAi: async () => ({ shouldRewrite: true, reason: "Cut verbose filler", rewrittenMarkdown: shortRewritten }),
    });

    await call("updateConfig", {
      mode: "hybrid",
      unusedDays: 90,
      rewriteBloated: true,
      includeThirdParty: false,
      schedule: "weekly",
      notifyThread: true,
    });

    const hybrid = await call("runScan", {});
    // Dead skill auto-archived; bloated rewrite held for approval.
    expect(await exists(deadDir)).toBe(false);
    expect(hybrid.proposals).toHaveLength(1);
    expect(hybrid.proposals[0]!.kind).toBe("rewrite-bloated");
    expect(await readFile(join(bloatedDir, "SKILL.md"), "utf8")).toBe(bloatedOriginal);

    // Apply rewrite and verify Restore recovers exact original SKILL.md.
    const applied = await call("applyProposal", { id: hybrid.proposals[0]!.id });
    expect(await readFile(join(bloatedDir, "SKILL.md"), "utf8")).toBe(shortRewritten);

    const rewriteHist = applied.history.find((h) => h.kind === "rewritten")!;
    await call("restoreEntry", { id: rewriteHist.id });
    expect(await readFile(join(bloatedDir, "SKILL.md"), "utf8")).toBe(bloatedOriginal);
  });

  it("rejects weak rewrites (<20% reduction) and respects includeThirdParty=false", async () => {
    const { homeDir, archiveDir } = await makeTempHome();
    await createSkill(join(homeDir, ".hermes/skills"), "cat/h1", "---\nname: h1\n---\nDead\n", 120);
    const big = `---\nname: big\n---\n${Array.from({ length: 220 }, (_, i) => `L${i}`).join("\n")}\n`;
    await createSkill(join(homeDir, ".agents/skills"), "big", big, 100);

    const { call } = await boot({
      homeDir,
      archiveDir,
      usedSkills: { big: 5 },
      // Only 5% shorter -> must be dropped.
      completeAi: async () => ({
        shouldRewrite: true,
        reason: "Minor tweak",
        rewrittenMarkdown: `---\nname: big\n---\n${Array.from({ length: 210 }, (_, i) => `L${i}`).join("\n")}\n`,
      }),
    });

    await call("updateConfig", {
      mode: "propose",
      unusedDays: 90,
      rewriteBloated: true,
      includeThirdParty: false,
      schedule: "manual",
      notifyThread: false,
    });

    const res = await call("runScan", {});
    expect(res.proposals).toHaveLength(0);
    expect(res.lastSummary?.scanned).toBe(1);
  });

  it("opens one review thread on scheduled findings and supports CLI commands", async () => {
    const { homeDir, archiveDir } = await makeTempHome();
    await createSkill(join(homeDir, ".agents/skills"), "stale-skill", "---\nname: stale-skill\n---\nStale\n", 120);

    const { host, spawned } = await boot({ homeDir, archiveDir });
    await host.harness.runSchedule("cleanup-daily");
    expect(spawned).toHaveLength(1);

    // Running schedule again immediately within the same week is a no-op.
    await host.harness.runSchedule("cleanup-daily");
    expect(spawned).toHaveLength(1);

    const status = await host.harness.runCli(["status"]);
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toContain("stale-skill");
  });
});
