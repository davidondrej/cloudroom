import { describe, expect, it } from "vitest";
import { promptPayload } from "../../src/services/cloudroom/protocol.js";

describe("Cloud plugin mentions", () => {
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

  it("still rejects visible remote images", () => {
    expect(() => promptPayload([{ type: "text", text: "hi", mentions: [] }, { type: "image", url: "https://example.com/b.png" }], "codex", true, 64 * 1024)).toThrow("uploaded files");
  });
});
