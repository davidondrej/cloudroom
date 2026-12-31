# Member business profile

An invited member can enter an organization name and a short business description in the first account window after registration. An email-code signup reaches that window after the member signs in. Saving a profile leaves membership and paid Cloud entitlements unchanged.

## Invitation and profile checks

On December 10, the isolated candidate at `10659739da62d11f45e2e441318df41bdddaf243` encountered a status assertion mismatch (400 versus actual 422). The corrected candidate `35fb62cfc210e92bad1ea0df4dc40f3804f11723`, as recorded in the [accepted PR evidence](https://github.com/getwinharris/agency/pull/193), passed the following checks using two disposable members and an operator. Each member used a fresh Ego browser profile, one at 1440×1000 and the other at 390×844. The second member shared the fixture server and account store with the first.

| Action | Observed result |
| --- | --- |
| GET the profile as a guest | 401 |
| GET the profile with the operator identity | 403 |
| Accept a new invitation | Account window shows “Set up your business profile” |
| Read the new member’s profile | 200 with a null profile on both accounts |
| Save the organization name and business description | Confirmation appears and the API returns both values |
| Submit a different account ID from the same session | 409 |
| Submit a whitespace-only organization name or empty description | 400 in each case |
| Submit a 101-character name or 241-character description | 400 in each case |
| Submit a newline in the name or a NUL character in the description | 400 in each case |
| Include a role field in the body | 422 |
| Read the saved record after the rejected updates | Original name and description remain intact |
| Try to use Admin as a member | 403 |
| Sign out and sign back in | The saved values appear under “Your business profile” |
| Edit the description and save | API returns the new description |

Build the private candidate using `deploy/web.Dockerfile`, supply its commit to both `BAPX_WEB_REVISION` and the OCI revision label, and run `node deploy/qa/admin-staging.mjs IMAGE FULL_SHA`. The harness binds its own private TLS gateway and verifies the candidate before it creates disposable test accounts. The full HTTP status checks are in `deploy/qa/admin-browser.js`.

The review regression suite also exercises a session switch during profile loading, an old edit submitted after another update, and an identical retried save. Rust tests cover the isolated write budget, the response timeout with a stalled disk job, and the distinction between a pre-rename failure and an unconfirmed directory sync after replacement.

For the separate email-code path, use the [signup SMTP fixture](../../core/docs/signup-mail-fixture.md) with a fresh store and controlled catcher. Request a code, finish registration, sign in, save the profile, reopen the account and edit the description. Production rollout and exact live evidence belong on [issue #61](https://github.com/getwinharris/agency/issues/61).


## December 31 review regressions

Reconciled the review candidate with Agency main `247fa62a93d50fac8c9bf5735bd1d696bcdc7f3a`. Tested only disposable, synthetic data. The Node 24 suite (website tests and public-web verification) passed all 44 tests, including:

- Profile GET or post-save session checks arriving after an account switch or being superseded by a newer check.
- Non-401 session failures clear both profile fields and expose an in-page retry that loads only a freshly verified member.
- Temporary profile storage failure cannot submit an unversioned profile; retry recovers without reloading the whole page.
- Cross-tab BroadcastChannel notification when localStorage writes are denied, and fallback on focus, visibility restoration or a 15-second visible-tab session check when notifications are unavailable. No profile data is sent over either notification channel.
- Supplementary Unicode characters at the 100/240 scalar limits reach the API; excess input is rejected without issuing another POST. Both inputs remain disabled while saving.

The Rust regression holds member A's writer reservation, checks that another simultaneous write to A is refused, allows B to save independently, then releases A and proves both persisted profiles. It still needs the real Rust CI toolchain. The staged browser harness now covers supplementary Unicode input, fail-closed revalidation after an actual save, and recovery via the retry button at its two documented viewports. The isolated preview could not open in the cloud browser (loopback connection refused); the local Chromium executable and Rust/Docker tools were unavailable, so neither actual browser acceptance nor the full Rust build is claimed. The map was generated using a local normalization of the unchanged Compose YAML, not Docker Compose. Require exact-head real inventory, Core and public-web CI, independent browser QA and live acceptance before counting the feature released. No live data, entitlements, signup availability or production settings were changed.

### Visibility and stale session responses

Independent review of `76a38982a353792f469beaf0a563aa72b9610bf8` reproduced a previous member's private profile becoming visible after a timer request began, the tab hid, the identity changed, and the tab resumed. With both notification channels unavailable, a pre-switch response was incorrectly reused by a focus check. The added regression also covers BFCache restore and a restore superseded by another focus event: all three failed on that immutable source.

Visibility and page transitions now invalidate in-flight verifications. Focus, visible restoration and persisted pageshow request a fresh session. A superseded verification cannot populate or reveal fields; the identifier is obscured until the current verification succeeds. The exact corrected source and profile test suite passed all 13 cases in Node 24, including the original 10 cases and three new race cases. The fixture is synthetic and browser-like; it is not a Chromium or production acceptance test. Reconciled the separate #215 launch-date changes with main without changing signup or checkout gates. No customer data or production settings were touched.

A separate follow-up regression on `eae0dc01db8b62e4da60f24d8f910def45a5cc9d` showed that an otherwise correct same-member focus check could supersede a committed save's receipt, leaving the previous revision available for another edit. A lost response after storage has the same recovery risk. Both cases now require a fresh profile read through the existing retry control before another write. The two additional synthetic cases passed with the original 13 (15/15 total); no browser or production acceptance is claimed.

### Actual disposable Chrome acceptance and follow-up review

The isolated branch source `6c2fbc79cd4fe83264d182464d450ea3c965ea3f` passed
[Public web browser job 164109233416](https://github.com/getwinharris/agency/actions/runs/53001693601/job/164109233416)
with Chrome and ChromeDriver 158.0.8127.88. The disposable image
`sha256:6311e372ba39ccbd7efd3e14d023edc32f812ad4bcffebe8b2c45c328ad95e7e`
served tested PR merge revision `06a1f27116901adefa4c60bbd4ce0618309bc1fc`.
Both 1440×1000 and 390×844 profile journeys passed, including input disabling
during a delayed save. This was not production acceptance.

Two further independent RED cases showed that whitespace-padded valid fields
could exceed the 2 KiB body limit and that an unsuperseded ambiguous save
could leave a stale revision available. The candidate now submits trimmed
values, gives a specific message for disallowed control characters, and
requires a freshly verified profile read for a lost/5xx/conflicting save
before another mutation. A same-member draft is available only for explicit
review after that read and is never auto-applied or persisted in the browser.
Definitive 400/429 rejections leave editable fields intact. The strengthened
late-profile test checks empty hidden fields before the replacement session
response completes, then invalidation. The exact updated Node 24 profile
suite passed 22/22; new real Chrome and Core checks remain required. Reconciled
the separate paid-only documentation merge with current main; no launch
dates, entitlement, account signup gate or production data changed.

The review-corrected exact source `5df97f2e866872a826d3c7c0d6fcc83e177cf613`
subsequently passed [Core](https://github.com/getwinharris/agency/actions/runs/53005099273),
[App](https://github.com/getwinharris/agency/actions/runs/53005099360),
[Public web/sample](https://github.com/getwinharris/agency/actions/runs/53005099496)
and [Source inventory](https://github.com/getwinharris/agency/actions/runs/53005099279).
The actual [Chrome test](https://github.com/getwinharris/agency/actions/runs/53005099496/job/164120680104)
served tested merge revision `a474c140106d70e1036c62cb970ba5c7e9ce66fe`
from image `sha256:d9104abd88ba0179dd3c81fc36e53fe8d817ba1d23b7d155417dc536d1d2829e`.
Both desktop and phone passed the padded submission, control-character error,
genuine stale revision/draft/recovery and held replacement identity checks.
All 18 review threads were resolved against verified findings; no production
release was claimed. The PR is now reconciled with the separate upstream and
paid-only work in main; rerun the exact integrated candidate before merge.

### Reconciled paid-only candidate and final request recovery

After reconciliation with the paid-only public copy and upstream changes, exact
source `02274a20f387857927dfe1072acdf7e1f27a24b3` passed [Core](https://github.com/getwinharris/agency/actions/runs/53011519439),
[App](https://github.com/getwinharris/agency/actions/runs/53011519428),
[Public web/sample](https://github.com/getwinharris/agency/actions/runs/53011519599)
and [Source inventory](https://github.com/getwinharris/agency/actions/runs/53011519404).
The actual [isolated Chrome](https://github.com/getwinharris/agency/actions/runs/53011519599/job/164142272965)
image `sha256:57cb0d5a66ca369bc29b4d828669fb044eceff93abc50bde3c0754957d6f8fb5`
served merge revision `1a740a83aff0bd7e725ebff57a469c7a9f45cb33`; 1440×1000
and 390×844 passed. The excluded desktop packaging workflow failed, not a
public web deployment or profile result.

Three new independent review findings produced four RED tests on that source:
a conflict draft was discarded after transient session 503, stalled GET and
POST/body lacked a request deadline, and the uncertain durability message
suggested a fresh read could verify storage synchronization. All 30 current
synthetic profile tests now pass. The client bounds the full profile request
and body to 8 seconds, longer than the server's 3-second worker deadline; a
timed-out POST remains ambiguous and requires fresh verified read. A conflict
draft remains privately in memory during temporary failure, but its DOM is
scrubbed and it is only shown after a fresh read for the same member. Sign-out
or identity invalidation discards it, including outstanding operations. The
UI distinguishes a visible record from confirmed durability. Added actual
Chrome fixture coverage for transient draft recovery and a deliberately
stalled body after a real committed save; the final integrated browser/Core
runs remain required. No production account, signup, billing or data change.

The bounded-request candidate `cc355fa5e1cbe56fbeb57bd213a980bd9b304ce6`
passed both actual disposable Chrome viewports in
[job 164151260700](https://github.com/getwinharris/agency/actions/runs/53014218846/job/164151260700),
tested merge revision `c83b17b7fc0dd9ddd14462e174a768b70674ed60` and image
`sha256:26de25cf6edf62f2c48fc9907a1f2292cc245a5fcb35a4e2939eb87ae092b757`.
A subsequent concrete review reproduced ordinary unsaved edits being lost
on a transient session 503 even though an earlier conflict draft was
preserved. The new regression failed on that exact source (30 passed,
one failed) and passes with the fix (31/31). Unsaved changes relative to the
last verified profile are held in the same private in-memory draft, scrubbed
from DOM on failure, and shown only after a fresh same-member read. Restoring
does not submit; no data is revealed after identity changes. The added real
Chrome case verifies that ordinary edit recovery does not increment the
profile revision; final exact CI and live rollout remain pending.
