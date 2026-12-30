import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createSkillCleanupPlugin, skillCleanupRpcContract } from "./server.js";
import type { AiCompleteFn } from "./src/rewriter.js";
import { applyRewriteProposal, archiveProposal, restoreHistoryEntry } from "./src/scanner.js";
import type { CleanupState, HistoryEntry, Proposal } from "./src/types.js";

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
  it.each([true, false])("protects linked SKILL.md targets with includeThirdParty=%s", async (includeThirdParty) => {
    const { homeDir, archiveDir } = await makeTempHome();
    const root = join(homeDir, ".agents/skills");
    const parent = await createSkill(root, "parent", "Parent", 120);
    await createSkill(parent, "nested", "Shared", 120);
    const dirParent = await createSkill(root, "dir-parent", "DirParent", 120);
    await createSkill(dirParent, "sub", "SubShared", 120);
    const unused = await createSkill(root, "unused", "Unused", 120);
    const { call } = await boot({ homeDir, archiveDir, usedSkills: { child: 1 } });
    await call("updateConfig", { includeThirdParty });
    const before = await call("runScan", {});
    expect(before.proposals.map((p) => p.skillName)).toEqual(["dir-parent", "parent", "unused"]);

    const middle = join(root, "middle");
    await mkdir(middle);
    await symlink("../parent/nested/SKILL.md", join(middle, "SKILL.md"));
    const child = join(homeDir, ".claude/skills/child");
    await mkdir(child, { recursive: true });
    await symlink("../../../.agents/skills/middle/SKILL.md", join(child, "SKILL.md"));
    await symlink(join(dirParent, "sub"), join(homeDir, ".claude/skills/sub-link"));
    await expect(call("applyProposal", { id: before.proposals[1]!.id })).rejects.toThrow(/Another skill/);
    await expect(call("applyProposal", { id: before.proposals[0]!.id })).rejects.toThrow(/Another skill/);
    await call("applyAll", {});
    expect(await exists(unused)).toBe(false);
    expect(await readFile(join(child, "SKILL.md"), "utf8")).toBe("Shared");
    expect(await readFile(join(homeDir, ".claude/skills/sub-link/SKILL.md"), "utf8")).toBe("SubShared");
    const after = await call("runScan", {});
    expect(after.proposals).toEqual([]);
    expect(after.lastSummary?.scanned).toBe(includeThirdParty ? 4 : 3);
  });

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

  it("refuses to rewrite a skill file whose symlink leaves global roots", async () => {
    const { homeDir } = await makeTempHome();
    const skillDir = join(homeDir, ".agents/skills/linked");
    const outsidePath = join(homeDir, "../outside-skill.md");
    const originalContent = "outside original\n";
    await mkdir(skillDir, { recursive: true });
    await writeFile(outsidePath, originalContent);
    await symlink(outsidePath, join(skillDir, "SKILL.md"));

    const proposal: Proposal = {
      id: "rewrite_linked",
      kind: "rewrite-bloated",
      skillName: "linked",
      sourceRoot: "~/.agents/skills",
      path: join(skillDir, "SKILL.md"),
      symlinks: [],
      reason: "fuzz regression",
      createdAt: NOW,
      originalContent,
      rewrittenContent: "rewritten\n",
    };

    await expect(applyRewriteProposal({ proposal, homeDir, now: NOW })).rejects.toThrow(/outside global skill roots/);
    expect(await readFile(outsidePath, "utf8")).toBe(originalContent);
  });

  it("follows a link before a later .. when checking a path", async () => {
    const { homeDir } = await makeTempHome();
    const outsideNested = join(homeDir, "../outside/nested");
    const secret = join(homeDir, "../outside/secret.md");
    await mkdir(outsideNested, { recursive: true });
    await writeFile(secret, "secret\n");
    await mkdir(join(homeDir, ".agents/skills"), { recursive: true });
    await symlink(outsideNested, join(homeDir, ".agents/skills/escape"));
    const restore = (originalPath: string) => {
      const entry: HistoryEntry = {
        id: "hist_escape",
        kind: "rewritten",
        skillName: "escape",
        originalPath,
        symlinks: [],
        originalContent: "pwned\n",
        reason: "fuzz regression",
        appliedAt: NOW,
        restoredAt: null,
      };
      return restoreHistoryEntry({ entry, homeDir });
    };

    // An existing outside file reached through "<link>/..".
    await expect(restore(`${homeDir}/.agents/skills/escape/../secret.md`)).rejects.toThrow(/outside global skill roots/);
    expect(await readFile(secret, "utf8")).toBe("secret\n");

    // A dangling link whose target goes through "<link>/..".
    await mkdir(join(homeDir, ".agents/skills/linked"), { recursive: true });
    await symlink("../escape/../created-outside.md", join(homeDir, ".agents/skills/linked/SKILL.md"));
    await expect(restore(join(homeDir, ".agents/skills/linked/SKILL.md"))).rejects.toThrow(/outside global skill roots/);
    expect(await exists(join(homeDir, "../outside/created-outside.md"))).toBe(false);

    // A missing folder, then ".." back into an existing outside link.
    await expect(restore(`${homeDir}/.agents/skills/missing/../escape/../secret.md`)).rejects.toThrow(/outside global skill roots/);
    await expect(restore(`${homeDir}/.agents/skills/missing/../escape/new.md`)).rejects.toThrow(/outside global skill roots/);
    expect(await readFile(secret, "utf8")).toBe("secret\n");
    expect(await exists(join(outsideNested, "new.md"))).toBe(false);

    // A link loop fails closed.
    await symlink("loop-b", join(homeDir, ".agents/skills/loop-a"));
    await symlink("loop-a", join(homeDir, ".agents/skills/loop-b"));
    await expect(restore(join(homeDir, ".agents/skills/loop-a/SKILL.md"))).rejects.toThrow(/Too many symlinks/);

    // A deep missing path below an outside link.
    const deep = join(homeDir, ".agents/skills/escape", ...Array.from({ length: 45 }, (_, i) => `d${i}`), "SKILL.md");
    await expect(restore(deep)).rejects.toThrow(/outside global skill roots/);
    expect(await exists(join(outsideNested, "d0"))).toBe(false);
  });

  it("rewrites a skill file linked from one global root into another", async () => {
    const { homeDir } = await makeTempHome();
    const targetDir = join(homeDir, ".agents/skills/shared");
    const linkDir = join(homeDir, ".claude/skills/shared");
    const originalContent = "shared original\n";
    await mkdir(targetDir, { recursive: true });
    await mkdir(linkDir, { recursive: true });
    await writeFile(join(targetDir, "SKILL.md"), originalContent);
    await symlink(join(targetDir, "SKILL.md"), join(linkDir, "SKILL.md"));

    const proposal: Proposal = {
      id: "rewrite_shared",
      kind: "rewrite-bloated",
      skillName: "shared",
      sourceRoot: "~/.claude/skills",
      path: join(linkDir, "SKILL.md"),
      symlinks: [],
      reason: "cross-root link",
      createdAt: NOW,
      originalContent,
      rewrittenContent: "rewritten\n",
    };

    await applyRewriteProposal({ proposal, homeDir, now: NOW });
    expect(await readFile(join(targetDir, "SKILL.md"), "utf8")).toBe("rewritten\n");
  });

  it("archives a canonical proposal path under an aliased global root", async () => {
    const { homeDir, archiveDir } = await makeTempHome();
    const realRoot = join(homeDir, "../storage/skills");
    const oldDir = await createSkill(realRoot, "old-unused", "Old skill\n", 120);
    await mkdir(join(homeDir, ".agents"), { recursive: true });
    await symlink(realRoot, join(homeDir, ".agents/skills"));

    const { call } = await boot({ homeDir, archiveDir });
    const scanned = await call("runScan", {});
    expect(scanned.proposals[0]?.path).toBe(await realpath(oldDir));
    await call("applyProposal", { id: scanned.proposals[0]!.id });
    expect(await exists(oldDir)).toBe(false);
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
