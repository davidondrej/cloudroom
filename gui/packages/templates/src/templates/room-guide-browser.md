# Built-in browser automation

`room-cli browser` is the experimental core API for automation integrations controlling Cloudroom desktop tabs. A plugin can use its core connection. For agent web tasks, use `browser-harness` instead (see the `browser-harness` skill).

Start with `room-cli browser instances --host <host-id> --json`. For every tab/control operation provide `--host <host-id> --instance <instance-id> --generation <generation> --thread <thread-id>`. The browser host can differ from the agent host. Never infer an active desktop window.

- `tabs`: list native tabs and their control state.
- `create [--url <http(s)-url>] [--reveal] [--fresh]`: create an agent tab. Defaults: hidden, about:blank.
  - Agent tabs in one project share saved logins on that computer. They survive closed tabs and app restarts.
  - Login needed? Open the tab with `--reveal` and ask the user to sign in there once. Tell them it stays signed in for this project's agents.
  - Tab gone after a restart? Create a new one. It is still signed in.
  - `--fresh` starts signed out and forgets everything when it closes. Use it to test sign-up or logged-out pages, for a second account on the same site, and for one-time logins.
- `acquire <tab-ids...> --controller <label> [--ttl-ms <ms>]`: acquire exclusive tab control. If the owning thread is already focused, open the side panel and select the first tab. New or activated CDP tabs follow the same rule. No thread switching or desktop window activation. Default expiry is five minutes, maximum thirty minutes. Personal tabs (the user's logged-in browser) can never be captured or controlled.
- `connection <lease-id> --output <new-file>`: write private connection JSON with mode 0600 on the CLI host. The loopback WebSocket endpoint is usable only on the browser host. Pass it privately to an integration worker; never expose it through a shared port or chat output. It takes one client at a time and has no HTTP `/json/version`. For `browser-harness`, set `BU_CDP_WS` (not `BU_CDP_URL`) to `wsEndpoint`. In a Cloudroom agent shell on macOS, Linux, or Windows, leave `BU_NAME` unset: the shim names the daemon from the thread and endpoint. Anywhere else, such as an integration worker, set one stable `BU_NAME` per thread and endpoint and reuse it on every call. Calls on the same daemon keep the selected page. A new lease's daemon starts on a blank tab, so in the first call for each lease, `switch_tab()` to a leased tab from `list_tabs()`. Keep one lease for the whole task (`--ttl-ms` up to thirty minutes): the endpoint refuses a second client while one is connected, and pages opened through it close when the lease expires.
- `release <lease-id>`: revoke automation while keeping tabs open.
- `reveal <tab-id>`: open the side panel and select the existing native tab only if its thread is already focused; otherwise leave the current view unchanged.
- `capture <tab-id> --output <new-file>`: save a bounded JPEG to the CLI host without focusing the tab.
- `close <tab-id>`: explicitly close that native tab.
- `watch`: print changed tab snapshots every two seconds until interrupted. Disconnects report errors; this is not a lossless event log.

Cookie import copies signed-in sessions from a browser installed on the desktop host into a Cloudroom browser profile. These two commands take `--host`, `--instance`, and `--generation` but no `--thread`:

- `import-sources`: list importable browsers (Chrome, Chromium, Edge, Brave, Vivaldi, Opera, Arc, Firefox, Safari), their profiles with cookie counts, and why one is unavailable (`notInstalled`, `browserRunning`, `needsFullDiskAccess`, `needsKeychainApproval`, `unsupportedPlatform`).
- `import-cookies --from <source-id> --profile <directory>`: read that profile's cookie store and write it into the personal Cloudroom browser, never an automation profile. The source browser must be quit first. macOS prompts for Keychain access for Chromium browsers and needs Full Disk Access for Safari. The result reports imported and skipped counts plus skipped hosts; `ok: false` carries a reason. A one-time copy, never a sync; partitioned cookies and non-default Firefox containers are skipped. Desktop only (macOS and Linux).

All commands support JSON output. In plugin code use `bb.sdk.experimental_desktopBrowsers`; the Plugin Guide documents the typed surface. Stop/Take over revokes native control; stopping the owning thread also releases its server control leases. Old connection generations cannot control replacement windows.

Cloud threads have no Cloudroom desktop tabs; agents there use `browser-harness` with the sandbox's Chromium.
