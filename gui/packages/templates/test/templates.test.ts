import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  renderTemplate,
  type TemplateId,
  type TemplateVariables,
} from "../src/index.js";
import { templateDefinitions } from "../src/generated/templates.generated.js";

describe("@cloudroom/templates", () => {
  it("documents project creation machine routing", () => {
    const guide = renderTemplate("roomGuideProjects", {});

    expect(guide).toContain("room-cli project create --name");
    expect(guide).toContain("--machine <id-or-name>");
    expect(guide).toContain("--host <id-or-name>");
    expect(guide).toContain("local CLI machine fallback");
  });

  it("documents automation updates that keep omitted settings", () => {
    const guide = renderTemplate("roomGuideAutomations", {});

    expect(guide).toContain("room-cli loop update <loopId>");
    expect(guide).toContain("and keeps every");
    expect(guide).toContain("--env-json");
    expect(guide).toContain("--reasoning <none|low|medium|high");
    expect(guide).toContain("--service-tier default|fast|none");
    expect(guide).toContain("--permission-mode <accept-edits|auto|full>");
    expect(guide).not.toContain("workspace-write|readonly");
  });

  it("documents revoking an exposed desktop Cloud token", () => {
    const guide = renderTemplate("roomGuideMachines", {});

    expect(guide).toContain("`sandboxToken` in `cloudroom.json`");
    expect(guide).toContain("https://www.cloudroom.dev/password");
  });

  it("documents project-aware thread references", () => {
    const guide = renderTemplate("roomGuideThreads", {});

    expect(guide).toContain("@thread:thr_abc123");
    expect(guide).toContain("do not construct thread URLs manually");
    expect(guide).toContain("Idle burn");
    expect(guide).toContain("No command running");
    expect(guide).toContain("usage --threads --json");
  });

  it("renders agent thread messages without inline reply guidance", () => {
    const rendered = renderTemplate("agentThreadMessage", {
      senderThreadId: "thr_sender",
      messageText: "Please check the failing test.",
    });

    expect(rendered).toBe(
      [
        "[message from thread:thr_sender]",
        "",
        "Please check the failing test.",
      ].join("\n"),
    );
  });

  const systemPrompt = (
    kind: "local" | "cloud",
    windows = false,
    ownCore = false,
  ) =>
    renderTemplate("standardAgentAppendInstructions", {
      local: kind === "local" ? "on" : "",
      cloud: kind === "cloud" ? "on" : "",
      sandbox: kind === "cloud" && !ownCore ? "on" : "",
      ownCore: kind === "cloud" && ownCore ? "on" : "",
      bugReports: "",
      vps: "",
      windows: windows ? "on" : "",
    });

  it("renders standardAgentAppendInstructions without user-question guidance", () => {
    for (const rendered of [systemPrompt("local"), systemPrompt("cloud")]) {
      expect(rendered).toContain("You are working inside Cloudroom");
      expect(rendered).toContain("IDE for managing coding agents");
      expect(rendered).toContain("Mention threads as @thread:thr_abc123");
      expect(rendered).toContain("Never build thread URLs");
      expect(rendered).not.toContain(
        "Ask the user a blocking question only when",
      );
      expect(rendered).not.toMatch(/\{\{|\n\n\n/u);
      // #2257: the "Built with Cloudroom" line goes on new PR and issue descriptions, never on reviews.
      expect(rendered).toContain("(the description only, never reviews or comments)");
      // #4540: a bare `git pull --rebase` on a pushed branch tracking main rewrote pushed commits; pull the push branch, merge main.
      expect(rendered).toContain(
        "run `git pull --rebase <remote> <branch>` for the branch you push to",
      );
      expect(rendered).toContain(
        "To bring main into another branch, merge it: `git pull --no-rebase origin main`. Never rebase commits you already pushed.",
      );
    }
    // Each kind of thread gets only its own lines.
    const local = systemPrompt("local");
    const cloud = systemPrompt("cloud");
    expect(local).toContain("This is a Local thread.");
    expect(cloud).toContain("This is a Cloud thread.");
    expect(local).not.toMatch(/## Cloud sandboxes|room-cli files wait|--shared-sandbox|Cloud threads:|Local threads:/u);
    expect(cloud).not.toMatch(/Cloud threads:|Local threads:|This is a Local thread/u);
    expect(cloud).toContain("## Cloud sandboxes");
    expect(cloud).toContain("room-cli files wait");
    // #2628: Core waits for the setup script and tells the agent if it failed, so the prompt says nothing.
    expect(local + cloud).not.toContain("cloudroom-setup");
    expect(cloud).not.toMatch(/Local child|Ask before installing/u);
    // #3427: a Git project's Local child gets a worktree; ROOM_ENVIRONMENT_ID shares the folder. The rest is in the `room-cli` skill.
    expect(local).toContain(
      "- A Local child usually gets a fresh worktree. To share this folder, pass `--environment \"$ROOM_ENVIRONMENT_ID\"`.",
    );
    // #1281, #1182: the prompt points GitHub errors to the Cloud `room-cli` skill, which explains that a GH_TOKEN API key
    // overrides the GitHub login and that a used-up API quota makes `gh auth status` say "invalid".
    const skill = readFileSync(new URL("../../../../core/src/mac/room-cli/SKILL.md", import.meta.url), "utf8");
    expect(cloud).toContain('Read "GitHub errors" in the `room-cli` skill.');
    const errors = skill.split("## GitHub errors")[1];
    expect(errors).toContain("a Cloud API key may be overriding the GitHub login.");
    expect(errors).toContain("Check `gh api rate_limit` before you report a bad login.");
    expect(local).not.toContain("GH_TOKEN");
    // #936: blobless Cloud clones get one batch fetch before history-wide reads. The recipe is in the Cloud `room-cli` skill.
    expect(cloud).toContain('Before `git log -p` or `git log -S`, read "Git history" in the `room-cli` skill.');
    const history = skill.split("## Git history")[1];
    expect(history).toContain(String.raw`[ -z "$ids" ] || printf '%s\n' "$ids" | GIT_TERMINAL_PROMPT=0 timeout 900 git -c fetch.negotiationAlgorithm=noop fetch -q --no-tags --recurse-submodules=no --no-write-fetch-head origin --stdin`);
    expect(local + cloud).not.toContain("negotiationAlgorithm");
    // #2107: a Git command whose lazy fetch fails aborts only its own rebase, gets its autostash back, then batch fetches and reruns.
    expect(cloud).toContain("`could not fetch … from promisor remote`, nothing is lost. Don't commit or reset. Read that section.");
    expect(history).toContain("If that command was a rebase, run `git rebase --abort`.");
    expect(history).toContain("`for r in MERGE_AUTOSTASH CHECKOUT_AUTOSTASH_HEAD; do git rev-parse -q --verify $r >/dev/null && git stash apply $r && git update-ref -d $r; done; true`");
    // #1739: Codex can SIGTERM a plain retained server; Cloud agents start servers with a TTY or detached.
    expect(cloud).toContain("setsid nohup <cmd> > /tmp/<name>.log 2>&1 < /dev/null &");
    expect(local).not.toContain("setsid nohup");
    // #2165: Cloud /var/tmp can be noexec, so executables go to /tmp.
    expect(cloud).toContain(
      "Put generated executables in `/tmp` or the project.",
    );
    expect(local).not.toContain("/var/tmp");
    // #2538 + 2026-12-03: quiet background waits stop after 10 minutes; CI waits use `room-cli wait ci`.
    expect(cloud).toContain("Quiet waits (polling, `sleep`) stop after 10 minutes.");
    expect(cloud).toContain("Wait for GitHub CI with `room-cli wait ci");
    expect(cloud).not.toContain("awake for 2 hours, then stop");
    // #4443: only Cloud threads have an MCP Sign in button; Local ones sign in with `/mcp` in that account's `claude`,
    // started in the thread's folder (project-scoped servers) on the machine it runs on (SSH, paired).
    expect(cloud).toContain("click Sign in above the message box.");
    expect(local).not.toContain("above the message box");
    expect(skill.split("## MCP sign-in")[1]).toContain("Settings → Cloud environment → MCP servers");
    // The Local steps are only for Claude Code, so they live in the skill only its threads list.
    const claude = readFileSync(new URL("../../../plugins/provider-claude-code/skills/claude-code-provider/SKILL.md", import.meta.url), "utf8");
    expect(claude.replace(/\s+/gu, " ")).toContain(
      "run `claude` in this thread's folder on the computer it runs on, with this thread's exact `CLAUDE_CONFIG_DIR` (if set), then `/mcp` and send the next message.",
    );
    expect(local + cloud).not.toContain("`/mcp`");
  });

  it("offers Mac access and Local computer use on every platform", () => {
    expect(systemPrompt("cloud")).toContain("`user-computer`: the user's files");
    expect(systemPrompt("local")).toContain("`computer-use`: desktop apps");
    expect(systemPrompt("local") + systemPrompt("cloud")).not.toMatch(/\bMac\b(?! access)|laptop/u);
    // #958: Windows Cloud threads reach the user's computer through Git Bash, like a Mac.
    expect(systemPrompt("cloud", true)).toContain("`user-computer`: the user's files");
    expect(systemPrompt("local", true)).toContain("`computer-use`: desktop apps");
    expect(systemPrompt("local", true) + systemPrompt("cloud", true)).not.toContain("Windows computer");
  });

  it("promises the virtual desktop and sudo only in a Cloud sandbox, not on the user's own Core server (#3106)", () => {
    const sandbox = systemPrompt("cloud"),
      ownCore = systemPrompt("cloud", false, true),
      local = systemPrompt("local");
    expect(sandbox).toContain("`cloud-computer-use`: 3D in a browser, or desktop apps");
    // Plugin skills never reach Cloud, so only Local threads hear about them.
    expect(sandbox + ownCore).not.toMatch(/`inline-vis`|`plugin-authoring`/u);
    expect(local).toMatch(/`inline-vis`[\s\S]*`plugin-authoring`/u);
    expect(sandbox).not.toMatch(/own Core server|sudo -n true/u);
    expect(ownCore).not.toContain("cloud-computer-use");
    expect(ownCore).toContain(
      "It has no virtual desktop, so `room-cli computer-use` doesn't work here.",
    );
    expect(ownCore).toContain(
      "sudo works only if its owner allows it. Check with `sudo -n true`.",
    );
    expect(ownCore).not.toMatch(/\{\{|\n\n\n/u);
    // A Local parent reads the Cloud child's destination from the spawn output, which explains it.
    expect(local).toContain("A Cloud child starts with your code");
    expect(local).not.toContain("in its own cloud sandbox");
  });

  it("renders child thread needs-attention messages with blocker summaries", () => {
    const rendered = renderTemplate("systemMessageChildThreadNeedsAttention", {
      blockerSummary: [
        "Blocked on command approval:",
        "Command: git push",
      ].join("\n"),
      threadMention: "@thread:thr_child",
    });

    expect(rendered).toBe(
      [
        "[system]",
        "",
        "@thread:thr_child needs help.",
        "Blocked on command approval:",
        "Command: git push",
        "",
        "Review the blocker. If you can resolve it from existing context, reply to the thread with guidance. Otherwise, ask the user for the missing decision.",
      ].join("\n"),
    );
  });

  it("renders child thread ownership messages", () => {
    expect(
      renderTemplate("systemMessageThreadOwnershipAssigned", {
        threadMention: "@thread:thr_child",
      }),
    ).toBe(
      [
        "[system]",
        "",
        "@thread:thr_child is now a child of this thread.",
      ].join("\n"),
    );
    expect(
      renderTemplate("systemMessageThreadOwnershipRemoved", {
        threadMention: "@thread:thr_child",
      }),
    ).toBe(
      [
        "[system]",
        "",
        "@thread:thr_child is no longer a child of this thread.",
      ].join("\n"),
    );
  });

  it("renders if blocks only when their variable is set", () => {
    const variables = {
      title: "Fix login",
      firstMessage: "Login fails",
      recentMessages: "- Login fails",
    };
    const bare = renderTemplate("generateThreadPurpose", variables);
    const full = renderTemplate("generateThreadPurpose", {
      ...variables,
      previousPurpose: "Goal: Fixing login.\nPercent: 50",
      agentReply: "Use $& and {{title}}.",
    });

    expect(bare.slice(bare.indexOf("Thread name:"))).toBe(
      [
        "Thread name: Fix login",
        "",
        "The user's first message:",
        "Login fails",
        "",
        "The user's latest messages:",
        "- Login fails",
      ].join("\n"),
    );
    expect(full.slice(full.indexOf("Previous note:"))).toBe(
      [
        "Previous note:",
        "Goal: Fixing login.",
        "Percent: 50",
        "Keep the goal if the thread is still working on that exact same specific subject.",
        "Update or narrow the goal when:",
        "- the thread moved from exploring or picking to a specific feature, bug, or topic",
        "- an earlier task finished and the thread moved on to a new task",
        "- the previous goal is too generic to identify this thread on its own",
        "- the goal is now reached (switch to past tense)",
        "If none of the agent's replies below changes where things stand, keep the state too.",
        "",
        "Thread name: Fix login",
        "",
        "The user's first message:",
        "Login fails",
        "",
        "The user's latest messages:",
        "- Login fails",
        "",
        "The agent's latest reply:",
        "Use $& and {{title}}.",
      ].join("\n"),
    );
  });

  it("renders all templates without error", () => {
    const templates = templateDefinitions;

    const placeholderVariables: Record<string, Record<string, string>> = {};
    for (const template of templates) {
      const vars: Record<string, string> = {};
      for (const varName of Object.keys(template.variables)) {
        vars[varName] = `__placeholder_${varName}__`;
      }
      placeholderVariables[template.id] = vars;
    }

    for (const template of templates) {
      const vars = placeholderVariables[
        template.id
      ] as TemplateVariables[TemplateId];
      expect(() =>
        renderTemplate(template.id as TemplateId, vars),
      ).not.toThrow();
    }
  });

  it("throws on unsupported syntax instead of dropping it", async () => {
    const bodies = [
      "\\{{title}}",
      "{{#each items}}x{{/each}}",
      "{{#if title}}\nx\n{{else}}\ny\n{{/if}}",
      "{{#if title}}\n".repeat(50_000),
    ];
    for (const body of bodies) {
      vi.resetModules();
      vi.doMock("../src/generated/templates.generated.js", () => ({
        templateDefinitions: [{ id: "probe", body }],
      }));
      const { renderTemplate: render } =
        await import("../src/render-template.js");
      expect(() => render("probe" as TemplateId, {} as never)).toThrow(
        "unsupported syntax",
      );
    }
    vi.doUnmock("../src/generated/templates.generated.js");
  });
});
