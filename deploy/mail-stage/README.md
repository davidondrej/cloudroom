# Private mail stage (not a public mail service)

Issue [#141](https://github.com/getwinharris/agency/issues/141) owns platform mail.
[#194](https://github.com/getwinharris/agency/pull/194), public signup and recovery,
production sender configuration, customer mail, webmail and billing remain
separately gated. This package is not on the first-party web release path.
Do not install the full panel or attach this service to existing Traefik.

## Source and boundary

The reviewed Hestia fork [stable revision d84cc0af](https://github.com/getwinharris/bapX-control-panel/tree/d84cc0afba6e5ee785009aa04569d8a017e86a4a)
is a separate build context. Its installer chooses Exim's 4.95 template for the
actual Exim 4.99 package; the image includes that exact template, native Dovecot
2.4 passwd-file configuration and reviewed Maildir quota driver, and upstream
GPLv3 notice/source reference. The materializer checks all four Git blob IDs
before startup, extracts the exact detainted router, transport, and auth stanzas,
and applies the stable installer's Dovecot 2.4 direct-home substitution.
No Hestia panel, HTTP/web, SQL, FTP, DNS, POP3 or anti-virus daemon is added.
Python is used only as an operator-side strict manifest validator/config
materializer and PID1 supervisor, not an SMTP or IMAP implementation or a
first-party web runtime. Exim and Dovecot handle the actual mail protocols. SMTP children only queue under
no-new-privileges; the root supervisor starts one bounded native Exim queue
run at a time so local delivery can drop to the ordinary mailbox owner
without privilege regain. Retry timing remains native Exim policy. Restrict the
native Exim executable to root and the private daemon group. Only Exim and
Dovecot service identities belong to the separate authentication group; mailbox
owners use the ordinary native mail group and cannot read either tenant's
password hashes, the TLS private key or invoke the auth socket. Tenant users cannot run Exim admin or
sendmail commands. The supervisor is a trusted container-root operator process,
not a tenant shell or network API; no privileged container or host maintenance
identity is granted. See the [native queue-only option](https://www.exim.org/exim-html-current/doc/html/spec_html/ch-main_configuration.html)
and [one-shot queue command](https://www.exim.org/exim-html-current/doc/html/spec_html/ch-the_exim_command_line.html).
The package is intentionally a local-only **stage** (private .test identities,
SMTP 2525 STARTTLS and IMAPS 2993 on the container's loopback). It cannot send outside the stage or receive public mail. A submitted authenticated
message is restricted to the sender's configured .test tenant domain (same-domain
recipient only); unauthenticated synthetic inbound is separate. This is not a
policy for eventual public Internet mail. No ingress, no Docker socket, no
Traefik network, no remote router, no public certificates or DNS changes.
It is not a live webmail server.

The image pins the Ubuntu 26.04 base digest and the tested Exim and Dovecot
distro package versions. APT verifies the distro signatures. Build dependencies
are still resolved by APT; the package versions alone do not imply
bit-for-bit identical builds. Save the actual built image ID, exact source SHA,
package listing and image archive SHA256 in the operator's private receipt.
Start by the full immutable local image ID, never a mutable tag. The launcher
rejects a tag and verifies the local image ID before passing it unchanged to
Compose; no image pull or tag lookup occurs against persistent state. Do not publish an image or
accept an upstream/package update without re-running the private verification.
Preserve all component notices and obtain corresponding source under the
applicable licenses if distributing any derivative image.

## Before any installation on the existing VPS

No second VPS or new paid service. Get explicit approval of the actual host
access, package/container installation and security-sensitive configuration.
The initial inspection is read-only: identify existing Compose projects,
Traefik/HTTPS listeners, existing mail listeners, free memory/disk/inodes,
cgroup v2 limits, and verified backups; record all six current site health/SHA
values. Do not alter existing customer data, site routes or reservations.
If there is insufficient capacity for the separate bounded state filesystems
and limited container, stop without starting this stage.

Build on an approved host or runner from the exact reviewed Agency source,
using a separate clean checkout of the stable Hestia source. Verify both
revisions and working trees. The build context is only this directory; never
include credentials or mail data. For example, after approval:

~~~sh
docker build --build-context "hestia=$VERIFIED_HESTIA_CHECKOUT" \
  -t "$LOCAL_REVIEWED_IMAGE_TAG" deploy/mail-stage
docker image inspect "$LOCAL_REVIEWED_IMAGE_TAG" --format '{{.Id}} {{.Size}}'
~~~

Keep the private configuration outside source, in a root-owned 0700
directory with root-owned regular files. Required:
- manifest.json (0600): exact fields instanceId, hostname, domains.
  instanceId is a new canonical UUID; hostname and mail domains end in
  .test. domains maps each full domain to slot (unique integer 1–8) and
  mailboxes (localpart keys mapping to hash and quotaMiB). At most 32
  mailboxes total, each 1–64 MiB, aggregate <=256 MiB and <=75% of the
  private mail filesystem. Slots are fixed local Unix isolation identities,
  not real customer accounts or paid entitlements. Root-owned traverse-only
  namespace ancestors deny mailbox-name enumeration; each mailbox data directory
  remains private to its tenant uid. Use unrelated disposable
  addresses and independently generated strong credentials. Generate each
  hash using the pinned image's native doveadm pw -s BLF-CRYPT -r 12
  interactive prompt, with no plaintext credential written to argv, logs,
  the manifest or source. Do not use actual customer or platform credentials.
- ca.crt and leaf.crt, root-owned and not writable by group/others;
  leaf.key root-owned 0600. Use an operator-managed private CA and leaf
  with correct hostname SAN, serverAuth, validity, and key match. Do not
  mount the CA private key. Stage validates the chain and key before touching
  state. Store recovery copies separately protected.
- Two new independent, dedicated, persistently mounted bounded file systems:
  a mail filesystem no greater than 512 MiB and queue/log filesystem no
  greater than 128 MiB; use a clean root-owned subdirectory on each (not
  an existing data directory). Allow at least 8 MiB total and 4 MiB free
  on each at startup. Do not use two arbitrary directories on the shared
  host filesystem, unbounded Docker named volumes, or a tmpfs for actual
  persistent staging. Arrange durable disk/filesystem quotas and verify
  available bytes/inodes before allocating them; this runbook does not
  perform host partition/mount/security changes. Both state roots carry
  the same identity and topology marker; replacement rejects mismatched
  instance, hostname, slots, quota or accounts. No implicit migration,
  resizing, deletion or foreign-volume adoption.

The distinct Compose project is not part of the Agency web project.
Set BAPX_MAIL_IMAGE_ID to the exact reviewed full local sha256 image ID,
BAPX_MAIL_HOSTNAME to the manifest hostname, and
BAPX_MAIL_CONFIG, BAPX_MAIL_DATA, BAPX_MAIL_QUEUE to the approved absolute
paths. Inspect resolved compose config and refuse any network or published
port. Then start only this project:

~~~sh
docker compose -p bapx-mail-stage -f deploy/mail-stage/compose.yml config
bash deploy/mail-stage/start-stage.sh
docker compose -p bapx-mail-stage -f deploy/mail-stage/compose.yml ps
~~~

The package fails closed without a read-only root and configuration, bounded
separate storage, cgroup v2 CPU <=1, memory <=256 MiB, no extra swap and PIDs <=64, exact
Hestia source, private hostname, and loopback-only network. Compose caps
container logs; native queue/log files live inside the separately bounded
filesystem. Monitor queue usage and filesystem bytes/inodes, leave reserve,
and stop sending synthetic test traffic before exhaustion. There is no
claim of capacity for customer use or production mail. The stage will only be accessed through approved local container execution,
not public ingress. The operator remains the trusted in-container supervisor.
A queue run has a 25-second maximum. On SIGTERM the supervisor closes SMTP
intake first and drains the already-active native queue run within its original
remaining deadline before stopping Dovecot and releasing state ownership; no
new run is started during shutdown. If the runner or drain times out, the
container exits nonzero, keeps both persistent volumes, and does not restart
blindly. Inspect the native queue and logs with approved private operator access,
check filesystem/resource headroom, then explicitly restart the same reviewed
image and state only after the cause is understood. This is a small private
stage, not a public background SLA.

## Acceptance and rollback

CI uses disposable GitHub-hosted runner filesystems and reuses panel's pinned
[#15](https://github.com/getwinharris/bapX-control-panel/pull/15) native mail
QA at revision 790a0af. The QA harness is not built into the runtime image.
Run bash deploy/mail-stage/test-stage.sh <stable-checkout> <qa-checkout>
only in the GitHub-hosted disposable workflow, never on the VPS. It builds
from exact source, exercises refusals and local native SMTP/IMAP, then
replaces the container keeping separate state mounts. A failed acceptance leaves readiness pending, not released. The CI-only held
queue wrapper deterministically holds the native queue child before exec;
SMTP can accept a real synthetic queued message, then the test signals graceful
stop, confirms intake closed while the queue is held, resumes the native
command, and verifies the message after replacement. A separate timed hold
establishes fail-closed timeout and explicit recovery. Native SMTP retry
semantics can produce a duplicate after abrupt interruption between Maildir
write and queue acknowledgement; graceful acceptance is not arbitrary-crash
exactly-once delivery.

For a separately approved existing-VPS stage, generate fresh synthetic
config and run the same local protocol scenarios with owner-controlled
test credentials via protected input, not the CI teardown script.
Require trusted hostname verification, local support and sender message
receipts, wrong-tenant and relay denial, no plaintext auth or delivery,
quota-deferred native queue ID, clean container shutdown, replacement
preserving mail and queue, freed synthetic filler and exact-ID retry once.
Test isolated backup restore to different resources; record image IDs,
native queue and message IDs without credentials or user records.
Recheck all existing HTTPS health/SHA and resource headroom. If any check
fails, stop just the stage project and preserve both state mounts. Do not
remove volumes or restart existing services. Rollback to the previously
verified image using the original protected config and same supported state
contract only after read-only compatibility review; never overwrite newer
mail with an older backup. In a partial first initialization or incompatible layout, stop and preserve
both state roots and config. Absence of one marker is not cross-filesystem
atomicity and does not establish that the stage is empty. The supervisor must
not adopt, repair or delete partial state. Only after an operator independently
verifies it was a never-started synthetic setup with no queued/mail records,
may the operator explicitly discard those disposable roots and create new
empty paired resources; otherwise retain them and use a separately approved
restore rehearsal.
An actual successful backup/restore and VPS stage remain required.

Public mail routing, PTR/MX/SPF/DKIM/DMARC, public trusted TLS, anti-spam,
external relay safeguards and delivery, monitored support inbox, OTP/recovery
activation and billing are separate future acceptance/approval gates. No
public or customer data changes, real incoming/outgoing messages, live
account changes, or payment activation are authorized by this package.
