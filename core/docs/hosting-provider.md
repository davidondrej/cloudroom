# Private hosting read contract (source only)

Agency #209 and #139 require a scoped adapter, not a second customer control
panel. The reviewed independent Hestia stable dependency is
[`d84cc0afba6e5ee785009aa04569d8a017e86a4a`](https://github.com/getwinharris/bapX-control-panel/tree/d84cc0afba6e5ee785009aa04569d8a017e86a4a):
official Hestia 1.10.11 source
[`7f61ab55ac505503bb0ef685b8a920ad83094694`](https://github.com/getwinharris/bapX-control-panel/tree/7f61ab55ac505503bb0ef685b8a920ad83094694)
plus only the reviewed Dovecot 2.4 Maildir quota-driver overlay. This is a
version pin, not proof of installation or perpetual trust for future releases.

The exact [official publisher/package lock](https://github.com/getwinharris/bapX-control-panel/blob/5db79816a8b08daa71bd7a4322558a82e025b430/test/bapx-official-apt-lock.json)
and [runtime verification guard](https://github.com/getwinharris/bapX-control-panel/blob/5db79816a8b08daa71bd7a4322558a82e025b430/test/bapx-official-apt.py)
define the reviewed stock provenance: signed resolute/amd64 metadata and
four exact archive hashes, Hestia 1.10.11-1, nginx 1.30.9-1 and PHP
8.5.14-1 Ubuntu 26.04 packages and exact binaries, web-terminal archive
verified but not installed, bytewise native and API sources, and active
quota configuration matching the one-line overlay (stock template unchanged).
A new source, publisher, package, binary or overlay requires a new review
and actual isolated runtime verification before updating the pin.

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
[`v-list-web-domain USER DOMAIN json`](https://github.com/getwinharris/bapX-control-panel/blob/d84cc0afba6e5ee785009aa04569d8a017e86a4a/bin/v-list-web-domain).
The command targets the verified canonical publication hostname and the
mapped non-admin panel user. Listing the entire panel user
(`v-list-web-domains`) is prohibited: the user may own other sites.
Custom domain mappings require a future authoritative ownership check.

The future transport must use restricted credentials privately, verify TLS,
reject redirects and cap bytes at 64 KiB. It must authenticate with a
restricted non-admin access key whose native Hestia owner matches the mapped
panel user on each command. The opaque official-stock runtime witness in the adapter is not proof
of key ownership. A valid disposable fixture credential and matching pin
remain **ineligible** for managed hosting. The witness has no caller or JSON
constructor, and this increment deliberately adds no production issuer,
provider configuration or network transport. A future issuer must verify
actual installed bytes and active config, authenticate the non-admin native
owner/key for each mapped site, and bind it to authoritative tenant scope.
A copied lock, receipt, test flag or self-reported digest is not an attestation. Hestia's root-user key bypasses the native USER check:
never use that key for tenant operations. The reviewed
[access-key API](https://github.com/getwinharris/bapX-control-panel/blob/d84cc0afba6e5ee785009aa04569d8a017e86a4a/web/api/index.php)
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

Historical native read proof
[run 53006221839/job 164124477681](https://github.com/getwinharris/bapX-control-panel/actions/runs/53006221839/job/164124477681)
used the former pin `6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0`
and Agency staging `348cc6b6afa9d24a1a7b13472047b6686de267e6`.
That successful read step did not establish production or all later tests.

The superseding stable signed-stock disposable proofs are
[panel #12 / run 53036697648/job 164225985336](https://github.com/getwinharris/bapX-control-panel/actions/runs/53036697648/job/164225985336)
(exact panel `5db79816a8b08daa71bd7a4322558a82e025b430`) and
[panel #13 / run 53038614745/job 164232272150](https://github.com/getwinharris/bapX-control-panel/actions/runs/53038614745/job/164232272150)
(exact panel `6a5f9053be73a95ad43954754ade370389b70092`, Agency
branch-only callback `fc1694c779f9bf72f3773a8442be3a78f321f748`).
#12 verified the native read, local SMTP quota, static plan tiers and PHP
fixtures. #13 verified typed owner-bound native A/B/A writes, strict HTTPS
and preserved synthetic private data/siblings, no duplicate write after
simulated discarded receipt, and revoked/foreign scope denial. Both proved
official publisher archives, installed stock and active overlay in disposable
containers; neither installed a production panel, granted paid entitlement,
proved kernel quota or made cross-controller production publication atomic.
#13 is historical branch-only native-write evidence, not a production write
adapter. The production contract here remains private and read-only; its
positive unit tests use only a synthetic internal witness.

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

Provisioner proof fields (JSON): `sourceRevision` (exact reviewed stable pin),
`nativeOwner`, `nativeRootUser`, `nativeCommands` (only
`v-list-web-domain`), `accessKey`, `secretKey`, and `hostname` (the
disposable `.test` site). Do not commit or print the credential file.
The fixture must independently verify with the native Hestia API that
the key succeeds only for its owned domain; another panel owner and a
domain from a different tenant must fail, as must a command outside the
profile. Revoke the disposable key and clean the isolated fixture after
the check. Native root keys are prohibited; the proof is a trusted
fixture record, not a remote attestation from Hestia or an official-stock
runtime witness. Unknown trust/attestation JSON fields are denied.

The transport posts exactly one form-encoded command to `/api/`,
validates private TLS, and caps connection time and response bytes.
It rejects an unbound owner/domain before sending anything and never logs
raw responses or credentials. The successful probe prints only
normalized native status and the exact source pin; it deliberately does
not report a selected Agency publication, paid entitlement or verified
customer HTTPS. The historically verified #218 and superseding disposable
#12/#13 receipts above stay scoped to their exact fixture builds. This
source-only adaptation changes the approved pin while explicitly distinguishing
fixture evidence from a verified managed runtime, preserving the transport's
permissions, bounded TLS and native owner scope. The canonical Agency
member/business/site/settled-plan grant, runtime witness issuer and
production configuration remain independent, unproven gates. The production
build does not include this example or connect it to an existing API/CLI route.


## Internal managed-release recovery contract (not activated)

The existing static SiteStore remains the only publication store. Its
`owner`, `revisions/<id>/.bapx-owner` and newline-terminated `current`
format are unchanged. The operator wrapper and all current SiteStore writers
use a persistent private per-site lock; a first publication carries its lock
inode from the hidden staging directory into the atomic site rename. Static
publication otherwise retains its existing stage/publish/read behavior.
A hidden pending managed intent, even malformed or linked, blocks further
publication for that site instead of being ignored. Other sites remain
independent.

The internal managed primitives prepare a fresh immutable revision without
changing `current`, reusing existing copy limits and ownership records.
The bounded single private intent references the old and candidate revision,
exact content manifest digests, scope generation and binding fingerprint.
It records Prepared, Claimed or Blocked, not a second identity/run database.
A claim is synced before any future dispatch. After a claim, a restarted
coordinator may only reconcile; uncertainty is blocked, never another blind
dispatch. Finalization requires an exact independent selected-root and
strict-HTTPS asset proof, matching fresh authority and the same old pointer,
then uses an atomic pointer write. If the pointer is already the candidate
after a crash, it does not reselect. Missing or mismatched evidence, manifest
drift, conflicting current, or a replaced/expired scope never returns success.
Rollback is a fresh authorized publication of verified previous bytes with a
fresh revision ID; old immutable revisions and business data are preserved.

No production code can issue the opaque managed authorization or readback
witnesses in this increment; tests supply isolated synthetic evidence. No
native write request, route, CLI capability, production runtime configuration,
payment or entitlement grant has been enabled. The historical actual #13
proof covers native operations but is not a production transaction proof.
Current public readers retain their legacy selected pointer; future managed
status must refuse pending/blocked state. Before activating a real coordinator
it must verify a current settled member/site/grant, exact installed provider,
approval and HTTPS bytes; also fence earlier binaries and out-of-band panel
writers, and drain any pending transaction before downgrade. The stock
native API cannot atomically compare-and-swap its root with the Agency pointer;
it can serve the candidate before the Agency pointer commits. This is
recoverable consistency between cooperative writers, not distributed atomic
visibility. Revocation/ambiguous dispatch requires separate authorized operator
reconciliation, not an implicit compensating write. No provider activation
should depend on these synthetic transaction checks alone.
