# Browser storage

Cloudroom keeps a small amount of data in the browser so the app can work
offline and keep unsent text. None of it is server data: clearing it never
deletes threads, projects, files, or settings from the server.

## What is stored

| Data | Where | Lifetime |
| --- | --- | --- |
| Prompt drafts and failed-send copies | `localStorage` keys starting with `room.promptbox.contents` and `room.failed-messages:` | Until sent, dismissed, or cleared |
| Edited `draft` blocks in a thread | `localStorage` keys starting with `cloudroom-draft-edit:` | Until the edit is sent or cleared |
| Voice recordings waiting for a transcript | IndexedDB database `cloudroom-voice` | Until transcribed, discarded, or cleared |
| Server identity marker | `localStorage` key `room.server-identity.1` | Updated on every server launch |
| UI preferences (theme, layout, sidebar width, composer choices) | `localStorage` keys such as `room.theme` and `room.sidebar.*` | Kept until the user changes them |

Sidebar rows are not cached in browser storage. The sidebar shows a loading
state until the first `/sidebar-bootstrap` response and then shows server
truth. Any old `room.sidebar-bootstrap.*` keys are ignored and removed by the
clear actions below.

## Server identity

The server exposes a per-launch `launchId` at `GET /health`. On startup the app
stores it as `room.server-identity.1`. When the identity is missing or changes
(for example after a server restart or when a different data folder is used),
the app clears browser-local drafts, failed-send copies, voice recordings,
edited draft blocks, and old sidebar rows before the UI reads them. UI
preferences are kept.

## Clear local data

Open **Settings → General → Local data** and choose **Clear local data**. Confirm
the prompt. The action:

- removes prompt drafts, failed-send copies, and edited draft blocks from
  `localStorage`;
- deletes the `cloudroom-voice` IndexedDB database and its recordings;
- removes any old sidebar bootstrap rows and the in-memory sidebar query; and
- shows a toast confirming that server data was not changed.

It does **not** delete threads, projects, files, automations, or settings from
the server, and it does **not** import `~/.bb` or old agent sessions. Imports
remain explicit actions under **Settings → Import chats**.

Theme, layout, sidebar width, and other UI preferences are kept by this action.
Clear the site's storage in the browser's developer tools if you also want to
reset those preferences.

## Related

- [Configuration](configuration.md)
- **Settings → Import chats** is the only path that imports old agent chats.
