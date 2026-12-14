// POST /api/desktop/logins: the harness logins the app uploads for its sandboxes.
// They are stored encrypted and reported as connected; putting them into sandboxes comes with Phase 5.
import type { Host } from "../context.js";

export async function handleLogins(
  host: Host,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (input.action) {
    case "status":
      return host.logins.status();
    case "get":
      return { value: host.logins.get(input.name) };
    case "github":
      return { account: null };
    case "deepapi":
      // The app accepts only a null key or a key of letters, digits, `_` and `-`.
      return { key: null, enabled: false };
    case "remove":
      await host.logins.remove(input.name);
      return { removed: true };
    default:
      // An upload, with no action: {name, value, chosen?, accountMode?, envId?, thread?}. The optional fields are ignored.
      await host.logins.put(input.name, input.value);
      return { saved: true };
  }
}
