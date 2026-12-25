import type { PromptInput } from "@cloudroom/domain";
import { afterEach, describe, expect, it } from "vitest";
import { promptPayload } from "../../src/services/cloudroom/protocol.js";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import { withPluginContext } from "../../src/services/plugins/plugin-mentions.js";

describe("Cloud plugin mentions", () => {
  afterEach(() => setPluginAgentContributions(undefined));

  it("keeps the plugin chip in content and sends agent-only image URLs as text notes", () => {
    const payload = promptPayload([
      { type: "text", text: "look at @Board", mentions: [{ resource: { kind: "plugin", pluginId: "boards", itemId: "b1", label: "Board" }, start: 8, end: 14 }] },
      { type: "text", text: "Context for @Board", mentions: [], visibility: "agent-only" },
      { type: "image", url: "https://example.com/b.png", visibility: "agent-only" },
    ], "codex", false, 64 * 1024);
    expect(payload.attachments).toEqual([]);
    expect(payload.text).toContain("[Attached image URL: https://example.com/b.png]");
    expect(payload.content[0]).toMatchObject({ mentions: [{ resource: { kind: "plugin", itemId: "b1" } }] });
    expect(payload.content[2]).toEqual({ type: "text", text: "[Attached image URL: https://example.com/b.png]", mentions: [], visibility: "agent-only" });
  });

  it("sends Cloudroom's /swarm chip as typed text, and still refuses the user's own command chip", () => {
    const swarm = (origin: string) => promptPayload([{ type: "text", text: "/swarm fix it", mentions: [{ start: 0, end: 6, resource: { kind: "command", trigger: "/", name: "swarm", source: "command", origin, label: "swarm", argumentHint: "<task>" } }] }] as never, "codex", false, 64 * 1024);
    expect(swarm("builtin").text).toBe("/swarm fix it");
    expect(() => swarm("project")).toThrow("Cloud supports");
  });

  it("prepends Swarm rules in Cloud for intentional commands, never for quotes, code, or replies", async () => {
    setPluginAgentContributions({
      resolveMention: async ({ pluginId, itemId }: { pluginId: string; itemId: string }) =>
        pluginId === "swarm" && itemId === "command:swarm"
          ? { ok: true, context: "You lead a swarm.", images: [] }
          : { ok: false, error: "off" },
    } as never);
    const prepare = async (input: PromptInput[]) =>
      promptPayload(await withPluginContext(input), "claude-code", false, 64 * 1024);

    for (const ignored of [
      'Explain "run /swarm now"',
      "Explain `run /swarm now`",
      "```\n/swarm fix it\n```",
      "> /swarm fix it\nWhy did that fail?",
      '<context message="#12">\n/swarm fix it\n</context>\nWhy did that fail?',
    ]) {
      const payload = await prepare([{ type: "text", text: ignored, mentions: [] }]);
      expect(payload.text).toBe(ignored);
      expect(payload.content).toHaveLength(1);
    }

    for (const intentional of [
      "/swarm fix it",
      "run /swarm fix it",
      '<context message="#12">\nold\n</context>\nrun /swarm fix it',
    ]) {
      const payload = await prepare([{ type: "text", text: intentional, mentions: [] }]);
      expect(payload.text).toContain("You lead a swarm.");
      expect(payload.content[0]).toMatchObject({ visibility: "agent-only" });
    }

    const chipped = await prepare([
      {
        type: "text",
        text: "run /swarm fix it",
        mentions: [{ start: 4, end: 10, resource: { kind: "command", trigger: "/", name: "swarm", source: "command", origin: "builtin", label: "swarm", argumentHint: "<task>" } }],
      } as PromptInput,
    ]);
    expect(chipped.text).toContain("You lead a swarm.");
    expect(chipped.text).toContain("run /swarm fix it");
  });

  it("still rejects visible remote images", () => {
    expect(() => promptPayload([{ type: "text", text: "hi", mentions: [] }, { type: "image", url: "https://example.com/b.png" }], "codex", true, 64 * 1024)).toThrow("uploaded files");
  });
});
