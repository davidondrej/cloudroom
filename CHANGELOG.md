# Changelog

See the [bapX release notes](gui/docs/release-notes.md) for the dated, verified web deployment timeline and current public availability.

## Unreleased
Earlier local-only and free plan entries are historical; they do not describe the planned paid-only Agency hosting launch.

- Update planned business mail to one claimable 500 MB mailbox per eligible paid hosted website with a unique verified custom domain (Smart up to 1, Pro 10, Max 25; separate total mail storage 0.5/5/12.5 GB). Extra separately-login 1 GB mailboxes and additional GB on existing mailboxes each cost ₹49/month; planned shared workspace add-ons are ₹39/GB/month. Mail provisioning, quota and checkout remain pending.

- Allow an otherwise idle sandbox to drain when a cleaned-up failed/lost session retains a selected close receipt with status `unknown` or `unknown_after_restart` and no other unsettled receipt. Other completed, interrupted, failed or `unknown_after_restart` receipts may remain. Preserve its saved history and receipt, all work-present guards and recovery authorization; authenticated production runtime acceptance remains pending.

- Core containing #224 keeps remaining prompts paused after a matched Codex login rejection, including across restart and archive/restore; generic Resume cannot release an unverified billing-workspace queue. Inspect, cancel or explicitly reissue in a new session. Older Core can release the queue after rollback; restore Core containing the fix before handling held work. Real-account acceptance remains pending.

- Prepare a private Hestia-derived mail-only staging package with independently bounded persistent state and no public ingress. Existing-VPS acceptance, external email, public mail routing and account activation remain pending.

- Defer a remote child's self-archive report until its owed parent result settles, including terminal refusal; preserve retry, restart and visible-sibling safeguards. Real remote-parent acceptance is still pending.

- Bound the signup availability check and offer an in-page retry when registration is closed or unavailable. Keep email-code signup and its external delivery/activation gated; account creation does not include hosting or start billing.

- Pin the private hosting provider contract to the reviewed Hestia 1.10.11 source and quota overlay; require independently verified runtime provenance, without enabling managed hosting or changing the production provider installation.

- Harden Room fork snapshot handling while preserving ordinary edits and nested repository revisions; private production workflow acceptance is still pending.

- Add a private read-only member-to-publication preflight that checks current member and selected workspace/site evidence; settled paid entitlement remains mandatory and access is not enabled.

- Add an opt-in, loopback-only staging example for a bounded native hosting read. No production provider route or managed access is enabled.

- Add a private, single-authorized-site hosting read contract with bounded provider evidence and grant validation. No managed route or paid entitlement is enabled.

- Strengthen static site publication and serving validation; dynamic customer publication remains outside this release.

- Remove the obsolete local-only Free offer from the public homepage and pricing, use neutral account-creation wording, and verify only the three planned paid Cloud cards. Public signup and checkout remain gated.

- Add a first-party Hosting plugin for read-only CLI capability discovery. Publication, managed site status and listing remain blocked until authoritative tenant authorization is connected; no hosting service is enabled by installation.

- Update the planned public launch date to 5 February 2027 (IST) on the homepage, pricing and signup; public signup and paid checkout remain gated.

- Add private project inference grant validation for a configured harness, model, and budget. Provider execution remains pending.

- Add an operator-only Stripe Test account and INR price check inside the shared Admin window. Checkout and payment collection stay disabled.

- Preserve the explicitly requested provider model when launching a linked Cloud child from a Local agent.

- Guard automatic Core Git reads against programs configured by the checkout. Explicit commits still use the user's Git settings and hooks.

- Give MediaHub a continuously moving, pauseable client-logo strip with a pointer hint and interactive service cards. Refine the bapX landing layout, make hosting and mail cards clickable, and add an expandable guided workspace preview.

- Update the MediaHub portfolio grid and shared case-study layout with unboxed client logos. Add Dr. Guhan Ramasamy and Saaga Surgical Centre, use the supplied Saaga and AuraEdu marks, and explain the customer CMS, CRM, agent, and Markdown publishing workflows.

