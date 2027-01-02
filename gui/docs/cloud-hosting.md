# Cloud hosting help

## Open your account

Open [App](https://app.bapx.in/) and sign in on bapx.in. Use **Create account**
to check availability: creating an account still requires an invitation from
your operator. If signup is paused or temporarily unavailable, use **Check
availability again** to refresh the current status without requesting a code.
Keep invitation links private. Signed-in members can use
**Account** and **Help** in the header. Help searches the published guides
and links to the relevant section. Creating an identity or accepting a team
invitation does not provision hosting or start billing.

The private member business profile is included in the deployed web release.
Authenticated editing was verified in disposable browser tests, not by modifying
an actual production member account. In the account window, enter an organization name (up to 100
characters) and a business description (up to 240). Both are private to the
member's account and can be edited later. If identity or saving cannot be
confirmed, use **Retry loading profile** before another edit. After a
conflicting save, compare any previous draft with the freshly loaded profile;
restoring a draft does not save it.

## Inspect a hosted website

Sign in as an operator and choose **Admin → Websites** in your account window.
Refresh to see the assigned hostname and selected release, or use **Open
published site** to open the [pilot](https://sandbox-check.app.bapx.in/) in a
new tab. A legacy publication can have an unknown original grant. Members can
visit the public pilot but cannot use operator management tools. Git-based
publish and rollback were rehearsed in staging. A [three-plan static hosting
fixture](https://github.com/getwinharris/bapX-control-panel/actions/runs/53011468430/job/164142099534)
also passed isolated native publication and rollback over strict local HTTPS,
including site-limit denial and preservation of newer private data. A separate
[Node edge fixture](https://github.com/getwinharris/bapX-control-panel/actions/runs/53060980561/job/164305646059)
rehearsed Git-based Node 24 rollback in isolated workers behind Hestia's HTTPS
edge, not a live customer runtime. These are not customer self-service, paid
entitlement or external domain tests.

## Connect a custom domain

The pilot uses an assigned bapX hostname. Operators can inspect bapX DNS
records in **Admin → Domains**. An exact record owner is only a resolver
observation; an alias may return another record owner. Neither a cached record
nor its absence proves customer-domain control, ingress readiness or mail
delivery. The panel is read-only: it does not attach a customer domain, change
DNS, or issue a certificate. Self-service ownership
verification, DNS connection and HTTPS are pending. Keep your current
records in place until you have a verified target for your site.

## Mailboxes and email signup

The signup-code flow delivered to a controlled VPS staging inbox and redeemed
the code there. Delivery to an external inbox and public email-code signup
are not verified. Platform signup codes are separate from hosted-site business
email. Customer mailboxes are planned, with webmail at `mail.bapx.in`.
One claimable 500 MB mailbox per eligible paid hosted website with a unique
verified custom domain. Aliases or additional domains on the same website do
not create another included mailbox. Mail storage is separate from shared
workspace storage. Provisioning and public send/receive are not live.

## Plans and availability

These are **planned monthly allowances** for paid hosting, not services
you can purchase today. Smart is the entry plan. The previous local-only
offering and a free hosted plan are not part of the Agency launch. Public
launch is planned for 5 February 2027 (IST). The live [pricing](https://bapx.in/pricing/)
cards show Smart, Pro and Max only; the table below describes the current planned allowances.
Pre-launch test accounts are
temporary: save a copy of anything you want to keep and wait until launch
for a permanent account. See the [release timeline](/release-notes/#pending)
for availability. Checkout remains closed.

| Plan | INR/month | Hosted sites | People, including owner | Shared workspace storage | Included business mailboxes |
| --- | ---: | ---: | ---: | --- | --- |
| Smart | ₹500 | 1 | 3 | 5 GB | Up to 1 × 500 MB (0.5 GB total) |
| Pro | ₹2,000 | 10 | 5 | 25 GB (20 GB + 5 GB bonus) | Up to 10 × 500 MB (5 GB total) |
| Max | ₹5,000 | 25 | 10 | 62.5 GB (50 GB + 25% bonus) | Up to 25 × 500 MB (12.5 GB total) |

The paid plan is intended to cover eligible website and app hosting without
a separate hosting subscription. The included mailbox allowance is one
per eligible site, up to the plan's site limit, not a pooled mailbox quota;
adding a custom domain to a site does not count as another site. Shared
workspace storage covers project and website files, media uploads and saved
exports. It is separate from mail storage. Extra shared workspace storage
is ₹39 per GB per month. Each additional 1 GB mailbox costs ₹49 per month
and has its own login. Each extra GB added to an existing mailbox costs ₹49
per month. Rendering and compute allowances remain pending before paid checkout opens.

The plan table describes the intended Cloud/PWA product. Desktop and
Android installers are not part of its launch. Public checkout, hosted
mail, member publishing and custom domains are pending. The operator-only
Stripe Test account and price check is a separate step from verifying paid
checkout, subscription access and live INR collection. Razorpay is planned
as a separate customer-site payment plugin using the customer’s own merchant
account, not the way to pay for bapX Cloud. This table does not promise
agent hours, concurrent sessions, active Loops or bandwidth allowances.

## Connect an agent

For a self-hosted coding session, follow the [Private Core setup](/private-core/).
To install portable skills and register callable tools in your own agent client,
use the [project skills guide](/project-skills/). Bring your own authorized CLI
subscription or API credentials. Your bapX account and the agent provider use
separate credentials and entitlements. Your AI provider’s own charges remain
separate; no separate bapX AI-credit subscription or additional
generation-service subscription is required for the planned launch. Inherited
upstream credit and GPU terms are not bapX entitlements. See the [release notes](/release-notes/)
for hosted availability.
