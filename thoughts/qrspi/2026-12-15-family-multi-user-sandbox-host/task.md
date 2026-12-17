# Task

Extend the self-hosted `gui/apps/sandbox-host` service (merged in PR faalbue/cloudroom#1, on Proxmox VM cloudroom-pve, https://sbx.buecrew.com) from one account to a family of up to 6 users, 3-4 active at once.
Each user has their own Claude subscription and logins, all reach it over Tailscale from Mac and Windows apps.
Add roles (owner who cannot be demoted, admins who can promote others, users) with a small admin page, per-user sign-in and sandbox ownership checks, and per-user awake caps.
Network (revised 2026-12-15): sandboxes cannot reach each other or the home LAN (no NAS, no inbox share) in v1; LAN access may be added later if needed.
Kata VMs should be well isolated and self-sufficient, with outbound web access limited to an allowlist of addresses rather than open internet, settable per user.
Add shared folders from the Proxmox host (ext4 + mergerfs + SnapRAID, no snapshots) via virtiofs, read-only by default with per-user write grants and protection against deletions.
Add per-user skills and CLAUDE.md sync (the app's `POST /api/desktop/config` upload and push currently get 404), plus a family setup guide covering Tailscale split DNS and `CLOUDROOM_WEBSITE_URL` on Mac and Windows.

Requirements source: memory `family-multi-user-sandbox-host`.
Prior work: `thoughts/qrspi/2026-12-06-docker-sandbox-backend/`.
Note: sandbox-host code is on `origin/main` (PR #1 merged 2026-12-15); local `main` was behind when this was written.
