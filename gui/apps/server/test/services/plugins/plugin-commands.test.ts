import type { PromptInput } from "@cloudroom/domain";
import { afterEach, describe, expect, it } from "vitest";
import { setPluginAgentContributions } from "../../../src/services/plugins/plugin-agent-contributions.js";
import {
  asksForExperiment,
  resolvePluginCommandInputs,
} from "../../../src/services/plugins/plugin-mentions.js";
import { getLeadingAgentOnlyInput } from "../../../src/services/threads/deferred-first-turn-context.js";
import { appendPluginMentionContext } from "../../../src/services/threads/thread-send.js";

const RULES = "You lead a swarm.";
const chip = (over: Record<string, unknown> = {}): PromptInput => ({
  type: "text",
  text: "/swarm fix the tests",
  mentions: [
    {
      start: 0,
      end: 6,
      resource: {
        kind: "command",
        trigger: "/",
        name: "swarm",
        source: "command",
        origin: "builtin",
        label: "swarm",
        argumentHint: "<task>",
        ...over,
      },
    },
  ],
} as PromptInput);
const plugin = (on: boolean) =>
  setPluginAgentContributions({
    resolveMention: async ({ pluginId, itemId }: { pluginId: string; itemId: string }) =>
      on && pluginId === "swarm" && itemId === "command:swarm"
        ? { ok: true, context: RULES, images: [] }
        : { ok: false, error: "off" },
  } as never);

describe("resolvePluginCommandInputs", () => {
  afterEach(() => setPluginAgentContributions(undefined));

  it("puts the Swarm plugin's rules in a hidden part, once", async () => {
    plugin(true);
    const text = `[Cloudroom] The user sent /swarm. Rules for this message:\n\n${RULES}`;
    const rules = { type: "text", text, mentions: [], visibility: "agent-only" };
    expect(await resolvePluginCommandInputs([chip()])).toEqual([rules]);
    expect(await resolvePluginCommandInputs([chip({ harness: "cloudroom" })])).toEqual([rules]);
    // Typed by hand: intentional start, mid-sentence, contractions, and text after a reply.
    const typed = (text: string): PromptInput => ({ type: "text", text, mentions: [] });
    for (const intentional of [
      "/swarm fix the tests",
      "run /swarm now",
      "run /swarm",
      "don't skip /swarm fix it",
      '<context message="#12">\nold text\n</context>\nrun /swarm fix it',
      "```\ncode\n```\nrun /swarm fix it",
    ]) {
      const prepared = await appendPluginMentionContext({ input: [typed(intentional)] });
      expect(prepared.input[0]).toEqual(rules);
    }
    // Ignored: suffixes, paths, quotes, inline/fenced code, blockquotes, and reply context.
    for (const ignored of [
      "/swarms",
      "gui/plugins/swarm/rules.ts",
      'Explain "run /swarm now"',
      "Explain 'run /swarm now'",
      "Explain \u201crun /swarm now\u201d",
      "Explain `run /swarm now`",
      "```\n/swarm fix it\n```",
      "~~~\nrun /swarm now\n~~~",
      "> /swarm fix it\nWhy did that fail?",
      '<context message="#12">\n/swarm fix it\n</context>\nWhy did that fail?',
    ]) {
      const prepared = await appendPluginMentionContext({ input: [typed(ignored)] });
      expect(prepared.input).toEqual([typed(ignored)]);
    }
    // A retry already carries them. A failed message never hands them to the next one.
    expect(await resolvePluginCommandInputs([rules as PromptInput, chip()])).toEqual([]);
    const seed: PromptInput = { type: "text", text: "seed", mentions: [], visibility: "agent-only" };
    expect(getLeadingAgentOnlyInput([seed, rules as PromptInput, chip()])).toEqual([seed]);
  });

  it("leaves a skill, the user's own command, Antigravity's, and a message sent with the plugin off as typed", async () => {
    plugin(true);
    expect(await resolvePluginCommandInputs([chip({ source: "skill", origin: "user" })])).toEqual([]);
    expect(await resolvePluginCommandInputs([chip({ origin: "project" })])).toEqual([]);
    expect(await resolvePluginCommandInputs([chip({ harness: "acp-antigravity" })])).toEqual([]);
    plugin(false);
    expect(await resolvePluginCommandInputs([chip()])).toEqual([]);
  });

  it("/experiment locks a new thread by its chip or typed first, and needs no plugin for its rules", async () => {
    const typed = (text: string): PromptInput => ({ type: "text", text, mentions: [] });
    const picked = chip({ name: "experiment", label: "experiment" });
    expect(asksForExperiment([picked])).toBe(true);
    expect(asksForExperiment([typed(" /experiment try SQLite")])).toBe(true);
    // The user's own command of that name, a message about the command, and hidden text.
    for (const input of [
      chip({ name: "experiment", label: "experiment", origin: "user" }),
      typed("explain /experiment"),
      typed("/experiments"),
      { ...typed("/experiment x"), visibility: "agent-only" } as PromptInput,
    ]) {
      expect(asksForExperiment([input])).toBe(false);
    }
    expect(await resolvePluginCommandInputs([picked])).toMatchObject([
      { visibility: "agent-only", text: expect.stringContaining("room-cli thread spawn --experiment") },
    ]);
  });
});
