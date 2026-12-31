---
name: hosting
description: Discover the installed bapX Hosting plugin's read-only capability metadata and blocked managed hosting status.
---

# Hosting capabilities

The installed Hosting plugin uses the existing CLI contributions and lifecycle
registry. Use `bapx-cli hosting --help`, or `bapx-cli plugin run hosting --help`.

- `bapx-cli hosting capabilities --json`: list the namespaced versioned read-only
  capability descriptions, without accessing any site.
- `bapx-cli hosting describe hosting.status --json`: inspect a capability.
- `bapx-cli hosting publication --json`, `bapx-cli hosting status --json` and
  `bapx-cli hosting list --json` currently
  return a nonzero blocked receipt. Installation and a running CLI registration
  do not establish provider connection, tenant authorization or deployed hosting.
  Never treat a blocked listing as an empty site inventory.

Do not pass customer identifiers, raw credentials, host paths or panel root
tokens to these commands. No managed project grant is accepted from a CLI
argument or thread/project environment hint; no global credential or settings
are registered. The separately authorized
read-only site publication MCP connector is not a general hosting API.
Wait for the canonical scoped hosting service and actual runtime tests before
attempting provisioning or interpreting a site as ready. No commands mutate
hosting, DNS, mail, certificates or billing.
