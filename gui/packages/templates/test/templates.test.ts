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

  it("documents manual machine setup without advertising unavailable DigitalOcean commands", () => {
    const guide = renderTemplate("roomGuideMachines", {});

    expect(guide).not.toMatch(/room-cli (?:machine create --provider )?digitalocean/);
    expect(guide).toContain("room-cli machine create --provider manual");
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

  // The words of the system prompt change often, so this checks which lines a thread gets, never what they say.
  it("gives each kind of thread only its own lines of the system prompt", () => {
    const source = readFileSync(new URL("../src/templates/standard-agent-append-instructions.md", import.meta.url), "utf8");
    const lines = (flag: string) => [...source.matchAll(new RegExp(`\\{\\{#if ${flag}\\}\\}\\n+([^{\\n].*)`, "gu"))].map((hit) => hit[1]!);
    // A Cloud thread runs in our sandbox, with a virtual desktop, or on the user's own Core server (#3106).
    for (const on of [["local"], ["cloud", "sandbox"], ["cloud", "ownCore"]]) {
      const rendered = renderTemplate("standardAgentAppendInstructions", {
        ...Object.fromEntries(["local", "cloud", "sandbox", "ownCore", "bugReports", "windows", "vps", "director", "uncensored", "free", "timeZone"].map((flag) => [flag, on.includes(flag) ? "on" : ""])),
      } as TemplateVariables["standardAgentAppendInstructions"]);
      expect(rendered).not.toContain("{{");
      for (const flag of ["local", "cloud", "sandbox", "ownCore", "director", "free"])
        if (lines(flag).length) expect(lines(flag).some((line) => rendered.includes(line)), `${flag} lines for ${on.join(" + ")}`).toBe(on.includes(flag));
    }
  });

  it("keeps the recipes the system prompt points to in the skills", () => {
    // #1281, #1182: a GH_TOKEN API key overrides the GitHub login, and a used-up API quota makes `gh auth status` say "invalid".
    const skill = readFileSync(new URL("../../../../core/src/mac/room-cli/SKILL.md", import.meta.url), "utf8");
    const errors = skill.split("## GitHub errors")[1];
    expect(errors).toContain("a Cloud API key may be overriding the GitHub login.");
    expect(errors).toContain("Check `gh api rate_limit` before you report a bad login.");
    // #936: blobless Cloud clones get one batch fetch before history-wide reads.
    const history = skill.split("## Git history")[1];
    expect(history).toContain(String.raw`[ -z "$ids" ] || printf '%s\n' "$ids" | GIT_TERMINAL_PROMPT=0 timeout 900 git -c fetch.negotiationAlgorithm=noop fetch -q --no-tags --recurse-submodules=no --no-write-fetch-head origin --stdin`);
    // #2107: a Git command whose lazy fetch fails aborts only its own rebase, gets its autostash back, then batch fetches and reruns.
    expect(history).toContain("If that command was a rebase, run `git rebase --abort`.");
    expect(history).toContain("`for r in MERGE_AUTOSTASH CHECKOUT_AUTOSTASH_HEAD; do git rev-parse -q --verify $r >/dev/null && git stash apply $r && git update-ref -d $r; done; true`");
    // #4443: only Cloud threads have an MCP Sign in button. Local ones sign in with `/mcp` in that account's `claude`,
    // started in the thread's folder (project-scoped servers) on the machine it runs on (SSH, paired).
    expect(skill.split("## MCP sign-in")[1]).toContain("Settings → Cloud environment → MCP servers");
    const claude = readFileSync(new URL("../../../plugins/provider-claude-code/skills/claude-code-provider/SKILL.md", import.meta.url), "utf8");
    expect(claude.replace(/\s+/gu, " ")).toContain(
      "run `claude` in this thread's folder on the computer it runs on, with this thread's exact `CLAUDE_CONFIG_DIR` (if set), then `/mcp` and send the next message.",
    );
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
