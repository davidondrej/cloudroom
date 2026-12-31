# Hosting plugin capability and authorization boundary

Candidate against Agency main `247fa62a93d50fac8c9bf5735bd1d696bcdc7f3a`.

## Source findings

- The existing bundled plugin registry, plugin CLI contributions and generated
  plugin-commands skill own plugin installation, activation and discovery.
- `/api/v1/plugins/:id/cli` in `gui/apps/server/src/routes/plugins.ts`
  forwards optional caller-supplied project/thread/cwd hints. These are not
  an authoritative account/business/project/site grant for managed hosting.
- `core/src/web/admin.rs` permits Websites inspection only to an authenticated
  operator. The site connector in `core/src/web/site_connector.rs` uses
  a separate operator-issued site-bound bearer and a read-only selected
  publication lookup. Neither supplies a tenant-wide list or an authenticated
  hosting mutation API to the plugin.
- The panel-backed tenant-aware service is tracked by #209; do not create a
  second registry or accept panel administrator credentials in this plugin.

The Hosting plugin therefore contributes metadata, not tenant data. A running
plugin registration is distinct from account authorization, connection to the
hosting provider and a verified runtime. Managed status/list return a nonzero
blocked receipt for all caller contexts; the plugin never queries customer
sites, a provider, the filesystem or a network service. The only successful
commands return static versioned metadata.

## Synthetic acceptance

| Case | Expected result |
| --- | --- |
| List plugin capabilities, describe each of the four namespaced commands | Public metadata only, version 1, read-only |
| Status/list with no project/thread context | Exit 2; unverified authorization/provider connection, blocked runtime |
| Status/list with a claimed own project | Same blocked receipt; no grant inferred |
| Status/list with a forged sibling project, workspace path, or thread | Same blocked receipt; no tenant data |
| Unknown capability, arbitrary site argument, project/workspace CLI options or deployment command | Nonzero parser/command error |
| Manifest, bundled registry and catalog | One installed plugin using the existing registry and bundle dependency |
| Disabled plugin | Existing lifecycle refuses invocation and removes CLI contribution |

The actual Hosting factory and unchanged SDK CLI parser were invoked in an
isolated Node 24 fixture (34 assertions including tracked workspace package
inventory and bundle/registry consistency passed). The SDK import was mapped
to its existing dependency-free CLI spec source, rather than simulating its
parser. This verifies registration logic and receipts, not a real installed
server. The existing server plugin CLI fixture now installs/disables the
Hosting plugin and checks command discovery and denied context reads; package
tests and typechecking are included in App CI. Required full inventory check
could not run in the cloud shell without Docker Compose; the only new inventory
entry is the verified tracked package path. Full App/Source inventory/Public
web checks and independent live acceptance remain pending.

No operator account, customer site, hosted mail, provider credential, production
routing, or installation on a server was touched. No claim of runtime
availability or customer access is made. Positive tenant-aware status/list
acceptance requires a verified canonical Rust service deriving the grant on
each call, an authorized disposable site, and cross-project and revoke tests.
