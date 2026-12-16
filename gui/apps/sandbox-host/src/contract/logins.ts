// POST /api/desktop/logins: the harness logins the app uploads for its sandboxes.
// They are stored encrypted, and a changed Claude, Codex or Pi login is written into every awake sandbox.
import type { Host } from "../context.js";
import type { User } from "../users.js";
import { APPLIED_LOGINS, applyLogins, isLoginName } from "../logins.js";

export async function handleLogins(
  host: Host,
  user: User,
  input: Record<string, unknown>,
): Promise<unknown> {
  const logins = await host.logins.forUser(user.id);
  switch (input.action) {
    case "status":
      return logins.status();
    case "get":
      return { value: logins.get(input.name) };
    case "github":
      return { account: null };
    case "deepapi":
      // The app accepts only a null key or a key of letters, digits, `_` and `-`.
      return { key: null, enabled: false };
    case "remove":
      await logins.remove(input.name);
      return { removed: true };
    default:
      // An upload, with no action: {name, value, chosen?, accountMode?, envId?, thread?}. The optional fields are ignored.
      if (
        (await logins.put(input.name, input.value)) &&
        isLoginName(input.name) &&
        APPLIED_LOGINS.has(input.name)
      ) {
        // In the background: the app's upload does not wait on every sandbox.
        const changed = new Set([input.name]);
        for (const record of host.sandboxes.awakeRecords(user.id)) {
          void applyLogins(record, logins, changed);
        }
      }
      return { saved: true };
  }
}
