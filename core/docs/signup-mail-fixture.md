# Signup SMTP fixture (#141)

Use this staging harness to exercise invitation-free Free account creation
with a disposable account store. Ordinary `serve-web` still does not mount
the signup-code routes, even if the staging feature is compiled. Existing
invitations and the shared App sign-in use the same account service.

The fixture sender only accepts a literal loopback relay and the single
synthetic recipient `member@example.test`. It requires certificate-validating
STARTTLS before sending authentication and accepts only the final SMTP 250 for
the one-recipient message. This is relay acceptance, not inbox delivery. The
sender, subject, and signup purpose are fixed, and transport details, secrets,
response strings, and message bodies are not returned to callers. Each attempt
has a total deadline and uses one connection without retrying.

The existing proof store is the single authority. A definite refusal
leaves the code unusable and allows the existing throttled retry path.
When a submission may have happened but the final acknowledgement was
not observed, the proof stays unusable and a replacement is held until
expiry. No uncertain transport result can authorize a login or account.

## Local verification

Use the supported Rust toolchain, OpenSSL, and a private writable temp
directory (set `TMPDIR`). The fixture makes its own ephemeral CA and leaf
key without network access, listens on a literal 127.0.0.1 address, and
removes the generated certificates and private key afterwards. The integrated
HTTP tests request a code, capture it from the actual STARTTLS SMTP bytes, and
redeem it exactly once as an ordinary member after the relay's final 250.
Explicit rejection and a missing final reply cannot register or sign in,
even when the catcher saw a code.

```sh
cd core
cargo test --locked --offline --lib signup_service -- --test-threads=1
```

For manual staging, build the separate example with its explicit feature.
It takes an absolute, nonexistent data path it creates in private storage, a
web fixture root, literal loopback HTTP and SMTP socket addresses, and a
fixture CA PEM file. It reads no production account or relay settings.
The SMTP catcher must present a leaf certificate for the relay IP, use
`fixture-user` / `fixture-pass`, and never forward mail. The example refuses
existing data directories. Remove the staging scratch directory when done.

```sh
cargo check --locked --features signup-smtp-staging --example signup-smtp-staging
cargo run --locked --features signup-smtp-staging --example signup-smtp-staging -- \
  "$FIXTURE_WEB_ROOT" "$ABSOLUTE_UNUSED_DATA_PATH" 127.0.0.1:8080 \
  127.0.0.1:2525 "$FIXTURE_CA_PEM"
```

The ordinary build does not include the example or the optional SMTP adapter.
The first-party Host/Origin checks and secure cookie settings also apply to the
example. For browser QA, use an isolated HTTPS browser profile mapped to the
local staging proxy for `bapx.in`. Preserve the apex Host and Origin and trust
only the disposable staging certificate in that browser. Check the staging
gateway identity before submitting so the browser cannot fall through to the
public account.

## Verify delivery from the bapX VPS

Use this mode once the mail owner has provisioned the bapX VPS relay with
STARTTLS, `AUTH PLAIN` advertised after TLS, a certificate for `mail.bapx.in`,
and a dedicated transactional credential for `noreply@bapx.in`. Supply the
operator-approved issuing CA trust anchor in `VPS_SMTP_CA_PEM`. Use one approved,
controlled inbox and a fresh, private stage. Use a private file outside all source checkouts and the web
root with mode `0600`. Supply the exact normalized mailbox address as
`recipient` and the SMTP authentication values as `username` and `password`
in that JSON file. Keep the file out of source, command arguments, and evidence.

```sh
cargo run --locked --features signup-smtp-staging --example signup-smtp-staging -- \
  "$STAGING_WEB_ROOT" "$ABSOLUTE_UNUSED_DATA_PATH" 127.0.0.1:8080 \
  "$VPS_SMTP_ADDRESS" "$VPS_SMTP_CA_PEM" "$PRIVATE_RELAY_ACCOUNT_FILE"
```

The example uses the supplied literal SMTP socket address, checks the peer
certificate for `mail.bapx.in`, and sends only to the configured address.
Record the source SHA, runner, relay identity, recipient ownership, receipt
time, and Message-ID with the code and credentials omitted.

1. In a fresh desktop or mobile browser session, open the staging signup page
   without an invitation or an existing session. Request a code for the
   controlled address and observe it arrive from `noreply@bapx.in` in that inbox.
2. Redeem the code in that browser. Sign in and confirm the account is an
   ordinary Free member with no payment, Cloud access, or Admin permission.
   Repeat with a clean store for the other viewport.
3. In a clean rehearsal, verify a code older than ten minutes is denied.
   Confirm the already-redeemed code cannot be used again and repeated requests
   do not send outside the cooldown and hourly limits. The existing proof
   store tests cover the expiry, replay, and send limits without real mail.

Staging logs distinguish a definite relay failure, unconfirmed submission,
and a local store failure without including addresses, codes, or credentials.
After a confirmed SMTP acceptance the sender retries only the local ledger
acknowledgment. If the process crashes before saving that acknowledgment,
the existing flow cannot prove delivery. Start a fresh isolated stage and
request a new code for the controlled inbox. The staging command deliberately
creates a new signing key and store on each run.

Keep public email-code activation off until the mail owner has verified DNS,
TLS, queue behavior, and real inbox delivery and an independent verifier has
recorded browser redemption. The loopback catcher verifies SMTP submission
only.
