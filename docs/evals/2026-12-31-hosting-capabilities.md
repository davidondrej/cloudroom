# Hosting plugin capability and authorization boundary

Candidate reconciled against Agency main `f2e02e6d6161e46d6c51211934400c0972329f63`.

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
hosting provider and a verified runtime. Managed publication/status/list return a nonzero
blocked receipt for all caller contexts; the plugin never queries customer
sites, a provider, the filesystem or a network service. The only successful
commands return static versioned metadata.

## Synthetic acceptance

| Case | Expected result |
| --- | --- |
| List plugin capabilities, describe each of the five namespaced commands | Public metadata only, version 1, read-only |
| Publication/status/list with no project/thread context | Exit 2; unverified authorization/provider connection, blocked runtime |
| Publication/status/list with a claimed own project | Same blocked receipt; no grant inferred |
| Publication/status/list with a forged sibling project, workspace path, or thread | Same blocked receipt; no tenant data |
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

## Isolated real installed publication proof (not enabled by this PR)

[Disposable run 53011022759](https://github.com/getwinharris/agency/actions/runs/53011022759),
job 164140587486, exact QA head `8d05242e20614ab1d4df5a7ed5c38e2e1800d310`
against main `09af1bf2354b068adebb9406885118080dc5ecfc`, built the actual
packaged bapx-cli and Hosting plugin (57 build tasks, eight candidate unit tests,
five typecheck tasks) and the locked Rust Core. A loopback-only disposable network
namespace contained two fictional publications and their independently issued
real Core `site-connector` grants. The installed plugin read only the selected
publication and its current revision from the existing `/mcp` route. Forged
project/thread, sibling selectors, wrong Host, foreign grant issuance, and
forged/revoked credentials were denied; the fixture secret file was 0600, and
settings surfaces/process output did not expose a bearer. Normal hosting
status/list remained blocked. This separate QA branch is not deployed, does not
represent this PR's final source, and did not prove paid entitlement or Hestia.

### Required existing-service binding before enabling publication

- `core/src/web/accounts.rs::Principal` authenticates a member UUID, but no
  production caller binds the member to `core/src/workspace_access.rs::authorize`
  (the current policy does resolve operator-provisioned business/project
  membership and a dedicated workspace target). Connect those existing
  functions; do not invent a second account or grant registry.
- Bind the authenticated member's authorized workspace/project to the actual
  selected `core/src/site_release.rs::SiteGrant`. Verify the current confirmed
  publication and use the existing `core/src/web/site_connector.rs` issuance,
  expiry and revocation mechanism; never infer scope from CLI context/arguments.
- Server/host proof is insufficient for tenant membership. Current
  `gui/apps/server/src/routes/plugins.ts` forwards caller context and general
  plugin secret settings are scoped to the host plugin, not a tenant workspace.
  Before registration of a credential-backed command, prove a dedicated
  workspace-bound store and existing server-authenticated membership on every
  invocation, reject unauthorized relay/caller/context/selector, and recheck
  membership/revocation and selected revision. Run two fictional tenants with
  real issued grants, replacement revision, revoked membership, replay, and
  cross-tenant negatives in the actual package. A host-global credential cannot
  meet this gate.
- `core/src/web/admin/billing.rs` checks Stripe test price/account records only;
  it does not derive a settled subscription or entitlement. Keep #217/#218
  managed status/list and native Hestia provisioning separate and blocked until
  that authority is connected; a publication grant is not a paid-plan grant.
  See #193 for account/workspace onboarding.

This PR therefore registers static `publication` metadata and a deterministic
nonzero denial only, with no credential setting, route, environment bypass,
provider call, or native panel operation. The actual packaged acceptance added
to App CI proves that default denial and installation lifecycle are preserved
in the exact review candidate.
