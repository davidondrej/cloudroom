---
name: storage
description: Store and download private files of up to 50 GB each with `room-cli storage`, get a link that plays or opens one, and show how much the user stores and the Cloud Credits it uses. Use for big or lasting files, such as videos, datasets, and exports, and when the user asks about their storage. For website files, use the hosting skill.
---

# Cloudroom Storage

Private files that outlive threads and sandboxes.
Local and Cloud threads of the same account share them.
No website needed.

## Commands

- `room-cli storage put FILE [--key NAME] [--replace]` uploads a file.
- `room-cli storage get KEY [--out PATH]` downloads it.
- `room-cli storage list` lists every file.
- `room-cli storage link KEY` prints a link that opens the file for 1 hour.
- `room-cli storage delete KEY` deletes it for good.
- `room-cli storage usage` shows how much the user stores and the Cloud Credits it uses.
- Add `--json` in scripts and plugins.

## Rules

- Use folders in names, like `clients/acme/cut-1.mp4`.
- `put` refuses a name that is taken.
- Pass `--replace` only when the user wants the old file gone.
- Ask before you delete a file.
- A file over 5 GB can take an hour. Run `put` and `get` in the background.
- A Cloud thread's disk is 50 GB.
- `get` refuses a file that doesn't fit there. Read it from its link instead.
- Links are for the user's own apps and plugins, like a `<video>` player.
- They can jump to any point in a video.
- Get a new link when one expires. Never save it.
- Anyone with a link can open the file. Never send one to other people.

## Limits

- 50 GB per file.
- 1 TB and 10,000 files per user.
- 10 TB after two months on a paid plan.

## Price

- 60 Cloud Credits per GB a month, billed by the second.
- 100 GB for a month is 6,000 credits.
- Downloads are free.
- Uploads need a paid plan or $10 of bought credits.
- At 0 credits, uploads stop.
- We then email the user the day their files get deleted, 37 days later.
- We email them again a week before.
