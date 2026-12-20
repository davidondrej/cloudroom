---
name: hosting
description: Deploy static web apps on *.cloudroom.page with `room-cli deploy`, and add files to them with `room-cli storage --site`. Every plan, billed in Cloud Credits. For private files without a website, use the storage skill.
---

# Cloudroom Hosting

Host static web apps on `*.cloudroom.page`.
Store app assets in R2 without leaving Cloudroom.

## Rules

- Every plan can host sites. A public site needs a paid plan.
- Price: 1 Cloud Credit a day per site, plus 1 per 20 visits (160 files served). Files added with `--site` are 100 credits per GB a month.
- New sites are private by default. Existing sites keep their visibility on redeploy.
- Pass `--public` only when the user asks for a public link.
- Caps: 100 MB per deploy, 2,000 files per deploy, 20 sites per user, 5 GB of files added with `room-cli storage --site`.

## Commands

- `room-cli deploy [dir] [--name SLUG] [--public]` deploys a built static folder (auto-detects `dist/`, `build/`, `out/`, or `.` with `index.html`).
- `room-cli deploy list` lists hosted sites.
- `room-cli deploy public SLUG` makes a site public.
- `room-cli deploy private SLUG` makes a site private.
- `room-cli deploy rename OLD NEW` changes the subdomain.
- `room-cli deploy delete SLUG` deletes the site and its files.
- `room-cli storage put FILE --site SLUG [--key PATH]` uploads one asset and prints its `https://SLUG.cloudroom.page/_storage/PATH` URL.
- `room-cli storage list --site SLUG` lists stored assets.
- `room-cli storage delete KEY --site SLUG` deletes one stored asset.
