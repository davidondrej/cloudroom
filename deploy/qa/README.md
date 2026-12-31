# Shared Admin staging QA

Run the browser acceptance against an already built bapX web image on a
disposable Linux Docker host with Node.js, OpenSSL, Google Chrome, Ego, nsenter, systemd-socket-activate and systemd-socket-proxyd.
Run the harness as root on that host so the generated operator password
file can be owned by the image's UID 10001. To use a different local Chrome
binary, set `BAPX_ADMIN_QA_CHROME`. Pass the image and its full source SHA.

```sh
node deploy/qa/admin-staging.mjs "$BAPX_WEB_IMAGE" "$BAPX_WEB_REVISION"
```

The harness checks the image's OCI revision and runs the ordinary
`bapx-core serve-web` entry point with a fresh tmpfs data store, a generated
operator credential, and an isolated loopback listener. The image uses no Docker network, one CPU, 256 MiB of memory, 96 PIDs and a 32 MiB data tmpfs. A host-owned Unix socket relays HTTP into its network namespace. It opens separate browser
profiles at 1440 × 1000 and 390 × 844. A local HTTPS gateway preserves the
canonical origins so secure host-only cookies and same-origin checks work
as in the app. Chrome maps those hosts to the fixture and blocks other
DNS names. Each tested origin must serve a fresh staging proof and the
expected revision before the browser writes anything. Exit removes the
disposable container, account state, profiles and keys.

The browser checks the App entry and shared sign-in, operator Admin in the
account window, receipt and update of a synthetic MediaHub brief, draft and
published copy, invitation totals, redemption and reuse rejection, member sign-in with an unknown return URL, member access to searchable hosting help on Docs, and continued access at
the separate legacy Admin host. Separate guest and ordinary member sessions
check hidden Admin controls, HTTP 401 and HTTP 403, and persistence of the
operator's edits after denied member requests.

Record the image digest, exact revision, viewport, and outcome on the
review. This fixture covers application behavior over loopback HTTPS. Use
the [production release procedure](../README.md#record-a-verified-release)
for Traefik, DNS, TLS and live rollout evidence, and keep the legacy Admin
entry available until its separate cutover criteria are met.

## Focused profile browser acceptance on the hosted runner

Pull-request Public web builds can reuse the same disposable image and
network/HTTPS/proof fixtures with preinstalled Chrome and ChromeDriver. This
mode requires a non-root runner user invoking the harness via sudo; Chrome is
started as that user in a disposable profile, not with its sandbox disabled.
No browser package is downloaded. The normal Ego Admin journey remains the
default and retains all its assertions. Profile-only mode covers the actual
invitation flow, guest/operator denial, private member data, delayed save and
session-response recovery, expected revision, old polling/focus and
cross-account isolation at 1440 × 1000 and 390 × 844.

This fixture is PR-only. It does not enable signup, billing, publish a web
image or contact the production service. It is not evidence of public
deployment, DNS, SMTP, or live checkout.

## Staging evidence

Both viewports passed against source
`54326cba33eec27c4635f6f577eef924429cb110` and image
`sha256:4c975ce201c25652deea251ee6b1d0519ddfc4908676a326bf7c1bd8c48e0ae7`.
The [Admin migration issue](https://github.com/getwinharris/agency/issues/85)
tracks the remaining production and workspace acceptance.

For a Docs search incident, inspect the web service logs for `docs search index failure:`. The service logs at most one report per category per minute. Timeout, invalid JSON and other unavailable responses are distinguished. Run the checkout web verifier against the served SHA to check the actual published assets.
