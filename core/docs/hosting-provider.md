# Private hosting read contract (source only)

Agency #209 and #139 require a scoped adapter, not a second customer control
panel. The reviewed independent Hestia fork source pin is
[`6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0`](https://github.com/getwinharris/bapX-control-panel/tree/6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0).
Do not promote a different dependency revision without repeating the source
and isolated-runtime verification.

The private Rust contract in `core/src/hosting_provider.rs` uses the actual
publication store's owner and selected-revision check. It accepts only a
server-side authenticated session resolved to a current, entitled site grant.
The scope resolver and private transport are not implemented by this increment:
the existing MCP bearer is project-specific and operator-issued, and native
plugin context is not authoritative tenant authentication. Hosting CLI
`publication`, `status` and `list` must remain explicitly blocked until that real resolver
and verified transport exist. No new HTTP route, background provider request,
root credential, customer record or production DNS change is introduced.

For both operations, the only provider command is
[`v-list-web-domain USER DOMAIN json`](https://github.com/getwinharris/bapX-control-panel/blob/6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0/bin/v-list-web-domain).
The command targets the verified canonical publication hostname and the
mapped non-admin panel user. Listing the entire panel user
(`v-list-web-domains`) is prohibited: the user may own other sites.
Custom domain mappings require a future authoritative ownership check.

The future transport must use restricted credentials privately, verify TLS,
reject redirects and cap bytes at 64 KiB. It must authenticate with a
restricted non-admin access key whose native Hestia owner matches the mapped
panel user on each command. The evidence flags in the adapter are not proof
of key ownership. Hestia's root-user key bypasses the native USER check:
never use that key for tenant operations. The reviewed
[access-key API](https://github.com/getwinharris/bapX-control-panel/blob/6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0/web/api/index.php)
sets `Hestia-Exit-Code`; receipt success requires HTTP 200, exit code 0,
and exactly the expected single domain with valid SSL/suspension flags.
Provider paths, users, IP addresses, authentication fields, raw errors and
raw JSON are never returned. The resulting receipt describes provider
configuration, not successful HTTPS/TLS, mail, DNS, provisioning or
customer runtime availability.

Re-resolve the authenticated scope and verify the selected publication
after the transport responds, denying revocation, grant replacement,
publication selection changes or degraded provider evidence.
The list operation returns only the one approved site; broader listing
requires a separate tenant-wide authority.

Synthetic contract tests use a disposable publication store, fictional tenants
and a mock transport (no network). The canonical authenticated web account
Principal UUID is not yet connected to the existing workspace access policy
and selected SiteGrant; neither host caller proof nor a global plugin secret
establishes membership or a settled plan. The existing metadata-only Hosting
plugin (#216) deliberately declines all managed reads and has no provider or
credential setting. Do not add a parallel identity, entitlement or plugin
registry to activate this contract. The dedicated workspace binding, settled
payment-based entitlement and verified owner-scoped transport must all be
connected and revalidated before exposing these reads. See #193, #209 and
`docs/evals/2026-12-31-hosting-capabilities.md` for the actual current boundary.

Separate actual installed, disposable native Hestia API and Agency probe passed
in [run 53006221839](https://github.com/getwinharris/bapX-control-panel/actions/runs/53006221839)
(job 164124477681): exact stable source pin above, exact Agency staging
`348cc6b6afa9d24a1a7b13472047b6686de267e6`. Non-root owner/domain/command
scope and the bounded sanitized read succeeded. That read step passed despite
later independent fixture failures; neither the entire fixture nor production
hosting and subscription scope is established. Current #218 carries that
separate feature-gated loopback-only transport. This source-only #217 does not
configure it or make a provider call.