- Document the paid-only Smart, Pro, and Max Cloud offer and separately list
  live web capabilities, staging evidence, and pending signup, hosting,
  billing, and mail features.

- Link signup from the landing page, Docs, MediaHub and sign-in and show Account and Help to signed-in members.

- Let invited members maintain a private business profile after signin. Verify session and revision before showing or saving profile data; recover from ambiguous or timed-out saves with a fresh read and explicit same-member draft review.

- Search published guides from the shared account window and find help for hosted websites, domains, mail and agent connections.

- Check plugin SDK compatibility version increases on App pull requests.

- Add operator DNS record inspection for supported bapX names in the signed-in Domains panel.

- Open the published hosting pilot from the signed-in operator’s Websites panel.

- Retry a timed-out initial production SSH connection once on a fresh GitHub Actions runner.

- Show the static hosting pilot’s assigned hostname and selected publication in the signed-in operator’s Websites panel.

- Update planned Smart, Pro and Max monthly Cloud pricing and mailbox allowances. Paid checkout remains pending.

- Add an operator-issued, revocable site connection for reading one project’s selected publication with an MCP client.

- Rehearse email-code signup through an isolated loopback SMTP catcher. Public signup still requires an invitation.

- Add a controlled-inbox staging mode for the bapX VPS SMTP relay. Public email-code signup remains disabled.

- Add read-only local `bapx-cli project doctor --json` with the `room-cli` alias to report the Git checkout and generated inventory health.

- Test transactional signup-code submission over authenticated STARTTLS in a loopback-only fixture. Public email-code signup remains disabled.

- Add the first-party `bapx-enterprise-workflow` skill and project skill documentation for approved team handoffs, without enabling hosted access.

- Separate upcoming bapX Agent Cloud, self-hosted Private Core readiness, and the connected Cloudroom account controls in desktop Settings.

- Mark paid Cloud as coming soon until checkout is ready and clarify that Free is local-only, with no hosted mailbox, website, or cloud agent.

- Make the public landing and Pricing web-first. Retire the installer page
  without breaking existing bookmarks, and show planned Cloud and mailbox coverage.

- Add local Git project source maps and indexes to `bapx-cli project inventory` and the `room-cli` alias, without changing the Agency architecture generator.

- Record the verified CLI web release and distinguish planned self-serve signup, Cloud billing, customer deployment, and hosted-site mail from capabilities already verified.

- Share public web release checks between CI and the checkout CLI, including verification of the restored guided workspace preview.

