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

## Isolated native HTTPS probe

The separately enabled feature `hosting-read-staging` runs the same native
command and response parser against a disposable Hestia API, without
constructing a fake Agency member entitlement or exposing an API route:

```sh
cargo run --locked --features hosting-read-staging --example hosting-read-staging -- \
  127.0.0.1:8083 hestia.local.test /private-fixture/ca.pem /private-fixture/proof.json
```

The endpoint must be loopback, the TLS name must be `localhost` or a
fictional `.test` name, the target domain must be `.test`, and the peer
certificate must validate against the explicit private CA (no system
roots, proxy, redirect or TLS verification bypass). The proof file must be
owned by the executing account and mode-private in an owner-private
directory outside a Git checkout. It is created exclusively by the
isolated Hestia fixture provisioner after inspecting the native key
owner, actual ROOT_USER, named permission profile and exact command
allowlist. It is not supplied by an Agency user or an agent.

Provisioner proof fields (JSON): `sourceRevision` (exact reviewed pin),
`nativeOwner`, `nativeRootUser`, `nativeCommands` (only
`v-list-web-domain`), `accessKey`, `secretKey`, and `hostname` (the
disposable `.test` site). Do not commit or print the credential file.
The fixture must independently verify with the native Hestia API that
the key succeeds only for its owned domain; another panel owner and a
domain from a different tenant must fail, as must a command outside the
profile. Revoke the disposable key and clean the isolated fixture after
the check. Native root keys are prohibited; the proof is a trusted
fixture record, not a remote attestation from Hestia.

The transport posts exactly one form-encoded command to `/api/`,
validates private TLS, and caps connection time and response bytes.
It rejects an unbound owner/domain before sending anything and never logs
raw responses or credentials. The successful probe prints only
normalized native status and the exact source pin; it deliberately does
not report a selected Agency publication, paid entitlement or verified
customer HTTPS. The actual installed Hestia fixture read succeeded at the exact pinned source
and old #218 head above. The current branch preserves the transport code, adds
file-permission/link/path and non-loopback/non-test endpoint denial tests, and
requires exact Core CI again. The canonical Agency member/business/site/plan
grant and production configuration remain independent, unproven gates. The
production build does not include this example or connect it to an
existing API/CLI route.
