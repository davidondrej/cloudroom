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
`status` and `list` must remain explicitly blocked until that real resolver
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

Synthetic tests use a disposable publication store, fictional tenants and a
mock transport (no network). Actual installation, credentials, Hestia API
integration, tenant entitlement, production testing and customer enablement
remain separate acceptance gates.
