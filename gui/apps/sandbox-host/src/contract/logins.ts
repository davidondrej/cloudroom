// POST /api/desktop/logins: the harness logins the app uploads for its sandboxes. Phase 1 accepts and discards them.

/** The names the hosted `status` reply lists (research Q9). */
const NAMES = [
  "claude",
  "codex",
  "pi",
  "opencode",
  "hermes",
  "devin",
  "antigravity",
  "kimi",
  "agent-zero",
  "openclaw",
  "github",
  "cursor",
  "environment",
  "mcp",
];

export async function handleLogins(
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (input.action) {
    case "status":
      return Object.fromEntries(NAMES.map((name) => [name, false]));
    case "get":
      return { value: null };
    case "github":
      return { account: null };
    case "deepapi":
      // The app accepts only a null key or a key of letters, digits, `_` and `-`.
      return { key: null, enabled: false };
    case "remove":
      return { removed: true };
    default:
      // An upload, with no action: {name, value, chosen?, accountMode?, envId?, thread?}.
      return { saved: true };
  }
}
