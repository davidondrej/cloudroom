import { expect, it } from "vitest";
import { chooseOffer } from "../../src/services/cloudroom/ghost-chats.js";

const MISSING = { "claude-code": "not_installed", codex: "not_installed", "acp-antigravity": "not_installed", "acp-cursor": "not_installed" };
const CHAT = { harness: "claude-code" as const, id: "1", title: "Fix login", projectId: null, project: "my-app" };

/** What a computer gets offered: "import", the agents to connect, or "nothing". Agents left out aren't installed. */
function offer(agents: Record<string, string>, { chats = false, turn = false, app = "", removed = "" } = {}) {
  const states = Object.entries({ ...MISSING, ...agents }).filter(([id]) => id !== removed).map(([providerId, status]) => ({ providerId, displayName: providerId, status: status as "ready" }));
  const result = chooseOffer({ chats: chats ? [CHAT] : [], states, hasApp: (agent) => agent === app, turn });
  return result?.ask === "connect" ? result.agents.filter((agent) => agent.needs).map((agent) => agent.id) : result?.ask ?? "nothing";
}

// The rules David approved (docs/scopes/ghost-chats.md).
it("offers only what was found on this computer", () => {
  expect(offer({ "claude-code": "ready" })).toBe("nothing");
  expect(offer({ "claude-code": "ready" }, { chats: true })).toBe("import");
  expect(offer({ "claude-code": "ready", codex: "unauthenticated" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready", codex: "expired" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready", codex: "unsupported_version" })).toEqual(["codex"]);
  expect(offer({ "claude-code": "ready" }, { app: "acp-cursor" })).toEqual(["acp-cursor"]);
  expect(offer({ "claude-code": "ready", codex: "unknown" })).toBe("nothing");
});

it("takes turns when chats and a sign-in are both open", () => {
  const both = { "claude-code": "ready", codex: "unauthenticated" };
  expect(offer(both, { chats: true, turn: false })).toBe("import");
  expect(offer(both, { chats: true, turn: true })).toEqual(["codex"]);
});

it("asks which agent they use while none works, before any import", () => {
  expect(offer({ "cloudroom-agent": "ready" }, { chats: true })).toEqual(Object.keys(MISSING));
  expect(offer({}, { removed: "acp-cursor" })).toEqual(["claude-code", "codex", "acp-antigravity"]);
  expect(offer({ pi: "ready" })).toBe("nothing");
});
