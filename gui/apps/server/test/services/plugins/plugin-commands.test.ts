import type { PromptInput } from "@cloudroom/domain";
import { afterEach, describe, expect, it } from "vitest";
import { setPluginAgentContributions } from "../../../src/services/plugins/plugin-agent-contributions.js";
import { resolvePluginCommandInputs } from "../../../src/services/plugins/plugin-mentions.js";
import { getLeadingAgentOnlyInput } from "../../../src/services/threads/deferred-first-turn-context.js";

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
    // Typed by hand, with no chip (start or mid-sentence). Paths and quoted/backticked text stay plain.
    const typed = (text: string): PromptInput => ({ type: "text", text, mentions: [] });
    expect(await resolvePluginCommandInputs([typed("/swarm fix the tests")])).toEqual([rules]);
    expect(await resolvePluginCommandInputs([typed("run /swarm now")])).toEqual([rules]);
    expect(await resolvePluginCommandInputs([typed("run /swarm")])).toEqual([rules]);
    expect(await resolvePluginCommandInputs([typed("/swarms")])).toEqual([]);
    expect(await resolvePluginCommandInputs([typed("gui/plugins/swarm/rules.ts")])).toEqual([]);
    expect(await resolvePluginCommandInputs([typed('rename to "/swarm"')])).toEqual([]);
    expect(await resolvePluginCommandInputs([typed("fix `/swarm` bug")])).toEqual([]);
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
});
