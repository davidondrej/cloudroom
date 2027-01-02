# Release notes

See the [bapX Agents desktop package source](../apps/desktop/package.json) for the current product version. The first-party landing page, Docs, MediaHub, and Admin ship together in one Rust Core image identified by its full Git SHA. The [Docs health endpoint](https://docs.bapx.in/healthz) reports the revision currently serving requests.

## Paid cloud launch and availability

[App](https://app.bapx.in/) opens the shared account window. Sign-in and
Help are live. Creating a test account requires an invitation. Operators can
inspect the pilot website and DNS records. Publishing and restoring a site
from Git have been tested in staging.

The former local-only plan is not part of the planned Agency launch. The
three paid plans combine workspace storage and hosting, starting with Smart
(₹500/month). There is no free hosted plan at launch. Inherited upstream
credit and GPU terms do not create bapX hosting or model entitlements.
Public launch is planned for 5 February 2027 (IST). Pre-launch test accounts
are temporary: save a copy of anything you want to keep and wait until launch
for a permanent account. Customer publishing, custom domains, business
mailboxes and paid checkout are pending. See [Cloud hosting help](/cloud-hosting/)
for the planned monthly allowances and [Pending](#pending) for release status.

## Verified web deployments

These entries record verified Hostinger deployments and the checks on the live sites. The desktop version identifies the package source at that commit. Download availability is tracked under [Pending](#pending).

### 23 December 2026, 21:29 UTC

[MediaHub Client work](https://mediahub.bapx.in/#work) now shows a continuously moving client-logo strip. Desktop and mobile checks confirmed mouse hover and touch hold, case-study links, keyboard access, pause controls and reduced motion. Holding the pointer over a logo displays a click hint after half a second. The [bapX homepage](https://bapx.in/) now uses a split hero, makes the hosting, domain and mail cards fully clickable, and lets visitors expand and restore the [guided sample workspace](https://bapx.in/#enterprise-workspace). [Release and author verification](https://github.com/getwinharris/agency/pull/214#issuecomment-8009556199) · [Independent desktop and mobile verification](https://github.com/getwinharris/agency/pull/214#issuecomment-8009478355)

- Desktop source version `0.1.0`
- Web revision `c50029ec64a23016a6ec79a691b7559e9d0a7178`
- Image `sha256:bcfd15414adffe13a899b8df9e08da52700daef61e1a9b366bad07ae5e3243d9`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/51438254267/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/51438254267/job/158957830936)

### 23 December 2026, 20:01 UTC

The [MediaHub client portfolio](https://mediahub.bapx.in/#work) now uses a responsive grid and a shared case-study layout. The [Saaga Surgical Centre case](https://mediahub.bapx.in/clients/dr-guhan-ramasamy/) introduces Dr. Guhan Ramasamy’s practice website, CRM, publishing and separate support and staff agents, with links to the practice’s social pages. The [NEBO](https://mediahub.bapx.in/clients/nebo-lifestyle-clinic/) and [Sri Panchami Spiritual](https://mediahub.bapx.in/clients/sri-panchami-spiritual/) cases explain their agent roles and Markdown publishing. MediaHub uses the supplied Saaga and AuraEdu artwork and transparent Sri Panchami and Happy Feet logos. [Release and author verification](https://github.com/getwinharris/agency/pull/212#issuecomment-8006907959) · [Independent desktop and mobile verification](https://github.com/getwinharris/agency/pull/212#issuecomment-8006896573)

- Desktop source version `0.1.0`
- Web revision `3eb18bb21d0139e9f1cbccedaa385e9dcf962769`
- Image `sha256:d6dc1fb5372899496208ba0f8e4f1b68d207a8a745d73dafbcf8053a8351f025`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/51422052354/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/51422052354/job/158901453810)

### 10 December 2026, 18:55 UTC (11 December, 00:25 IST)

The [landing page](https://bapx.in/), [Docs](https://docs.bapx.in/),
[MediaHub](https://mediahub.bapx.in/) and [shared sign-in](https://bapx.in/sign-in/)
now link to **Create account**. Signed-in members can open **Account** and **Help** from the account
header. Operators retain in-window **Admin**. On 15 December, Blockers/mail independently repeated the desktop and phone
browser tests and confirmed the links, member and operator navigation, and
invitation-only messaging. This did not enable public email-code signup.
[Merged PR #192](https://github.com/getwinharris/agency/pull/192) ·
[Owner verification](https://github.com/getwinharris/agency/pull/192#issuecomment-7596955802) ·
[Blockers/mail browser verification](https://github.com/getwinharris/agency/pull/192#issuecomment-7728827834)

- Desktop source version `0.1.0` (no native release)
- Web revision `9b5697149fe8c32b6e83cd5eb9b3f9c4e6c92129`
- Image `sha256:7c3f533e0c2a6a775313cc2f3bf8f714548c1697399b11171af3c5378f50b116`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/48618296606/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/48618296606/job/149419318028)

### 10 December 2026, 18:14 UTC

Members can open **Help** in the [shared account window](https://bapx.in/account/) and search the published guides. On desktop and phone, a custom DNS search opened the [custom domain instructions](https://docs.bapx.in/cloud-hosting/#connect-a-custom-domain), and an exact configuration setting opened the Private Core guide. The original window kept the member signed in. If the search index cannot load, Help offers the guide links. [Release and author verification](https://github.com/getwinharris/agency/pull/186#issuecomment-7595856190) · [Independent browser verification](https://github.com/getwinharris/agency/pull/186#issuecomment-7595865196)

- Desktop source version `0.1.0`
- Web revision `989dc50832d0504afa7ce83d2fe67e4b083f0fd1`
- Image `sha256:1e1b7fd2d1a1eea619a00bb7e62a2b6f022754629ee5567fd61046e16490081d`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/48610669332/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/48610669332/job/149392104307)

### 10 December 2026, 17:22 UTC

Operators can inspect A, AAAA, CNAME, NS, MX and TXT records for nine platform names in **Admin → Domains** in the shared [account window](https://bapx.in/account/). Desktop and phone checks confirmed that operators could refresh the results and distinguish an empty record set. Members had no Admin menu and received HTTP 403. All 54 combinations of name and record type matched the web container’s recursive resolver. [Release and author verification](https://github.com/getwinharris/agency/pull/187#issuecomment-7594344978) · [Independent browser verification](https://github.com/getwinharris/agency/pull/187#issuecomment-7594352743)

The first deployment attempt timed out connecting to the VPS. Its automatic retry reached the VPS before GitHub reported the build as verified. The release owner reran the failed deployment after all required build results were available. [Recovery record](https://github.com/getwinharris/agency/pull/187#issuecomment-7594287428)

- Desktop source version `0.1.0`
- Web revision `44b76ac078d553bbf93ba876562536a2c1069f19`
- Image `sha256:c02725ff34bda80e7c8d3d45ea98028e9f158dd7cf600c7f917a01ec1f68fbab`
- [Public web run, attempt 2](https://github.com/getwinharris/agency/actions/runs/48599672321/attempts/2) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/48599672321/job/149353745031)

### 10 December 2026, 16:58 UTC

Operators can open the selected [published pilot](https://sandbox-check.app.bapx.in/) from **Admin → Websites** in the shared [account window](https://bapx.in/account/). The desktop and phone checks opened the published site in a new tab and kept the operator signed in. Members had no Admin menu and received HTTP 403 from the Websites API. Signed-out requests received HTTP 401. [Release and author verification](https://github.com/getwinharris/agency/pull/185#issuecomment-7593761056) · [Independent browser verification](https://github.com/getwinharris/agency/pull/185#issuecomment-7593748655)

- Desktop source version `0.1.0`
- Web revision `8a16ed6d75601dfea8b1e00c51a7c7c6c50fdd44`
- Image `sha256:73f41dc12dcca131cdc661a6b7881daa2527aff97cd646c7558196547f31519c`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/48596386510/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/48596386510/job/149340152563)

### 10 December 2026, 15:08 UTC

Operators can open Websites in the shared [account window](https://bapx.in/account/)
to see the hosting pilot’s hostname and selected release. The panel identifies
historical releases that predate per-release ownership records. The live
browser check confirmed that members have no Admin menu and receive HTTP 403
on the Websites API. Signed-out visitors receive HTTP 401.
[Websites release and author verification](https://github.com/getwinharris/agency/pull/179#issuecomment-7590510562) ·
[Independent operator verification](https://github.com/getwinharris/agency/pull/179#issuecomment-7590496589) ·
[Independent member verification](https://github.com/getwinharris/agency/pull/179#issuecomment-7590536048)

The [published pilot](https://sandbox-check.app.bapx.in/) served its page
and logo. Its links opened the homepage and Docs on desktop and phone.
Git-based customer publishing was rehearsed in isolated staging. Self-service
publishing and custom-domain onboarding remain pending.
[Pilot release and author verification](https://github.com/getwinharris/agency/pull/178#issuecomment-7590495883) ·
[Independent pilot verification](https://github.com/getwinharris/agency/pull/178#issuecomment-7590511567)

Public [signup](https://bapx.in/signup/) continues to require an invitation.
A private staging test verified delivery to a controlled VPS inbox, one-time
redemption and recovery after failed delivery. External email delivery and
public email-code signup remain pending.
[Signup release and author verification](https://github.com/getwinharris/agency/pull/176#issuecomment-7590517546) ·
[Independent signup verification](https://github.com/getwinharris/agency/pull/176#issuecomment-7590495140)

The first production image containing all three changes served
`6b7cccdea1c4172a9256d8d70fbca981a8dbbbb2` on the apex, www, App,
Docs, MediaHub and legacy Admin. The earlier pilot and Websites deployment
attempts timed out connecting to the VPS over SSH.

- Desktop source version `0.1.0`
- Image `sha256:0d6b0cc823cdfa058ea5ee8dd75ceaa9e2dc3e94011d9d27a19a01e9b3dcfb29`
- [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/48569042088/attempts/1) · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/48569042088/job/149257263755)

### 10 December 2026, 14:23 UTC

The [cloud pricing page](https://bapx.in/pricing/) now lists Smart at ₹500,
Pro at ₹2,000 and Max at ₹5,000 per month. Each plan shows its website,
team and shared storage limits. Pro's included mailbox allowance is pending.
Additional workspace storage costs ₹100 per GB per month and each separate
1 GB mailbox costs ₹100 per month. Paid checkout remains closed.

All six first-party hosts served `2ef5cb480376248c9968da55fcb62269c3214840`.
The desktop package source version at this revision was `0.1.0`.
The first deployment attempt timed out connecting to the VPS over SSH.
The second attempt deployed the same verified image,
`sha256:fb6b801940810ed5ab632e7e60d50df1e778e4d516661de2757ef55bac04d407`.
Browser checks covered the plan details, add-ons, and Download link.
[Public web run, attempt 2](https://github.com/getwinharris/agency/actions/runs/48564041971/attempts/2) ·
[Author verification](https://github.com/getwinharris/agency/pull/130#issuecomment-7589148278) ·
[Independent desktop and phone verification](https://github.com/getwinharris/agency/pull/130#issuecomment-7589121571)

### 30 November 2026, 12:49 IST

The checkout CLI and CI now use the same public web release check. The release
verified all six public hosts on the same revision. Independent desktop and
mobile Chromium tests confirmed that the existing guided workspace demo still
works and signed-out Admin remains protected. The landing page and pricing
were not changed. No customer hosting, mailbox service, or public installer
was enabled by this release.
[PR #119](https://github.com/getwinharris/agency/pull/119) ·
[Production verification](https://github.com/getwinharris/agency/pull/119#issuecomment-7271753116)

- Desktop source version `0.1.0`
- Served SHA `01a98d5c9223c9711660f307a3b563ef257769de`
- Image `sha256:bfe22c64c3b012759f478bf25e4d07aebdc52a11e1c8796f42e0363e9fff79ed`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/46371165203), attempt 1 · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/46371165203/job/141693192009)

### 29 November 2026, 01:57 IST

Restored the original [guided workspace demo](https://bapx.in/#enterprise-workspace).
Browser verification on both public homepage hostnames at desktop and mobile
widths covered Interact with UI, Play, Send, the sample reply and Goal, the
switch to Cloud, and the agent and model selectors. All six first-party hosts
served the same revision. The App hostname routes to the shared bapX account
window; this does not verify signed-in hosted workspace access. No new desktop
or Android installer was published with this web release.
[PR #134](https://github.com/getwinharris/agency/pull/134)

- Desktop source version `0.1.0`
- Served SHA `b6241b077c0a9e9655a90fadc72cf55156747f27`
- Image `sha256:0b929e23e1bf821bfde6002d5650689f4cb9911a6f8a20ec7a6dce7efc52dfca`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/46185325438), attempt 1 · [Hostinger deployment](https://github.com/getwinharris/agency/actions/runs/46185325438/job/141107407049)

### 27 November 2026, 19:59 IST

The [Build from source guide](https://docs.bapx.in/build-from-source/) links to the Agency project index and architecture map. The two inventories now share a source scan, and CI checks both for drift. Independent browser QA verified the Docs links on desktop and mobile, the same release revision across all five first-party hosts, and the signed-out Admin response. [PR #101](https://github.com/getwinharris/agency/pull/101)

- Desktop source version `0.1.0`
- Served SHA `e68f5a3ba546aaaeee4a7690ccb0bf09aff68b96`
- Image `sha256:de3489c1977e6c05a2b40a3a8a9a08200d9144ba1e001c519747127983411146`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/46009874575), attempt 1 · [Production verification](https://github.com/getwinharris/agency/pull/101#issuecomment-7220972390)

### 27 November 2026, 19:19 IST

The [Linux x64 packaging guide](https://docs.bapx.in/desktop-packaging/#linux-appimage-x64) explains how to start bapX Agents when FUSE is unavailable. The launcher keeps the backend in extract mode so both the window and backend start. The branded CI AppImage passed clean-profile VPS launches with FUSE and in extract mode. The public Linux installer remains pending. [PR #91](https://github.com/getwinharris/agency/pull/91)

- Desktop source version `0.1.0`
- Served SHA `0984df8ff923b96d66895be3058ecb9989d49a22`
- Image `sha256:a9108528106e3ff97859c0d2f2cfa1f5ef32b1a0569d186bbd95d7b680da3fc1`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/46005054814), attempt 1 · [Production verification](https://github.com/getwinharris/agency/pull/91#issuecomment-7220019455)

### 27 November 2026, 18:37 IST

Restored the plain bapX wordmark and title on the [homepage](https://bapx.in/) and linked the wordmark on all first-party sites back to bapx.in. [Docs](https://docs.bapx.in/), [MediaHub](https://mediahub.bapx.in/), and [Admin](https://admin.bapx.in/) use their purple subdomain labels. Verified the original wordmark and favicon bytes, desktop and mobile navigation, and the signed-out Admin response. [PR #81](https://github.com/getwinharris/agency/pull/81)

- Desktop source version `0.1.0`
- Served SHA `cecb3b58d09ea7286146d8de05b87d5252cfbf36`
- Image `sha256:dd393c9707dfd6318f89dcef0c1cd58eb439a396aa4b9d397cf4444142beb8c2`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45996973054), attempt 1 · [Production verification](https://github.com/getwinharris/agency/pull/81#issuecomment-7219151831)

### 27 November 2026, 18:11 IST

Published the [Apple Silicon release candidate guide](https://docs.bapx.in/desktop-packaging/#build-an-apple-silicon-release-candidate) for building and verifying a signed candidate. It documents the supported CLI integrations and the separate Local Mac and approved Enterprise VM checks. The Mac beta download remains pending signing, notarization, and installed-app acceptance. [PR #90](https://github.com/getwinharris/agency/pull/90)

- Desktop source version `0.1.0`
- Served SHA `fc664c5f91eb4cecf61009fac9b5d32aa955b157`
- Image `sha256:299f084d0a9ff613a64f791880c07c5b1f501c3e714c90d35bfdeedb3b5bd349`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45996216471), attempt 1

### 27 November 2026, 17:56 IST

The public Rust image now starts with `bapx-core serve-web`. Existing publishing tools can still use the `cloudroom` executable. The [private Core guide](https://docs.bapx.in/private-core/) explains both paths. All five public hostnames served this revision after the GitHub Actions rollout, and Admin required sign-in. [PR #94](https://github.com/getwinharris/agency/pull/94)

- Desktop source version `0.1.0`
- Served SHA `380228e390e15c9cc5f519a96842afc9988ebebf`
- Image `sha256:62216cec099c6c070c3ffa552e4b15b1ff3d60f87e592fc6c988f994c56404a9`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45995156522), attempt 1

### 27 November 2026, 17:10 IST

Moved first-party web deployment to GitHub Actions. The [Public web workflow](https://github.com/getwinharris/agency/actions/workflows/web.yml) verifies the source revision and deploys the shared Rust image to Hostinger. Retired VPS polling after checking all five hostnames and the browser acceptance flows. [PR #92](https://github.com/getwinharris/agency/pull/92)

- Desktop source version `0.1.0`
- Served SHA `353870427b68b63e97627ec1b73c23027b4ac80d`
- Image `sha256:a52d8e68d66fbbb18d96cb67e41fd7908ae9ce8eeada35cb3ebe66fab81b2a46`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45990620382), attempt 1

### 27 November 2026, 16:52 IST

Organized the [bapX Docs release notes](https://docs.bapx.in/release-notes/) into a timeline and added the verified homepage, landing alias, and private Core records. [PR #87](https://github.com/getwinharris/agency/pull/87)

- Desktop source version `0.1.0`
- Served SHA `7c5d29d208b72f1249d27e46de051e91561a7a68`
- Image `sha256:b56814534a574959c34cc885d78b990ebb7e8c42d70b8a9b76ad3912c7258786`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45987954176), attempt 1

### 27 November 2026, 16:05 IST

Updated the [bapX homepage](https://bapx.in/) with a private Core setup path and a sample walkthrough of parallel agent worktrees and reconnecting. [PR #76](https://github.com/getwinharris/agency/pull/76)

- Desktop source version `0.1.0`
- Served SHA `3fb28a857bcc2c69bfcf02c17eea819b67cb7387`
- Image `sha256:73e0b4f985f3fdc23c8d846aab819657bc70d4e04e6dfcef25e1a3ede8598dcd`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45981204263), attempt 1

### 27 November 2026, 15:24 IST

Verified both [bapx.in](https://bapx.in/) and [www.bapx.in](https://www.bapx.in/) on the automatic first-party release. [PR #84](https://github.com/getwinharris/agency/pull/84)

- Desktop source version `0.1.0`
- Served SHA `f605185fef2e215e2b94ab36b86316cdf2700e5d`
- Image `sha256:7b6b125db085c7132c12946683912fad9d273f730f5d7c82f94aef57c4a1c2cd`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45975419346), attempt 1

### 27 November 2026, 14:21 IST

Documented how to check the running build after restarting a [private bapX Core](https://docs.bapx.in/private-core/). [PR #82](https://github.com/getwinharris/agency/pull/82)

- Desktop source version `0.1.0`
- Served SHA `b7a3a3077ed9105ed570c827aa3df57bdbcc3f95`
- Image `sha256:a3c7788274799b9d1a1191322b75b7f8e8750c1e8e8c2b69d47213ec6d1edf57`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45967212364), attempt 1

### 27 November 2026, 07:52 IST

Published the source-backed [developer guides](https://docs.bapx.in/) and verified release notes. [PR #77](https://github.com/getwinharris/agency/pull/77)

- Desktop source version `0.1.0`
- Served SHA `ad83c2b244d6b35915445f69c774d87be41bd610`
- Image `sha256:36b8f2428d899a1fd415cf2df0ccb8c0a345a969282e358ed4878a7f959c5682`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45926582536), attempt 1

### 27 November 2026, 07:08 IST

Restored responsive navigation on the [bapX landing page](https://bapx.in/), with a compact menu on phones, and removed its GitHub navigation link. [PR #73](https://github.com/getwinharris/agency/pull/73)

- Desktop source version `0.1.0`
- Served SHA `e02e6fec7fee5aaa5d9f115fd3973f05646d72d9`
- Image `sha256:8325cbc8983b46c220b42ede15848f2fea81966c3794fcc4a5b127046dacca1b`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45922550932), attempt 1

### 27 November 2026, 05:31 IST

Published an [operator-approved static site](https://sandbox-check.app.bapx.in/) over HTTPS as a pilot. [PR #69](https://github.com/getwinharris/agency/pull/69)

- Desktop source version `0.1.0`
- Served SHA `9a7ddac90b46a0dd9144db4d93a980b82dfe4a61`
- Image `sha256:58ec12a148d5cbbd7b0f4cc46d4adad6801bd8e0de228b09c72bcee78e234ef1`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45913081475), attempt 1 · [Production verification](https://github.com/getwinharris/agency/pull/69)

### 27 November 2026, 05:17 IST

Applied the bapX violet accent to primary buttons and keyboard focus indicators on Agents, Docs, and Privacy. The first deployed image containing the accent came from the subsequent web commit. [Accent PR #70](https://github.com/getwinharris/agency/pull/70) · [Commit PR #68](https://github.com/getwinharris/agency/pull/68)

- Desktop source version `0.1.0`
- Served SHA `dd39226022f924be13f8a71e09a3314dfa362f89`
- Image `sha256:e7fe76c92edb3710732217fbed6eb4a9f2c14a6a474ec11d5d7e9d41c6e6d801`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45911466661), attempt 1

### 27 November 2026, 04:53 IST

Restored the bapX wordmark and favicons across the first-party sites. Added landing-page paths to private Core setup and relevant MediaHub briefs. [PR #67](https://github.com/getwinharris/agency/pull/67)

- Desktop source version `0.1.0`
- Served SHA `52e35a30a4c7713e270a38016ca15510aa967d72`
- Image `sha256:e2a4a0785f146e9008a77348791ceea0b49bd9bef47b2c87828103044d8bf8c0`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45909151003), attempt 1

### 27 November 2026, 03:58 IST

Added exact-commit and image-digest verification for Hostinger deployments, with rollback to the preceding healthy release on a failed verification. [PR #66](https://github.com/getwinharris/agency/pull/66)

- Desktop source version `0.1.0`
- Served SHA `68974e17097444b5012518cfb1822cd1697e26ad`
- Image `sha256:bb6c559fec41dd9207b9097820cda75db03c4889ea269ceecad3645b2ef630ac`
- [Exact-main workflow and image manifest](https://github.com/getwinharris/agency/actions/runs/45903442268), attempt 1

### 27 November 2026, 03:01 IST

Launched the Agency [landing page](https://bapx.in/) and [Docs](https://docs.bapx.in/), [MediaHub](https://mediahub.bapx.in/) with seven case studies and persistent brief intake, and the signed-in [Admin](https://admin.bapx.in/) inbox and homepage editor. [PR #63](https://github.com/getwinharris/agency/pull/63)

- Desktop source version `0.1.0`
- Served SHA `ee1dde5fdca74b3222ab7f30f4d3f6e53ac0a7d1`
- Image `sha256:60673e5098b2bac78047548caf4a809e26fcae2d8ab3ada1bdb0440d8a632fe0`
- [Exact-main web build and registry publish](https://github.com/getwinharris/agency/actions/runs/45898407724/job/140177950575) · [App checks](https://github.com/getwinharris/agency/actions/runs/45898407743) · [Core checks](https://github.com/getwinharris/agency/actions/runs/45898407828), all attempt 1

## 31 December deployment checkpoints

These records show successful normal Public web rollouts and the release coordinator's six-host exact-revision HTTPS checks, not complete feature acceptance. Each digest is the published registry image in its workflow log. The deployment jobs for #215 and later explicitly report successful VPS verification; for the earlier checkpoints a fresh VPS last-good receipt was not independently accessible. The desktop source version in these commits is `0.1.0`; no native release is implied. Public checkout and customer hosting remain pending. Public page checks in the following snapshots refer to the [homepage](https://bapx.in/), [pricing](https://bapx.in/pricing/), [signup](https://bapx.in/signup/), [Account](https://bapx.in/account/) and [Docs](https://docs.bapx.in/), as applicable. A deployed source change whose affected production workflow was not accepted is recorded under [Pending](#pending), with its deployment receipt separately identified.

### 31 December 2026, 23:33 UTC — PR #206

Visitors on the [signup page](https://bapx.in/signup/) can use **Check availability again** when account creation is closed or temporarily unavailable. The availability request is bounded and a late success cannot reopen the forms; only an actual boolean `true` from the existing service enables the email-code flow. The exact reviewed candidate `c5b098d767f15f170466955d0062db27ec5575b6` passed [App](https://github.com/getwinharris/agency/actions/runs/53053680470), [inventory](https://github.com/getwinharris/agency/actions/runs/53053680463), [40 signup/profile tests and actual disposable Chrome at 1440×1000 and 390×844](https://github.com/getwinharris/agency/actions/runs/53053680464/job/164281832193) (tested merge `5cbc5b8d5844cb63113b6455e6e81e7d3e999972`). Those fixtures used the real closed retry; timeout and enabled email verification were synthetic, not external delivery. Independent live Chrome acceptance clicked **Check availability again** and returned to invitation-only status with the button enabled and no code fields shown. All six first-party HTTPS hosts served the exact revision; availability returned `emailCodeSignup: false`, anonymous profile access returned HTTP 401/no-store, and the three paid plans, 5 February 2027 (IST), neutral account wording and closed checkout remained unchanged. Public email-code signup and external mail delivery remain pending; no production account creation, code request or checkout activation occurred.

- Web revision `565f0ae56aaadf29de83ab454dca42e657395019`
- Published registry image `sha256:1cc6224fad95eacd6de2bee2757f45c9e9239aad37e8af70cd29f882480126a3`
- [PR #206](https://github.com/getwinharris/agency/pull/206) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53054482285/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53054482285/artifacts/18365994741) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53054482285/job/164289314964)

### 31 December 2026, 20:05 UTC — PR #221

A private, read-only member-to-publication preflight merged and the public web release served the exact new main. It rechecks the currently registered member UUID, protected workspace selection, operator-issued generation, selected SiteStore ownership/revision and revocation or replacement, without creating a public endpoint or granting hosting access. Exact source `7cb64ea6af45b894e80057314e7957b26abd9c6b` passed [192 Core tests](https://github.com/getwinharris/agency/actions/runs/53026277834/job/164191459924), including a real synthetic invitation/session and publication regression with removed/re-enrolled member denial, plus inventory and web checks. Verified scope remains `EntitlementUnavailable` until there is an authoritative settled paid plan; there is no authorization-success variant or production provider call. Independent live checks confirmed all six exact HTTPS revisions, three planned INR pricing cards, 5 February 2027 (IST), invitation-only signup, closed checkout and anonymous profile denial. No customer data was changed and no managed hosting was activated.

- Web revision `4ae73f2373c69e42c3eadb125998c0fa4c11beea`
- Published registry image `sha256:3d35f6c6a5dda725f1700d4b31b54b8766f62b5ebb008a62b08961edbb73e9db`
- [PR #221](https://github.com/getwinharris/agency/pull/221) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53028506190/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53028506190/artifacts/18356463362) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53028506190/job/164204794855)

### 31 December 2026, 19:47 UTC — PR #218

The feature-gated native hosting-read staging probe merged, and the exact public web revision was deployed. It is a disposable, loopback-only Linux example with pinned provider source and private test CA; it is not enabled in production, does not add a customer API route, and does not supply workspace or paid entitlement. Exact source `56fee44d4971dc164b52eea6a54669fe8df3d1b0` passed [191 Core tests](https://github.com/getwinharris/agency/actions/runs/53023343603/job/164181690571), inventory and public web gates. The separate actual native owner-bound fixture proved one authorized domain read and denied sibling owner/domain/command access, issuing only a bounded Agency receipt. No provider credentials or customer data were used in production, and managed Hosting CLI reads remain blocked. Independent live checks confirmed all six web host revisions, paid-only pricing, 5 February 2027 (IST), invitation-only signup, closed checkout and anonymous profile denial.

- Web revision `323676572aeaec51ead919eaf0e8f8709cb554b8`
- Published registry image `sha256:e45f273c6ce535259faef6e1fd8ed66628b0f27981f68d341f8019bfdf04186c`
- [PR #218](https://github.com/getwinharris/agency/pull/218) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53025960460/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53025960460/artifacts/18355996243) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53025960460/job/164196718554)

### 31 December 2026, 19:25 UTC — PR #217

The private, Linux-only Hestia site-read contract merged and the exact public web revision was deployed. It models a single authorized site receipt, active entitlement and grant, scoped provider-owner mapping, confirmed publication, bounded response validation and revocation/degradation checks. Exact source `26c8b38309b841af88e33335f6d38292f27e9c3a` passed [187 Core tests](https://github.com/getwinharris/agency/actions/runs/53020426942/job/164172007138), including eight contract regressions, plus applicable inventory and public web checks. The live web release contains this private source contract; no production provider read route, paid workspace authority, CLI managed read or Hestia installation was enabled. Independent live checks verified all six HTTPS revisions, the three INR pricing cards, planned 5 February 2027 (IST), invitation-only signup, closed checkout and anonymous profile denial.

- Web revision `a2f749ec33142c2b1a5528f0d0d739458f9ec9b8`
- Published registry image `sha256:26e6487c277e8d06780e66d42f69afb6500411af1bc785c467e7a95b4293d693`
- [PR #217](https://github.com/getwinharris/agency/pull/217) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53023146531/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53023146531/artifacts/18354641421) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53023146531/job/164187074878)

### 31 December 2026, 19:05 UTC — PR #220

Static site publication and serving validation was strengthened while preserving the static-only boundary. Final candidate `f4ebda208771810b6fdd071fc058b9fb14e641c3` passed [all 179 Core tests](https://github.com/getwinharris/agency/actions/runs/53018755821/job/164166431390), including the isolated publication regression, and applicable web and inventory checks. The exact production rollout completed and the release coordinator verified all six first-party HTTPS revisions, paid-only pricing, the planned 5 February 2027 (IST) launch, closed checkout, invitation-only signup and anonymous profile access denial. The publication regression was exercised with synthetic material in an isolated environment; no production customer site or live fixture was modified. This release does not establish a production dynamic publisher or customer hosting.

- Web revision `359da64a32642b6f4fc054fa65e144efda92bc19`
- Published registry image `sha256:d0731b72153da1caef46c3524c391465bdc82ce6d3dd76e4d411493fdd682247`
- [PR #220](https://github.com/getwinharris/agency/pull/220) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53020296131/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53020296131/artifacts/18353990023) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53020296131/job/164177573525)

### 31 December 2026, 18:19 UTC — PR #216

The public web release served the exact new main revision containing first-party Hosting command registration in the existing installed plugin registry and CLI SDK. [Exact App acceptance](https://github.com/getwinharris/agency/actions/runs/53012745304/job/164146378315) passed 61 build/typecheck tasks, 730 CLI tests (4 selected skips), 11 Hosting tests, and actual installed metadata/default-deny checks. The successful commands are `bapx-cli hosting capabilities --json` and `bapx-cli hosting describe hosting.publication --json`; managed `publication`, `status` and `list` remain blocked, even with forged context/selector, untrusted caller or plugin disable/re-enable. There were no credential settings or connector calls. A [separate isolated CLI/Core grant proof](https://github.com/getwinharris/agency/actions/runs/53011022759/job/164140587486), QA head `8d05242e20614ab1d4df5a7ed5c38e2e1800d310`, demonstrated the operator-issued site grant reading A's current selected publication, denial of sibling/foreign issuance, isolated B grant and revocation/forgery denial. This is not the source merged in #216 and does not imply paid workspace access, installed native package release, production Hestia or eligible customer hosting. Bind the authoritative authenticated member/workspace, plan entitlement and selected site grant before enabling managed reads. Independent web checks confirmed all six first-party hosts at the new revision, the three paid-only pricing cards, 5 February 2027 (IST), closed checkout and invitation-only signup (`emailCodeSignup: false`). This is a web rollout containing the source change plus an isolated installed-CLI test, not a public CLI/native package distribution or managed hosting activation.

- Web revision `c5fc13323426dd1a6eb97400a5aaa80e9dcd3521`
- Published registry image `sha256:f2a57665c805eaea93c57ca74430ec3e34404c85747b9ca30c01d6e798658266`
- [PR #216](https://github.com/getwinharris/agency/pull/216) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53013554395/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53013554395/artifacts/18349499397) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53013554395/job/164156213327)

### 31 December 2026, 18:02 UTC — PR #219

The obsolete Free Local offer was removed from the live homepage plan preview, Pricing cards and metadata. Independent Chrome and HTTPS source checks confirmed exactly Smart (₹500), Pro (₹2,000) and Max (₹5,000) monthly, with the previously documented site, person, shared-storage and separate mailbox allowances unchanged. Account creation wording is neutral: creating an identity does not include hosting or start billing. The planned date remains 5 February 2027 (IST), signup remains invitation-only (`emailCodeSignup: false`) and checkout is closed. All six first-party web health endpoints served the exact revision. The primary deploy job timed out connecting over SSH; its fresh-runner retry verified the VPS. This closes the public-copy discrepancy, not the broader entitlement, hosting or billing implementation.

- Web revision `f2e02e6d6161e46d6c51211934400c0972329f63`
- Published registry image `sha256:55ec37dcd5056029283fda73182901e59fc553ddf2104f2e56b4e42501fb89c5`
- [PR #219](https://github.com/getwinharris/agency/pull/219) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53010980121/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53010980121/artifacts/18349686689) · [Successful VPS retry](https://github.com/getwinharris/agency/actions/runs/53010980121/job/164148012430)

### 31 December 2026, 17:41 UTC — PR #170

The staged upstream-runtime adaptation merged and the public web release served the exact new main revision. It is based on v176 with selected later v218/v230 safety and compatibility changes; it is not a complete integration of the current upstream release. The [paired package rehearsal](https://github.com/getwinharris/agency/actions/runs/53006076438/job/164123987211) passed 144 focused tests and seven genuine packaged-server checks, including A→B→A on an established disposable database, committed state surviving a stopped process, preservation of thread/project/session/native IDs and events, additive schema retention, and rejection of an alternate WAL without changing its bytes. This demonstrates the tested source/runtime path in an isolated fixture, not a released native installer, production worker, customer hosting, or paid model access. Independent live checks confirmed all six first-party web host revisions, unchanged 5 February 2027 (IST) notices, invitation-only signup, closed checkout and the existing Docs records. Remaining upstream integration and actual managed runtime acceptance are separate.

- Web revision `09af1bf2354b068adebb9406885118080dc5ecfc`
- Published registry image `sha256:fd4f70f0fcb15d45255733880356d37a469ea066ad05aa638b8009c321645a42`
- [PR #170](https://github.com/getwinharris/agency/pull/170) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53008304601/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53008304601/artifacts/18348980247) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53008304601/job/164137973516)

### 31 December 2026, 17:14 UTC — PR #197

Docs now explains the paid-only launch planned for 5 February 2027 (IST), three approved plan allowances, seven prior web rollout receipts and separately pending hosting, signup and billing gates. The release coordinator independently checked the six first-party HTTPS hosts, live release-note heading “Paid cloud launch and availability,” all seven checkpoints, Cloud hosting guide, Smart/Pro/Max and checkout closed. Public signup availability remained HTTP 200, `emailCodeSignup: false`. Pricing's legacy Free Local card is separately tracked by #208; this was a documentation-only release, not hosting activation. The first deployment job timed out on SSH and scheduled a fresh runner; the retry verified the VPS.

- Web revision `2ea64882e0579c388c248396c3e33ee9f5310cbc`
- Published registry image `sha256:f431f42823a4140713b8279050b7dcdc8deff376b9af264de11595c522439c74`
- [PR #197](https://github.com/getwinharris/agency/pull/197) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53003927491/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53003927491/artifacts/18345718650) · [Primary connect retry](https://github.com/getwinharris/agency/actions/runs/53003927491/job/164124428888) · [Successful VPS retry](https://github.com/getwinharris/agency/actions/runs/53003927491/job/164124682207)

### 31 December 2026, 16:40 UTC — PR #215

The homepage, pricing and signup now show the planned public launch on 5 February 2027 (IST). Independent Chrome and HTTPS verification at approximately 16:41 UTC confirmed the same date, matching homepage metadata, temporary-account guidance with no automatic deletion promise, all six first-party hosts serving the exact revision, invitation-only signup and closed checkout. The public [signup availability endpoint](https://bapx.in/api/auth/signup/availability) returned HTTP 200 with `emailCodeSignup: false`. The earlier Free Local pricing card is still visible; removing it remains tracked by [#208](https://github.com/getwinharris/agency/issues/208). This notice does not activate a service or entitlement.

- Web revision `23ff970a62a7ca9d782a3ad7040720602214f015`
- Published registry image `sha256:1eb99e518e03ccf997c474494bf0323deaf82cda197d31087697428d3de71444`
- [PR #215](https://github.com/getwinharris/agency/pull/215) · [Public web run, attempt 3](https://github.com/getwinharris/agency/actions/runs/52995566294/attempts/3) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/52995566294/artifacts/18344533887) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/52995566294/job/164108232602)

### 31 December 2026, 14:56 UTC — PR #188

Read-only publication-status MCP route shipped. Guest POST to the canonical apex returned an empty 401, no-store; other host routes denied it. Authenticated production-issued disposable grant, selected-site A/B verification and revoke remain pending.

- Web revision `247fa62a93d50fac8c9bf5735bd1d696bcdc7f3a`
- Published registry image `sha256:530f25c0c7aa2a62412e24c028f8af6bc9c444e84e9828bc564cb0f5131c7fe2`
- [PR #188](https://github.com/getwinharris/agency/pull/188) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52981745929) · [Successful deployment](https://github.com/getwinharris/agency/actions/runs/52981745929/job/164056190629)

### 31 December 2026, 14:41 UTC — PR #181

Private inference authorization-policy changes shipped in the web image. Public inference remained unavailable; the configured ceiling does not establish remaining spend, provider dispatch, or a running worker's acceptance.

- Web revision `d7f29fef5396e3fb5abed8007102f0a2a18378d1`
- Published registry image `sha256:50eb1365275e55972436bd78b58ef9a76fd962ff0008697ef7af584785ea4d32`
- [PR #181](https://github.com/getwinharris/agency/pull/181) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52981640571) · [Successful deployment](https://github.com/getwinharris/agency/actions/runs/52981640571/job/164048919383)

### 31 December 2026, 14:02 UTC — PR #202

Operator-only Stripe Test status and INR price-check code shipped in the web image. A signed-out billing request returned 401; no real Stripe Test account, checkout, live collection or paid access was verified.

- Web revision `b3a5de86abe120d88aa8f1eabcaccb936847faf4`
- Published registry image `sha256:03f20124b903aed3189fa2720bcfb593041ce507be91ec3cc710768069def54a`
- [PR #202](https://github.com/getwinharris/agency/pull/202) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52974914777) · [Successful deploy retry](https://github.com/getwinharris/agency/actions/runs/52974914777/job/164029602114)

### 31 December 2026, 13:47 UTC — PR #177

CLI source and regression tests retain the explicitly selected Cloud child model. The public web image served the revision; the actual installed linked Local-to-Cloud agent run remains unverified.

- Web revision `536c0997476ab0c9c3c0d68872fab159aedb2d88`
- Published registry image `sha256:7f9d4420a01353bee91953ca96097fea6974c434ecf3cf2f6ff1deb9887983c7`
- [PR #177](https://github.com/getwinharris/agency/pull/177) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52972246143) · [Successful deployment](https://github.com/getwinharris/agency/actions/runs/52972246143/job/164022715109)

### 31 December 2026, 13:33 UTC — PR #207

App PR CI now enforces the plugin SDK compatibility-version gate. The public web rollout and invite-only signup entry were checked; this is a source/CI change, not a native installer release.

- Web revision `0130692b87625870342ba4a303372365ebe6c75e`
- Published registry image `sha256:b40e10ee46e226631957fd9b1dd33b484ddba5b0f5adf633c9a2b33856c03963`
- [PR #207](https://github.com/getwinharris/agency/pull/207) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52970685994) · [Successful deployment](https://github.com/getwinharris/agency/actions/runs/52970685994/job/164016061641)

### 31 December 2026, 13:19 UTC — PR #213

Evidence-only documentation update: records the two already verified 23 December web releases. The release coordinator reopened the live Docs release timeline; this is not a second product release.

- Web revision `23265db1c8adc8c4873eadfce2eb9135e00d6e36`
- Published registry image `sha256:8ce1304f3361fa14b42c8f1c79e2daf0fc00ef8057f9117f49986d571e660483`
- [PR #213](https://github.com/getwinharris/agency/pull/213) · [Public web run](https://github.com/getwinharris/agency/actions/runs/52969918338) · [Successful deployment](https://github.com/getwinharris/agency/actions/runs/52969918338/job/164009088898)

An additional independent HTTPS check at about 15:45 UTC confirmed the six first-party hosts at `247fa62a93d50fac8c9bf5735bd1d696bcdc7f3a`, canonical anonymous MCP POST empty 401 and `Cache-Control: no-store`, anonymous Admin billing GET 401, and public inference POST 404. These are routing and access-denial receipts only; no private grants or customer data were used.


## Pending

- **Idle sandbox drain after a cleaned-up lost session — authenticated runtime acceptance pending.** [Agency #239](https://github.com/getwinharris/agency/pull/239), exact `586e28d2514d6eff8fd44b07cfffcd897f1f67d2`, narrows Core's drain check: a failed or process-lost session whose native handle and recorded PID are absent may stop blocking drain solely because its retained selected close receipt has status `unknown` or `unknown_after_restart`, provided no active release, request, native turn, queued work, compaction, rewind, continuation, pending interrupt or separately unsettled receipt remains. The close receipt, saved session state, history and native identity are retained; the session is not resumed. Global background/transfer/report checks and other-session blockers are unchanged. The [actual isolated baseline regression](https://github.com/getwinharris/agency/actions/runs/53206500912/job/164765324892) returned `session_busy` for the deliberately seeded cleaned-up lost close. Exact [Core acceptance](https://github.com/getwinharris/agency/actions/runs/53210946064/job/164779401617) passed 211 library and 55 integration tests, 64 of 65 synthetic HTTP fixture cases (one intentional skip), including drain/restart and restored receipt/native identity with no new turn. [Public web/sample](https://github.com/getwinharris/agency/actions/runs/53210946016) and [inventory](https://github.com/getwinharris/agency/actions/runs/53210946022) passed. No authenticated production sandbox lifecycle, actual compute savings, paid hosting capacity or customer activation was exercised.

  **Deployment-only receipt (PR #239; authenticated runtime acceptance pending).** The exact VPS web rollout was verified. Independent checks confirmed all six first-party HTTPS health revisions and the live pricing page in Chrome. No authenticated production sandbox drain or restart was exercised, and no customer runtime, dynamic worker, mail/DNS, signup/checkout or paid hosting activation is established by these observations.

  - Web revision `3be02796a7b582a7702c0359c8db516060875545`
  - Published registry web image `sha256:4ccc2547242ae8e64ec2479d9c78c593542cca28d5c5616eb99617b58813be8e`
  - [PR #239](https://github.com/getwinharris/agency/pull/239) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53213254913/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53213254913/artifacts/18430424977) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53213254913/job/164792436491)

- **Rejected Codex prompt queue — matched terminal hold, real-account acceptance pending.** [Agency #224](https://github.com/getwinharris/agency/pull/224), exact `bb9b726980d6a407d733ef9edc0aeac81b9dc01a`, records a Stop receipt before settling a matched failed Codex prompt with a typed unauthorized terminal result, even if the session was archived. The rejected prompt is not replayed, and remaining request IDs stay paused through restart and archive/restore. A generic releasing Resume is denied because matching login email and plan type do not establish the original billing workspace; the user can inspect the queued work, cancel it, or explicitly issue it in a new session. Ordinary Stop/Resume and unrelated sessions remain unchanged. [Exact Core tests](https://github.com/getwinharris/agency/actions/runs/53153482569/job/164597735912) passed 210 library and 55 integration tests, 63 native synthetic fixture cases (one previous-binary-specific case was intentionally skipped in that run), and both subsequent candidate→previous→candidate rollback cases. This refusal requires Core containing #224. The old binary does not enforce the new refusal and may release held work after rollback; restore a Core containing the fix before handling that queue, then use inspection, cancellation or a new-session reissue rather than generic Resume. No real account, provider billing-workspace proof, compaction authorization or native client release is established.

  **Deployment-only receipt (PR #224; real-account acceptance pending).** The exact VPS web rollout was verified. Independent checks confirmed all six first-party HTTPS revisions, planned 5 February 2027 (IST), three INR paid plans, bring-your-own agent plan/key wording, invitation-only signup with availability false, closed checkout, and anonymous profile (401/no-store) and DNS (404/no-store) denial. No production Codex account or rejected queue was exercised.

  - Web revision `a73c1f637ff9bf44ef4477db66859d10d0ec3b09`
  - Published registry web image `sha256:30a15810f8dcf92aa4b560f3d6ffe15e490f28dd54607911655d7496a324ced0`
  - [PR #224](https://github.com/getwinharris/agency/pull/224) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53155697962/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53155697962/artifacts/18409275546) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53155697962/job/164610038745)

- **Private Hestia-derived mail staging package — source deployed, existing-VPS acceptance pending.** [Agency #235](https://github.com/getwinharris/agency/pull/235), exact `5bf41bf40f76ca1bdd559c5688dcf3e6c749c5fb`, passed the [disposable native staging job](https://github.com/getwinharris/agency/actions/runs/53116584493/job/164482132247), [inventory](https://github.com/getwinharris/agency/actions/runs/53116584601), [App](https://github.com/getwinharris/agency/actions/runs/53116584563) and [Public web/sample](https://github.com/getwinharris/agency/actions/runs/53116584511); all nine review threads were resolved. The locally built immutable stage image `sha256:e4cd30f63965ccd522c68b1c4876b7da823e803864c19b8a1ed03376401239cc` is not a published or installed runtime. The fixture verified immutable-image selection, paired bounded private state, network-none with no ports, read-only root, 1 CPU/256 MiB/64 PID limits and actual zero swap; observed 24.47→23.25 MiB and eight processes are fixture observations, not capacity guarantees. Strict local TLS, same-tenant delivery and owned-file access passed; plaintext authentication/DATA, sender/relay/foreign-tenant access and tenant access to auth hashes, TLS key and native administration were denied. A native quota-deferred queue item survived full container replacement and retried once after freeing synthetic filler. Graceful TERM stopped intake and drained a held native queue runner; a separate timeout failed closed without restart, with the pending message recovered on explicit replacement. This is not abrupt-crash exactly-once delivery or a production availability SLA.

  **Deployment-only receipt (PR #235; private-stage installation and acceptance pending).** The source merged and the exact VPS web rollout was verified. Independent live checks confirmed all six first-party HTTPS revisions, three INR paid plans, planned 5 February 2027 (IST), invitation-only signup, disabled checkout, availability false, and anonymous profile/DNS denial. No private mail container was installed on the existing VPS and no external SMTP, actual support inbox, production mailbox migration, public DNS/TLS, signup/recovery or paid activation was exercised.

  - Web revision `6e7ea6ba7764cb6ffebf9400f1516f2826d69e20`
  - Published registry web image `sha256:5b23ad3d2c1f2c8a36dc69bad010a12bf5617363c2a73760511417bc091dec88`
  - [PR #235](https://github.com/getwinharris/agency/pull/235) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53117365846/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53117365846/artifacts/18393820365) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53117365846/job/164489609521)

- **Operator DNS owner observation — deployed source, signed-in acceptance pending.** [Agency #234](https://github.com/getwinharris/agency/pull/234) adds `answerScope: direct|indirect|none` to the existing read-only Admin Domains inspection. Exact, case-insensitive record owners are distinguished from replies through CNAME/DNAME aliases; an exact CNAME describes the alias record itself. A cached recursive answer, or its absence, is not proof of customer-domain control, ingress, TLS or mail delivery. Exact candidate `efe1197ef49063844646bfe2be5411434feedc6d` passed [209 Core library tests, 55 integration tests and all disposable checks](https://github.com/getwinharris/agency/actions/runs/53107937941/job/164455201813), including synthetic direct, alias, wrong-owner, absent and failed responses; [43 web regressions and disposable signup/profile browser checks](https://github.com/getwinharris/agency/actions/runs/53107938014/job/164455202910), [App](https://github.com/getwinharris/agency/actions/runs/53107937932) and [inventory](https://github.com/getwinharris/agency/actions/runs/53107937938) passed. No ownership reservation, public DNS challenge, provider write, certificate issuance or domain activation was added.

  **Deployment-only receipt (PR #234; signed-in operator acceptance pending).** The exact VPS web rollout was verified. Independent live Chrome confirmed the [guide's owner/alias limitation](cloud-hosting.md#connect-a-custom-domain); all six first-party HTTPS revisions were exact, anonymous DNS inspection returned 404/no-store and profile access returned 401/no-store. Signup availability stayed false, with the paid-only launch plan unchanged. Authenticated production DNS inspection was not exercised; no real customer domain, DNS or mail was changed.

  - Web revision `7d9685f135b52d3e3e7b683ec1b2973efb2ee2ac`
  - Published registry image `sha256:daf6f9c31099f0c62d78337ba0962c2e90f493c15498ff2379c7eae9eeed9c6e`
  - [PR #234](https://github.com/getwinharris/agency/pull/234) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53109325618/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53109325618/artifacts/18390027056) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53109325618/job/164464129031)

- **Demand-driven dynamic hosting — two-site isolated scale-zero acceptance.** QA-only [Agency #233](https://github.com/getwinharris/agency/pull/233), exact `24c323f0d51729a0421a5f094cbe1f1d10701a21`, passed the [disposable shared-worker job](https://github.com/getwinharris/agency/actions/runs/53109623372/job/164460426776). Two separately scoped fictional sites shared one actual host-wide worker slot; static/denied routes left worker count zero, ten concurrent cold requests received the same TLS revision and started one worker, and an in-flight request held its worker through two idle intervals. The peer retried only after confirmed reap; distinct private enquiries/sessions survived A→B→A rollback and later wakes, and seven workers were reaped. Observed cold starts were 497–981 ms in this fixture, not a service SLA. This does not enable production worker scheduling, native customer hosting, commercial entitlement, extra VPS or microVM/KVM services.

- **Lightweight Hestia-derived mail — isolated mail-only acceptance.** QA-only [control-panel #15](https://github.com/getwinharris/bapX-control-panel/pull/15), exact `790a0af86aa4172312fd24756667863f3e477cda`, passed the [mail-only disposable job](https://github.com/getwinharris/bapX-control-panel/actions/runs/53108876427/job/164458104859), [Docs Test](https://github.com/getwinharris/bapX-control-panel/actions/runs/53108876411) and [Lint](https://github.com/getwinharris/bapX-control-panel/actions/runs/53108876416). The fixture reused reviewed stable Hestia `d84cc0afba6e5ee785009aa04569d8a017e86a4a` local Exim/Dovecot/account/Maildir/quota behavior without the full panel or its web, SQL, FTP, DNS, POP3 or antivirus daemons. Strict local TLS delivery to synthetic support/sender accounts, relay/unknown-address/spoof/foreign-tenant denial and a native 1 MiB quota-deferred queue all passed. Container replacement preserved private inboxes and the exact queue; freeing synthetic filler allowed that queue item to complete once, with the sibling unchanged. This is not an existing-VPS installation, mailbox migration, external SMTP/public DNS/PTR/TLS, final bounce SLA, real support inbox, signup/recovery activation or paid mailbox entitlement.

- **Remote child result delivery before self-archive — deployed source, remote workflow acceptance pending.** [Agency #231](https://github.com/getwinharris/agency/pull/231) adapts an upstream v231 relay guard: a self-archiving child with a remote parent defers its archive report until its owed turn result has a settlement receipt. Successful delivery or terminal refusal settles the result; retryable failure does not. The [baseline regression](https://github.com/getwinharris/agency/actions/runs/53065214302/job/164319512101) reproduced the premature archive failure (207 library tests passed, one failed). Exact candidate `a3e53909fb87a75c12a5f05b7cd4ad77c33e7961` passed [208 library and 55 additional integration tests, plus all disposable Core checks](https://github.com/getwinharris/agency/actions/runs/53065815668/job/164321452902), [Public web](https://github.com/getwinharris/agency/actions/runs/53065815669) and [inventory](https://github.com/getwinharris/agency/actions/runs/53065815670). Synthetic journal tests covered delivery/refusal, retry and restart before and after settlement, unrelated receipt, standalone archive and visible sibling. This is local source/journal acceptance, not a real remote-parent network test, a native installer release or complete upstream sync.

  **Deployment-only receipt (PR #231; remote workflow acceptance pending).** The source merged and the exact VPS web rollout was verified. Independent live checks confirmed all six first-party HTTPS revisions, 5 February 2027 (IST), three paid plans, invitation-only signup with retry, closed checkout, availability false and anonymous profile denial (HTTP 401/no-store). No real remote parent, authenticated production account or hosted customer operation was used.

  - Web revision `e20df473ba23c53b36cfaf03b8f1a370aecc9e7b`
  - Published registry image `sha256:e10a3e287e16484f6436d25dcbb07d84d0e3c5fee539710d32df77328af5fe1c`
  - [PR #231](https://github.com/getwinharris/agency/pull/231) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53067430695/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53067430695/artifacts/18373510697) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53067430695/job/164332330681)

- **Node Git hosting — isolated HTTPS edge acceptance; production runtime pending.** Separate QA-only [control-panel #14](https://github.com/getwinharris/bapX-control-panel/pull/14), exact `18d7f0a666bf111821f9c60c618a80a79b04f23c`, passed [focused acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53060980561/job/164305646059), [Docs Test](https://github.com/getwinharris/bapX-control-panel/actions/runs/53060980589) and [Lint](https://github.com/getwinharris/bapX-control-panel/actions/runs/53060980554). It used publisher-signed stock Hestia 1.10.11 packages, a verified official Node 24.18.0 image (`sha256:d45d78e7929b46875bbd4e29bea672d5bc48186c6c3588306521c815e78352d6`) and genuine MIT Microsoft sample Git revisions A `d639e085433a8660aecf191c3662ad9280fb70f7` and B `b2a2c856ffd3f0cec07caaadf3bb286da8a45f27`. Hestia handled strict local HTTPS through an operator-owned per-site socket; each separate non-root Node app had its own isolated network namespace, shared only with its constrained relay, with no host port or cross-tenant mounts. The fictional Smart, Pro and Max tenants served genuine A→B→A responses, recovered after crash/restart, retained a newer synthetic private marker and left same-owner, other-tenant, static and PHP siblings unchanged. All 80 strict local HTTPS probes passed (68 expected 200, nine 404 for private source/storage paths, three 502 on crash rather than foreign fallback); wrong owner/revision and forged Host/SNI were denied, native rebuild retained socket ownership, and all fixtures were removed. This is not a native Hestia Node app manager, production runtime/route, zero-downtime guarantee, kernel quota, actual database migration, public DNS/TLS, paid entitlement or customer activation.

- **Stripe event reconciliation — synthetic test evidence only.** [Agency #203](https://github.com/getwinharris/agency/pull/203), exact `4135206a44be5fba6bb78b02b7a0a99fff48dba5`, adds a Test-shaped loopback fixture and evaluation, not a production ledger or entitlement issuer. All [five signed-event fixture tests plus Core integration checks](https://github.com/getwinharris/agency/actions/runs/53054809397/job/164285505938) passed: signature/workspace denial, concurrent replay, matching the current synthetic subscription rather than event order, rejecting paid labels or mismatched collection, and previously collected subscriptions with proven credit-covered renewals. [Public web/sample](https://github.com/getwinharris/agency/actions/runs/53054809351) and [inventory](https://github.com/getwinharris/agency/actions/runs/53054809353) passed. No Stripe credentials, provider API, actual payment, public webhook, checkout, customer data or paid grant were used. Real Stripe Test acceptance, merchant readiness and authoritative settled workspace entitlements remain under [#198](https://github.com/getwinharris/agency/issues/198); private hosting preflight still cannot grant paid access.

  **Deployment-only receipt — 31 December 2026, 23:51 UTC (PR #203).** The test/evaluation source merged and the normal exact VPS web rollout was verified. All six first-party HTTPS revisions, three paid plans, 5 February 2027 (IST), invitation-only signup with retry, disabled checkout, availability false and anonymous profile denial remained verified. This release does not enable production billing, payment or hosting.

  - Web revision `6681609b07eb1a16b9cd3b26e0822cc27cb116c3`
  - Published registry image `sha256:c42aabc9ee6add2b87a19fe249dfee9fb9a304765e3116cbeb5be5a5c6ced8d6`
  - [PR #203](https://github.com/getwinharris/agency/pull/203) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53056317897/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53056317897/artifacts/18368520564) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53056317897/job/164295711167)

- **Managed release transaction boundary — deployed source, activation pending.** [Agency #226](https://github.com/getwinharris/agency/pull/226) adds a private per-site writer lock, immutable manifest preparation and durable release intent. A pending intent fences the ordinary same-site writer; recovery requires readback rather than another write, and compare-select protects the selected revision. The existing static owner/current/revision format remains unchanged. Exact reviewed source `c860711b2c35282bc2091544b309dffe78f1fcd0` passed [206/206 Core library tests and all disposable integration checks](https://github.com/getwinharris/agency/actions/runs/53050209427/job/164270440146), [Public web](https://github.com/getwinharris/agency/actions/runs/53050209494) and [inventory](https://github.com/getwinharris/agency/actions/runs/53050209430). Separate [#228 binary compatibility acceptance](https://github.com/getwinharris/agency/actions/runs/53047001397/job/164259946677) pulled the previous exact registry image `sha256:bdca0ee0310da2b13dc58ce124464f3aa3745734f555ac4b4cdf65f6a12472f0` and built candidate `b559be8de92e59c84d1b8d33cb72b6605ce98673`. Old→candidate→old publication on one disposable private volume as UID/GID 10001:10001 served A→B→A′, preserved immutable revisions, an unrelated sibling and the same private lock. This tested sequential binaries with no pending managed intent, not downgrade during an intent, out-of-band writer fencing or native/Agency atomic visibility. No production provider or paid authority, new route, native install or managed hosting activation is established.

  **Deployment-only receipt — 31 December 2026, 23:12 UTC (PR #226).** The internal source merged and the exact VPS web rollout was verified. Independent live checks confirmed all six first-party HTTPS revisions, the 5 February 2027 (IST) notice, three paid plans, invitation-only signup, closed checkout, prior Docs receipts and anonymous profile denial. No authenticated customer or native hosting operation was used.

  - Web revision `2e14321f38d7317fd8f8e8e3c8cbf6a45898091d`
  - Published registry image `sha256:eb506e3ffefc0f6d3c654fe1612e241980bef957a46d962f7055883e7826feb6`
  - [PR #226](https://github.com/getwinharris/agency/pull/226) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53051853543/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53051853543/artifacts/18365448996) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53051853543/job/164281474272)

- **Stable hosting dependency source pin and runtime evidence — activation pending.** [Agency #225](https://github.com/getwinharris/agency/pull/225) replaces the previous alpha-era source pin with Hestia 1.10.11 and the reviewed one-line Maildir quota overlay at exact `d84cc0afba6e5ee785009aa04569d8a017e86a4a`. The private read contract requires independently verified official package and active runtime provenance; source selection and disposable fixture evidence are never provider authority. The exact reviewed candidate `f366d1d5178a6df38a21ccca00c638f8da6de2f7` passed [195 Core unit tests, including 15 focused provider tests](https://github.com/getwinharris/agency/actions/runs/53040459159/job/164238362761), including provenance mismatch, fixture refusal and runtime drift, plus [inventory](https://github.com/getwinharris/agency/actions/runs/53040459173) and [Public web](https://github.com/getwinharris/agency/actions/runs/53040459192). There is no production runtime evidence issuer, installed-provider configuration or credential, paid access, new provider route, or enabled managed Hosting CLI operation. No native package was released; the separate Windows packaging report did not pass.

  **Deployment-only receipt — 31 December 2026, 21:49 UTC (PR #225).** The source merged and the exact VPS web rollout was confirmed. The six HTTPS revisions, date, three paid plan cards, invite-only signup, disabled checkout and anonymous profile denial remained verified. This is not live provider acceptance or a Hestia install.

  - Web revision `50551f2fed88f16e88e53845b6a48cbb0b7dee3f`
  - Published registry image `sha256:bdca0ee0310da2b13dc58ce124464f3aa3745734f555ac4b4cdf65f6a12472f0`
  - [PR #225](https://github.com/getwinharris/agency/pull/225) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53041975503/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53041975503/artifacts/18361004493) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53041975503/job/164249146909)

- **Room fork transfer safety — deployed source, private workflow acceptance pending.** A further bounded upstream safety adaptation [Agency #223](https://github.com/getwinharris/agency/pull/223) hardened fork snapshot handling while retaining ordinary edits and nested repository revisions. Five isolated differential cases and [15 fork transfer/snapshot regression tests](https://github.com/getwinharris/agency/actions/runs/53036477692/job/164225261540) passed on reviewed candidate `805eab098fdaf737096e67dd40c2a0ec8439b46e`; [Public web](https://github.com/getwinharris/agency/actions/runs/53036477728) and [inventory](https://github.com/getwinharris/agency/actions/runs/53036477739) also passed. This is not a full upstream sync, native installer release or acceptance of a production customer's fork operation.

  **Deployment-only receipt — 31 December 2026, 21:12 UTC (PR #223).** The source merged and the exact web revision was verified on the VPS. Independent live checks confirmed the six first-party HTTPS revisions and the planned 5 February 2027 (IST) launch, three paid plans, gated signup and closed checkout; anonymous member profile access remained denied. No authenticated production fork workflow or customer data was used.

  - Web revision `6afc6b1f127ef7db21c2d6b31985d3f66e626f0e`
  - Published registry image `sha256:a713bc938334d8d7e47f0ebcb74e7591b97f9af76211ac9e29f065ab50e09ab6`
  - [PR #223](https://github.com/getwinharris/agency/pull/223) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53037179915/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53037179915/artifacts/18360485870) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53037179915/job/164233578832)

- **Official stock package repeat and native hosting writes.** Separate [control-panel #12](https://github.com/getwinharris/bapX-control-panel/pull/12) at exact `5db79816a8b08daa71bd7a4322558a82e025b430` passed [disposable official-package acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53036697648/job/164225985336). It verified the publisher-signed Ubuntu 26.04 amd64 APT metadata and four exact archives, installed only the three verified stock service packages (Hestia 1.10.11, nginx 1.30.9 and PHP 8.5.14), verified the terminal archive without installing it, and applied the reviewed one-line Dovecot 2.4 Maildir quota overlay. Runtime package contents and the overlay were checked again after testing. Real local owner-scope/API receipt, native mail queue recovery for fresh and synthetic stale-cache mailboxes (each delivered exactly once), sixteen unrelated strict local HTTPS probes, all three Smart/Pro/Max static Git publish/rollback fixtures and the native PHP-FPM 8.5 rollback/isolation fixture passed. Above-total mail was deferred-not-final; no final-bounce or external delivery claim. Publisher archive verification is not an independent reproducible build claim.

  [Control-panel #13](https://github.com/getwinharris/bapX-control-panel/pull/13) at exact `6a5f9053be73a95ad43954754ade370389b70092` passed its [isolated owner-bound native write acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53038614745/job/164232272150) on those signed stock packages, with exact private staged Agency source. Non-administrator scoped native writes served A→B→A over strict local HTTPS, retained a newer private write, left same-owner sibling and other tenant unchanged, denied invalid scope and revoked access, and blocked a partial failure. A deliberately discarded receipt was retried by readback with zero additional native writes; this was not a simulated network failure or proof of production atomicity. Neither test activates hosting, proves kernel quota or settled commercial entitlement, changes the existing VPS, nor proves public DNS, external email, Node hosting or production dynamic publishing.

- **Hosting control-panel dependency.** The offline Hestia source inventory is merged in the separate [control-panel repository](https://github.com/getwinharris/bapX-control-panel/pull/2) at `7ce6df1281e149b6c9e40fd60ef21e70b73c8fa8`. The exact PR source passed eight inventory tests, lint and documentation checks, plus the disposable BATS suites: [nginx](https://github.com/getwinharris/bapX-control-panel/actions/runs/52992717053/job/164079110291) 495 passed / 23 skipped, [nginx + Apache](https://github.com/getwinharris/bapX-control-panel/actions/runs/52992717053/job/164079110648) 493 passed / 25 skipped, zero failures in either suite. [Main Test](https://github.com/getwinharris/bapX-control-panel/actions/runs/52998539016) and [main Lint](https://github.com/getwinharris/bapX-control-panel/actions/runs/52998539053) also passed. This records source and disposable-container evidence only, not an Agency deployment or an installation on the existing VPS.

- **Hosting dependency and local mail.** The source-only upstream dependency and local-mail fixture are now merged as [control-panel #1](https://github.com/getwinharris/bapX-control-panel/pull/1) and [#3](https://github.com/getwinharris/bapX-control-panel/pull/3), source merge checkpoint `127d94bc8de3511ed1bc125e0403b051137732c6`; [main Test](https://github.com/getwinharris/bapX-control-panel/actions/runs/53007063966) and [Lint](https://github.com/getwinharris/bapX-control-panel/actions/runs/53007064014) passed. [Disposable nginx](https://github.com/getwinharris/bapX-control-panel/actions/runs/52997474757/job/164095063152) and [nginx+Apache](https://github.com/getwinharris/bapX-control-panel/actions/runs/52997474757/job/164095062813) both installed local packages and passed loopback authenticated SMTP delivery to exact IMAP inbox, 1 MiB quota and oversize IMAP APPEND rejection, separate tenant mailbox/panel denial and no web-service restart during provisioning. Stock BATS results: 745 passed/26 skipped and 744 passed/27 skipped (771 each, zero failures).

- **Native owner-scope and stock mail recovery.** The dedicated [stable-source experiment #4](https://github.com/getwinharris/bapX-control-panel/pull/4) passed native owner-scoped API and bounded Agency callback in two disposable runs ([first job](https://github.com/getwinharris/bapX-control-panel/actions/runs/53006221839/job/164124477681), [second job](https://github.com/getwinharris/bapX-control-panel/actions/runs/53008609865/job/164132529909)). Both full runs were red: the first stopped before SMTP at its synthetic network guard; the second observed quota-deferred-not-final (not a definitive SMTP rejection), preserved existing mail, delivered another small message, and passed ten strict HTTPS probes, but failed the earlier assumed permanent rejection requirement. A third [queued-recovery run](https://github.com/getwinharris/bapX-control-panel/actions/runs/53010761398/job/164139722600) reproduced native owner-scope and actual recoverable quota defer, but forced retry after freeing space did not deliver the exact message within its observation window and one unrelated HTTPS sample failed. This is a real failed stock-recovery/continuity acceptance, not proof that quota recovery is solved. The subsequent [stock diagnostic](https://github.com/getwinharris/bapX-control-panel/actions/runs/53013287077/job/164148159569) identified stale shared Maildir accounting on Dovecot 2.4.2: after synthetic filler expunge IMAP reported 1 KiB and physical messages 762 bytes, while the quota cache remained 711,504 bytes; stock retry and targeted quota recalc deferred again. Preserving only the generated synthetic cache let native recreation settle the exact queue message and returned matching 427,504-byte cache/physical counts. Twelve strict unrelated HTTPS probes passed, but the overall diagnostic correctly failed because manual intervention is not a stock pass. The [minimal isolated Maildir candidate #7](https://github.com/getwinharris/bapX-control-panel/pull/7) then passed [actual focused acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53015567770/job/164155768100) at exact experiment `cc0e0ea141d3e6ba1fb38187130f656bd9be0a17`, stable source plus one-line `fe552f1e`. Installed Dovecot 2.4.2 effective Maildir driver moved fresh IMAP use 695→1 KiB and aligned cache/physical bytes 711,504→762 after expunge. Native retry delivered and completed the original queue ID once, with quota enforced and original mail retained. A separate synthetic stale-cache mailbox was repaired by targeted native quota recalculation and the same queued item delivered once; sibling mail remained isolated. Eighteen strict-CA unrelated HTTPS probes, including cleanup, passed. A message larger than the total quota can still be deferred-not-final; final bounce/SLA is unverified. [Source-only PR #8](https://github.com/getwinharris/bapX-control-panel/pull/8) then merged at panel main `ab8ef416538aeee2e15b65be927fdfea2ddcacfd`. Its full BATS matrix passed: [nginx](https://github.com/getwinharris/bapX-control-panel/actions/runs/53017513882/job/164162249612) 745 passed/26 skipped and [nginx+Apache](https://github.com/getwinharris/bapX-control-panel/actions/runs/53017513882/job/164162249334) 744 passed/27 skipped (771 each, zero failures), both with the actual local SMTP/IMAP quota fixture. [Main Test](https://github.com/getwinharris/bapX-control-panel/actions/runs/53025794479) and [Lint](https://github.com/getwinharris/bapX-control-panel/actions/runs/53025794323) passed. A separate [official stable 1.10.11 focused candidate #9](https://github.com/getwinharris/bapX-control-panel/pull/9), exact `883cc6c7e5f98d16a23cba361e29d673d06343c5`, passed [actual isolated native acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53025903182/job/164190217020). It installed local Hestia 1.10.11 packages from the exact candidate source `d84cc0afba6e5ee785009aa04569d8a017e86a4a`; the source inventory recorded 528 commands and 11 BATS sources. Strict private-CA owner/domain/command scope and the bounded Agency receipt passed. Installed Dovecot 2.4.2 effective Maildir driver retained native quota alignment and delivered both fresh and synthetic stale-cache queued messages exactly once after recovery, with originals and sibling mailbox retained. Sixteen unrelated HTTPS probes including cleanup passed. Above-total mail may still be deferred-not-final; final nondelivery/SLA and external SMTP remain unverified. The provider source pin remained unchanged at that experiment; the later #225 source update does not install the provider. There is no production install, existing customer migration or external delivery claim. No production Hestia installation, public SMTP/MX/TLS, external support inbox, customer mailbox/hosting or activation is established.

- **Three-plan static hosting acceptance.** The isolated [control-panel experiment #5](https://github.com/getwinharris/bapX-control-panel/pull/5), exact candidate `2071e94b449c791d4e25ff14514f8d0be254179f`, passed its [native package and Agency publication job](https://github.com/getwinharris/bapX-control-panel/actions/runs/53011468430/job/164142099534) using pinned Hestia `6e1d84cb`, Agency `2ea64882`, the MIT StartBootstrap Bare static project at A `9e17b374` and synthetic B `641efb29`. Each fictional Smart, Pro and Max tenant served exact immutable A→B→A bytes over strict local HTTPS; its native selected docroot rolled back while post-B synthetic private business data was retained, and sibling publication/HTTPS/data receipts were unchanged. The native site limits 1/10/25 denied the additional site, and a measured 3 MiB synthetic private marker prevented an under-usage downgrade to 1 MiB. Scaled native fixture storage 64/128/256 MiB is not the planned 5/25/62.5 GB workspace allowance or proof of kernel quota. Wrong-owner and private-file negatives and cleanup passed. This is actual isolated static Git hosting acceptance only, not a deployed customer service, paid plan entitlement, PHP/Node runtime, external custom domain or public certificate proof.

- **Native PHP hosting acceptance.** Separate isolated [control-panel experiment #6](https://github.com/getwinharris/bapX-control-panel/pull/6), exact candidate `85aeb594a2a21ea4308828919773aa6d010743ba`, passed [native PHP-FPM 8.5 acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53014800952/job/164153223739) at 18:23 UTC using Hestia `6e1d84cb`, Agency static sibling `2ea64882`, the MIT PHP sample A `df425ea6` and synthetic B `0ecaf02c`. Native A→B→A dynamic responses over strict local HTTPS, selected PHP root and tenant pool, open_basedir and cross-tenant denials, retention of a newer private write, unchanged independent static sibling and cleanup passed. Agency's current publication primitive remains static-only; no production dynamic publisher, external database, Node runtime, public domain/certificate or paid customer hosting is proven.

- **Stable three-plan static and native PHP repeat.** The separate [official stable candidate experiment #10](https://github.com/getwinharris/bapX-control-panel/pull/10), exact `8b0541633ce29397d82e98d584b927a04508c1ae`, passed [one disposable native install and combined acceptance](https://github.com/getwinharris/bapX-control-panel/actions/runs/53028130844/job/164197612884) using Hestia 1.10.11 candidate `d84cc0af` and the exact Agency publication binary built from `323676572aeaec51ead919eaf0e8f8709cb554b8` (SHA-256 `ba64229071e33233204818aec211193cca3e48e3e80641f74f65e6c2ddb857ad`). All three fictional tenants again passed strict local HTTPS immutable A→B→A, native site cap 1/10/25 and logical storage downgrade denial, newer private data and sibling isolation; PHP-FPM 8.5 likewise passed actual dynamic responses, rollback, path/tenant confinement and independent static sibling checks. All synthetic state was cleaned. Native logical quota is not kernel quota; no commercial entitlement, production dynamic publisher, public DNS/TLS, external mail, Node or real customer hosting was proved.

- **Member business profile — authenticated production acceptance pending.** The private profile candidate [PR #193](https://github.com/getwinharris/agency/pull/193) passed exact [Core](https://github.com/getwinharris/agency/actions/runs/52997130419), [App](https://github.com/getwinharris/agency/actions/runs/52997130413), [Public web and sample](https://github.com/getwinharris/agency/actions/runs/52997130376) and [inventory](https://github.com/getwinharris/agency/actions/runs/52997130351) checks at `90fc325702fb6762bd3b58107605ad163d5373d5`. The synthetic regression prevents stale member data being re-shown or an obsolete revision submitted after session changes. Subsequent [disposable Chrome acceptance](https://github.com/getwinharris/agency/actions/runs/53001693601/job/164109233416) passed both 1440×1000 and 390×844 at PR source `6c2fbc79cd4fe83264d182464d450ea3c965ea3f` (tested merge revision `06a1f27116901adefa4c60bbd4ce0618309bc1fc`). The review-corrected source `5df97f2e866872a826d3c7c0d6fcc83e177cf613` also passed [Core](https://github.com/getwinharris/agency/actions/runs/53005099273), [App](https://github.com/getwinharris/agency/actions/runs/53005099360), [Public web/sample](https://github.com/getwinharris/agency/actions/runs/53005099496), [inventory](https://github.com/getwinharris/agency/actions/runs/53005099279) and both actual disposable Chrome viewports at tested merge revision `a474c140106d70e1036c62cb970ba5c7e9ce66fe`, covering trimmed payloads, ambiguous-save recovery and held replacement-session verification. The reconciled paid-only source `02274a20f387857927dfe1072acdf7e1f27a24b3` passed [Core](https://github.com/getwinharris/agency/actions/runs/53011519439), [App](https://github.com/getwinharris/agency/actions/runs/53011519428), [Public web/sample with desktop and phone Chrome](https://github.com/getwinharris/agency/actions/runs/53011519599) and [inventory](https://github.com/getwinharris/agency/actions/runs/53011519404). The final review-corrected source `c127b97369f739f883798fa0be5996cf71bc0ed5` added bounded profile transport/body, private draft recovery through transient session failure and truthful durability feedback. [Core](https://github.com/getwinharris/agency/actions/runs/53015154768), [App](https://github.com/getwinharris/agency/actions/runs/53015154705), [Public web/sample and actual disposable Chrome](https://github.com/getwinharris/agency/actions/runs/53015154865) and [inventory](https://github.com/getwinharris/agency/actions/runs/53015154704) passed; the exact source is now deployed and anonymous access is denied. Authenticated production save/reopen has not been independently verified. Account creation is still invitation-only.

  **Deployment-only receipt — 31 December 2026, 18:44 UTC (PR #193; authenticated production acceptance pending).**

  The private member business-profile source merged and the exact web revision was deployed. The intended invited-member profile operation was exercised in disposable browser acceptance, not with a real production member account. This records source deployment and anonymous access denial only, not acceptance of the changed authenticated workflow. Final candidate `c127b97369f739f883798fa0be5996cf71bc0ed5` passed 31 synthetic profile tests, Core/App/inventory and [actual disposable Chrome at 1440×1000 and 390×844](https://github.com/getwinharris/agency/actions/runs/53015154865/job/164154407970), using tested merge revision `9af2b0a84898898a4adc7b3de2ae8adc47bce2c8`. Those tests cover private profile visibility, fresh session checks, optimistic revisions, draft review and recovery after uncertain saves. All 22 review threads were resolved. Independent live checks confirmed the six first-party exact web revisions; a signed-out visit to Account redirected to sign-in and the anonymous business-profile GET returned HTTP 401, no-store, with no profile data. No authenticated production member data or save/reopen was used. The paid-only pricing and 5 February 2027 (IST) notices remained intact; email-code signup is disabled and checkout closed.

  - Web revision `8baf3aa1c3d916e65fbaf1849afbe868e345795e`
  - Published registry image `sha256:82954c0e2f9161bf1aeec792775fea0ebd4310612f335aa76eb7e41160e734c0`
  - [PR #193](https://github.com/getwinharris/agency/pull/193) · [Public web run, attempt 1](https://github.com/getwinharris/agency/actions/runs/53017449948/attempts/1) · [Release artifact](https://github.com/getwinharris/agency/actions/runs/53017449948/artifacts/18351996735) · [Successful VPS deployment](https://github.com/getwinharris/agency/actions/runs/53017449948/job/164167885931)

- **Managed Hosting CLI authorization.** First-party capability metadata ([PR #216](https://github.com/getwinharris/agency/pull/216)), private read contract ([PR #217](https://github.com/getwinharris/agency/pull/217)) and feature-gated loopback staging example ([PR #218](https://github.com/getwinharris/agency/pull/218)) are merged; managed publication, status and listing remain blocked. The separate isolated grant and native owner-bound tests are not production workspace authentication or paid entitlement. The private member-to-publication preflight ([PR #221](https://github.com/getwinharris/agency/pull/221)) now checks current member/workspace and selected publication evidence but returns `EntitlementUnavailable` until an authoritative settled plan is available. Connect that paid authority and the provider-owner mapping before enabling managed access.

- **Remaining upstream integration.** The v176-based staged adaptation with selected later fixes is deployed in [PR #170](https://github.com/getwinharris/agency/pull/170); complete newer upstream integration, native package availability and actual managed runtime acceptance remain separate.

- **Read-only site connector.** The scoped apex POST route is deployed; anonymous requests are denied. A separately authorized disposable site's grant, client read and revoke still need end-to-end acceptance. No customer provisioning is implied. [Client guide](configuration.md#read-a-published-sites-revision-over-mcp) · [Issue #56](https://github.com/getwinharris/agency/issues/56) · [PR #188](https://github.com/getwinharris/agency/pull/188)

- **Billing settings.** The operator-only Stripe Test account and INR price-check foundation is deployed. Actual Stripe Test account acceptance, checkout, webhook delivery, paid access and live collection remain unverified. Razorpay is planned as a separate customer-site plugin. [PR #202](https://github.com/getwinharris/agency/pull/202)

- **Local project doctor.** The source CLI adds a read-only JSON diagnostic
  for the current Git checkout and its local project inventory. It does not
  diagnose managed projects or enable hosting, CRM or domain access.
  [Command reference](cli-guide-and-skill.md#project-doctor)

- **bapX enterprise workflow skill.** The first-party source skill documents
  a scoped team handoff with local project inventory, authorized GitHub
  context, Browser Use and Automations. It appears in the shared project skill
  catalog and adds no permissions or public installer. It does not launch bapX
  Managed Cloud. [Project skills](configuration.md#bapx-enterprise-workflow-skill)
  · [Source skill #153](https://github.com/getwinharris/agency/issues/153)

- **Desktop Cloud environment.** Settings separates upcoming bapX Agent Cloud, Private Core readiness, and inherited linked third-party account controls. This is not Cloud activation; packaged desktop availability is pending. Legacy linked-account skill choices stay on this computer while remote copying is paused. [#154](https://github.com/getwinharris/agency/issues/154)

- **Local project inventory.** `bapx-cli project inventory` (also `room-cli`) generates and checks a tracked-path map and index inside a local Git checkout. Public package availability and Enterprise aggregation are not verified. [Command reference](cli-guide-and-skill.md#local-project-inventory)

- **Ego browser skill.** The app skill catalog prefers the @ego integration for browser work. Packaged availability awaits platform release checks.
- **bapX CLI.** The primary command is `bapx-cli`, with `room-cli` compatibility. The checkout CLI includes `repo skills list`, `read`, and `edit`. Packaged availability awaits platform release checks. [CLI branding #43](https://github.com/getwinharris/agency/issues/43)
- **Managed workspace access.** The shared bapX account is the entry point for the planned hosted workflow. Authorized workspace grants, automatic desktop enrollment, and running and reconnecting to a real task still require production verification. [Workspace access #46](https://github.com/getwinharris/agency/issues/46) · [Hosted pairing #85](https://github.com/getwinharris/agency/issues/85)
- **Desktop downloads and updates.** Apple Silicon, Windows x64, and Linux x64 have source packaging instructions and native CI build artifacts. These are outside the Cloud/PWA commercial launch scope; public downloads remain unverified. [Package verification PR #64](https://github.com/getwinharris/agency/pull/64) · [Agency Releases](https://github.com/getwinharris/agency/releases)
- **Apple Silicon beta.** Earlier packaging work used package version `0.1.0` and the `v0.1.0` prerelease tag. The [release candidate procedure](../apps/desktop/README.md#build-an-apple-silicon-release-candidate) covers signed artifacts. No public Mac release is promised; signing, notarization, signup, installation, and real local integration remain unverified. [Mac acceptance #60](https://github.com/getwinharris/agency/issues/60) · [Gatekeeper #88](https://github.com/getwinharris/agency/issues/88)
- **Android and hosted agent runtimes.** A private Android build passed the emulator sign-in handoff test. No public APK has shipped. A paid user's hosted-agent run and denial to an unentitled account still require end-to-end verification. [Android PR #65](https://github.com/getwinharris/agency/pull/65) · [Plan access #50](https://github.com/getwinharris/agency/issues/50)
- **Self-serve signup.** Public portal signup still needs an invitation. Email verification codes and business workspace setup are pending. An account will not grant paid Cloud access on its own. [Account work #85](https://github.com/getwinharris/agency/issues/85) · [Business membership #47](https://github.com/getwinharris/agency/issues/47)
- **Cloud billing and usage.** Planned monthly tiers are Smart (₹500, 5 GB), Pro (₹2,000, 25 GB), and Max (₹5,000, 62.5 GB). The current planned included mail allowance is one claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain: up to 1 (0.5 GB total), 10 (5 GB total) and 25 (12.5 GB total) for Smart, Pro and Max respectively. Aliases or additional domains on the same website do not create another included mailbox. Mail storage is separate from shared workspace storage. Additional shared storage is ₹39 per GB per month. Each additional 1 GB mailbox has its own login and costs ₹49 per month; each extra GB added to an existing mailbox costs ₹49 per month. Billing, renewals, storage measurement and entitlement enforcement are not verified for self-service. Hosting is included in Cloud, not sold as a separate hosting subscription. Stripe-backed platform checkout is planned; Razorpay is separate for customer sites. [Plan coverage](cloud-hosting.md#plans-and-availability) · [Billing and entitlements #50](https://github.com/getwinharris/agency/issues/50)
- **Customer app and website hosting.** An operator can inspect an approved release snapshot; restart and rollback passed in isolated CI. These do not enable customer publishing. Building or importing from GitHub, deploying, connecting a custom domain with HTTPS, and managing a live site are pending customer acceptance. [Hosted sites #45](https://github.com/getwinharris/agency/issues/45) · [Release inspection #132](https://github.com/getwinharris/agency/pull/132) · [Isolated rollback #75](https://github.com/getwinharris/agency/pull/75)
- **Email for hosted sites.** `mail.bapx.in` is the planned webmail entry for eligible hosted sites, not an available service. Customer domain ownership, mailbox provisioning, quotas and real send/receive still need verification. bapX signup codes will use a separate transactional sender, not customer mailboxes. [Hosted-site mail #139](https://github.com/getwinharris/agency/issues/139) · [Platform mail #141](https://github.com/getwinharris/agency/issues/141)