- Document Free as no-charge, solo, and local-only, with no bapX-managed cloud storage or execution, and no Android APK. Upstream Cloudroom service terms are not bapX plan entitlements. Clarify that one bapX Cloud subscription includes app and website hosting, cloud development, remote sessions, and cloud automation. There is no separate hosting subscription; see the release notes for current availability.
- Record the verified restoration of the original guided workspace demo in the web release timeline (#134).
- Keep projects and threads scrollable while Provider usage is open in the workspace sidebar.

- Show the existing Loops panel as Automations in the workspace sidebar, preserving saved loops and run history.
- Add a Library workspace for searching, previewing, and downloading project files on the connected computer.
- Browse files stored by a selected local session from the Library workspace.

- Prefer the bundled `ego-browser` skill for browser work in bapX Agents.
- List, read, and explicitly edit tracked Agency skills from the checkout CLI.
- Use `bapx-cli` in agent Tools and supported installs, with `room-cli` compatibility.
- Generate and check the Agency map and project index with the checkout CLI in local workflows and CI.
- Publish the rebuilt bapX landing experience with the recovered hero, workflow and plan diagrams, plus an offline interactive workspace tour.

- Add Download and INR Pricing pages for bapX Agents, with solo local use free and bapX cloud starting at 5 GB.

- Verify HTTPS and data persistence through container replacement and rollback for the customer app starter in isolated CI. Remove disposable test data and credentials when the run ends.
- Add the App hostname to the shared Rust web release and route it to the bapX account window.
- Add one bapX sign-in and invitation signup on the main site, with an in-window Admin menu for operators.
- Revoke the previous hosted device credential when switching bapX Agents accounts.
- Keep private Core status connected when an in-flight readiness check reloads the same saved connection.
- Generate a searchable Agency source index, check Docs publication coverage in CI, and record independent browser verification after deployment.
- Let bapX Agents connect to a ready private Core while its agent model catalog loads.
- Let the desktop app start or reconnect when its local server takes longer to verify the caller.
- Generate the Agency architecture map from checked-in source and verify its routes and release coverage in CI.
- Deploy verified `main` builds to Hostinger directly from the Public web workflow and preserve digest-based rollback.
- Explain the private Core setup on the homepage and show parallel worktrees and reconnecting in a sample walkthrough.
- Show how a Git project, separate worktrees, and a private Core fit together on the bapX homepage, with an interactive sample that swaps between coding agents, plus a source-backed roster and setup FAQ.
- Keep keyboard focus visible when navigating the MediaHub project brief.
- Improve app Settings helper text contrast and show when a paired private Core is connected or unavailable.
- Document how to verify the running private Core build after a restart.
- Present verified bapX web deployments as a chronological timeline in Docs.
- Add a responsive homepage menu with verified destinations and remove its GitHub link.
- Start new Cloudroom threads from the selected Git branch and preserve existing workspace edits if a checkout cannot proceed.
- Keep app Admin enquiries and account controls readable on narrow screens.
- Add an operator-run static publishing pilot for sandbox builds on sandbox-check.app.bapx.in.
- Add an operator-only command to inspect the selected snapshot for an approved hosted site.
- Add an opt-in app starter with site-scoped sign-in, verified signup activity, forms, and an enquiries dashboard backed by persistent project data.
- Give the app admin starter a provider-free email and password flow with salted password hashes, app-local owner provisioning, and optional verified email and Google sign-in.
- Restore the original bapX wordmark and favicon formats across all first-party websites.
- Use bapX in the homepage title and social metadata, link the wordmarks to bapX home, and restore the cursive Docs, MediaHub, and Admin suffixes.
- Guide visitors to private Core setup or a MediaHub brief with a matching service.
- Compare draft and published MediaHub copy before publishing in Admin.
- Release the Core journal lock when the writer exits, even if a starting child still holds the descriptor.
- Show where to configure a private Core's agent environment from Machine environment settings.
- Add an opt-in business sandbox pilot with account and project grants, read-only Linux images, and project-scoped writable volumes.
- Gate managed device session access to a dedicated private Core and close event streams after expiry or revocation.
- Stop active pilot sandbox jobs after access is revoked while retaining project files.
- Resolve approved native workspaces from an operator-owned bapX member policy.
- Install and verify the portable file-tree skill in Codex, OpenCode, and Hermes.
- Gate automatic Hostinger releases on App and Core checks for the exact main revision, and verify HTTPS provenance and rollback by image digest.
- Verify the landing heading landmark and exact release revision on both bapX landing hostnames.
- Document recovery for missed Public web runs and require independent QA on the exact release PR head.
- Add bapX Agents landing and documentation on the Cloudroom fork.
- Run the public Rust image as `bapx-core` and keep the legacy executable available to existing publishing tools.
- Use bapX Agents in local App and desktop labels and repair the stable Linux AppImage share-link registration.
- Add an interactive walkthrough of local and remote Core sessions.
- Rebuild MediaHub and its seven case studies with a persistent Rust brief endpoint.
- Add an authenticated MediaHub inquiry inbox and homepage editor at Admin.
- Show registered member and pending invitation counts to signed-in bapX operators.
- Use the bapX violet accent for primary buttons and keyboard navigation on the Agents, Docs, and Privacy pages.
- Rebrand the macOS and Windows desktop package sources as bapX Agents v0.1.0 with an Agency update channel.
- Build and verify versioned Apple Silicon release candidates before public distribution.
- Keep the Linux AppImage backend in extract mode when launched without FUSE.
- Update public contact and repository links.
- Publish developer Markdown on Docs with local navigation and a verified release changelog.
