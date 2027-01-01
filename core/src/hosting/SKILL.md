---
name: hosting
description: Deploy static sites on *.cloudroom.page on any plan with `room-cli deploy`, share private sites, and store app assets with `room-cli storage --site`. Full-stack hosting is available on paid plans only when enabled. Billed in Cloud Credits.
---

# Cloudroom Hosting

Use `room-cli deploy dist --static` only for sites that work without a server. Replace `dist` with the built folder.
Store app assets in R2 without leaving Cloudroom.

## Rules

- **Static sites:** Every plan. Public sites need a paid plan. 1 Cloud Credit/day + 1 per 20 visits (160 files). Stored assets (`--site`): 100 credits/GB-month.
- **Full-stack apps:** Even on a paid plan, `--start`, auto-detected servers and `room-cli app` require Cloudroom to enable full-stack hosting. Up to 5 apps per user (20 sites total). Default VM is `256m` (0.5 vCPU, 256 MB RAM, 2 GB `/data` with SQLite + Litestream to R2) at **10 credits/active hour** (~7,200/mo always-on). Size tiers (`--size`): `256m`, `512m`, `1g`, `2g`, `4g` (linear rate).
- **Visibility & sharing:** Private by default. Existing sites keep visibility on redeploy. Pass `--public` only when asked. Share private sites by invited email or revocable link (`room-cli deploy share`).
- **Caps:** 100 MB per deploy, 2,000 files per static deploy, 5 GB `--site` storage.

## Commands

- `room-cli deploy [dir] [--name SLUG] [--public] [--static | --start CMD] [--size 256m|512m|1g|2g|4g] [--sleep MIN | --always-on] [--env-stdin]` deploys a static folder or full-stack app (auto-detects static vs Node/Bun/Python server; listens on `0.0.0.0:$PORT`; DB at `/data/app.db`).
- `room-cli deploy list` lists hosted sites.
- `room-cli deploy public|private SLUG` changes visibility.
- `room-cli deploy rename OLD NEW` changes subdomain.
- `room-cli deploy delete SLUG` permanently deletes a site or app, including files, database, and backups.
- `room-cli deploy share SLUG [--list | --email EMAIL | --link [--label TEXT] [--hours N] | --revoke ID]` shares a private site or revokes access immediately.
- `room-cli app status|logs|env|stop|resume|restart|always-on SLUG` manages full-stack runtime.
- `room-cli app sleep SLUG MINUTES` sets idle sleep (1–60 min).
- `room-cli app size SLUG 256m|512m|1g|2g|4g` changes VM tier.
- `room-cli storage put FILE --site SLUG [--key PATH]` uploads a hosted asset to `https://SLUG.cloudroom.page/_storage/PATH`.
- `room-cli storage list|delete [KEY] --site SLUG` manages hosted assets.
