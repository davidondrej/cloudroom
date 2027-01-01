# Configuration

## Cloudroom connection

This fork uses `~/.gui-cloudroom` by default. Its server-only `cloudroom.json`
contains `url`, `token`, and `projectId`, with permissions `0600`. Configure it
through `POST /api/v1/cloudroom`; remote core URLs require HTTPS. See
[Cloudroom](cloudroom.md) for the pilot's setup, supported operations, and limits.

Cloud Codex first reuses an existing local file-backed login when the VM has none. **Connect Codex** is the fallback; ongoing two-way token-file sync remains disabled. Use `bapx-cli cloud codex status --json`, `login --request-id ID`, or `cancel ID`; see [the login flow](cloudroom.md#connect-codex). No environment variable or API key is required.

## Cloudroom CLI

Use `bapx-cli` for bapX Agents. Existing scripts can still call `room-cli`. Standalone `bapx-cli` defaults to `http://127.0.0.1:39886` and daemon port `39887`. `bapx-cli status --json` reports the selected server and profile. The same backend controls Local and Cloud threads.

Cloudroom supplies these automatically to Local agent shells and thread-scoped terminals:

- `ROOM_SERVER_URL`, `ROOM_HOST_DAEMON_PORT`: GUI backend and local daemon addresses; not the cloud VM.
- `ROOM_CLI`, `ROOM_CLI_REEXEC`: runtime-matched executable and internal re-execution guard. Do not set the guard manually.
- `ROOM_PROJECT_ID`, `ROOM_THREAD_ID`, `ROOM_ENVIRONMENT_ID`, `ROOM_THREAD_STORAGE`: current Local thread context. Explicit thread IDs can target either Local or Cloud threads. Machine-only and environment-only terminals do not inherit thread context.
- `ROOM_DATA_DIR`: the selected Cloudroom profile for CLI-local files.

The CLI ignores the corresponding `BB_*` variables. Service launchers still use their existing `BB_*` configuration below; package names, database files, and workspace hooks have not been renamed. No new credentials or cloud VM permissions are involved.

From `gui/`, use `pnpm room -- status --json` for the installed app or `pnpm room:dev -- status --json` for this checkout's development instance. For a custom instance, set `ROOM_SERVER_URL`, `ROOM_HOST_DAEMON_PORT`, and `ROOM_DATA_DIR` together. Clear old `ROOM_*` thread context when intentionally switching instances.

## Packaged Cloudroom desktop

The installed app uses server `39886`, daemon `39887`, and `~/.gui-cloudroom/`. It ignores inherited BB connection settings and saved BB port/profile overrides, without changing those files or provider settings. For an isolated desktop instance, set the existing `ROOM_SERVER_URL` (local HTTP only), `ROOM_HOST_DAEMON_PORT`, and `ROOM_DATA_DIR` together. Source/dev launchers retain their `BB_*` configuration.

Startup failures show the service log path and recent output. An occupied Cloudroom port is reported; the app does not kill its owner or silently pick another port.

## BB configuration

Launcher status output is plain when stdout is redirected, including in CI.
Set `FORCE_COLOR=1` to request color or `NO_COLOR=1` to disable it; `NO_COLOR`
takes precedence. In-place progress updates require a stdout TTY.

The data folder holds saved settings: `config.json` (non-secret settings, and the server a joined machine uses), `env.json` (provider credentials and environment), and `client.json` (SSH targets for opening a remote machine's files in local editors). The launcher applies them at startup. Edit them by hand; there is no command for them.

## Library on this computer

In an Agents desktop build that includes **Library**, choose it in the sidebar
and select a project with a folder on this computer. Search by filename or path. The list follows the existing
project file browser's exclusions, including Git ignore rules. Select a file
to see its preview when supported, download the original, or open it in the
configured local editor when that action is available. Markdown uses the
existing rendered preview and source view; images referenced inside the project
can render without publishing the file.

Choose **Session files** and select a session to preview or download files
stored for that session on this computer. Search the selected session by
filename or path. The selector shows sessions for the chosen project only.
HTML files in Session files open as source; download the original to use it
elsewhere. If a session changes storage location, refresh its file list. A file's presence records where it was stored, not who
created it. Library does not index cloud sessions, publish files to the web, or
enable hosted Library access.

## Repository worktree hooks

Commit `.bb-env-setup.sh` when a managed worktree needs repository setup.
Commit `.bb-env-teardown.sh` when bb must release external resources before it
removes that worktree. See [Worktrees, setup scripts, and teardown
scripts](worktrees.md) for the lifecycle, environment, timeout, and failure
contracts.

The Add machine installer may also store a `machineCredential` and its
`connectMachineId` beside `serverUrl` in `config.json`. The credential is a
secret managed by bb connect: do not copy, edit, or commit it. Both fields are
installer-managed. At runtime the standalone host daemon reads
`machineCredential` from this file and sends it to the server as the
`x-bb-connect-machine` header, and agents reach the server through the daemon's
local proxy, which adds it; `connectMachineId` is only stored. These are
installer-managed transport details, not user configuration knobs; re-add the
machine instead of setting them by hand.

`client.json` maps a server and machine to the value that works after `ssh`, such as `devbox`, `user@devbox`, or a `Host` entry from `~/.ssh/config`:

```json
{ "servers": { "https://bb.example.test": { "hosts": { "host_abc": { "sshAuthority": "devbox" } } } } }
```

## Precedence

Configuration is resolved in this order:

1. Explicit launcher flags, such as `--data-dir`, `--server-port`, or
   `--server-bind-host`.
2. Saved `config.json`, `env.json`, and `client.json` values in the data folder.
3. Ambient shell environment.
4. Built-in defaults.

`CLOUDROOM_CONNECT_URL` points the server at another Cloudroom Connect relay
than `https://cloudroom.run`, for development. Dev copies (`pnpm dev`) connect
only when it is set, because they serve no app for phones to open.

After editing `config.json` or `env.json`, restart the app. Changing or removing
`BB_SERVER_BIND_HOST` does not close an existing `0.0.0.0` listener until then.

## The runtime record

A running launcher writes `<dataDir>/bb-app-runtime.json` and removes the file
when it exits. It records the launcher process id, the server URL, the version,
the start time, and how the app was started. Do not edit it. The macOS desktop
app reads it, asks before it uses a copy it did not start, and offers to stop
that copy. It confirms the recorded process really is a launcher before it
signals it, so a stale file left by a crash cannot stop an unrelated process.

## Common Keys

| Key                            | Command                                            | When to set             | Used for                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | -------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BB_APP_URL`                   | `config.json`                                      | Optional for remote use | Human-facing app URL used for generated links and allowed browser origins. Leave empty for local-only use.                                                                                                                                                                                                                                                                                                     |
| `BB_INFERENCE`                 | `config.json`                                      | Optional                | Primary server-side helper model in `<service>/<model>` format, where `<service>` is an AI service a loaded plugin registers (`bb settings ai-services` lists them; `codex` comes with the codex plugin and uses the codex CLI's credentials with no reasoning) or a pi-ai provider the server calls directly with its API key. Defaults to `codex/gpt-5.6-luna`.                                              |
| `BB_INFERENCE_FALLBACK`        | `config.json`                                      | Optional                | Helper model used after a transient primary timeout, rate limit, or service-unavailable failure. Defaults to `codex/gpt-5.6-luna`.                                                                                                                                                                                                                                                                             |
| `BB_TRANSCRIPTION`             | `config.json`                                      | Optional                | Voice transcription model in `<service>/<model>` format: a plugin-registered AI service (`codex` with the codex plugin; audio up to 5MB) or `openai/<model>` with `OPENAI_API_KEY`. Defaults to `codex/gpt-transcribe`.                                                                                                                                                                                        |
| `BB_MARKETPLACE_URL`           | `env.json`, or environment                         | Startup-only testing    | Manifest URL of the reserved `bb-community` plugin marketplace. It defaults to `https://getbb.app/marketplace/v2/marketplace.json`. If the default v2 request returns 404, the server requests v1. Set another URL to test catalog refreshes. The server requests that URL without fallback. It changes only `bb-community`. Add other marketplaces with `bb marketplace add`. Restart the app after a change. |
| `BB_SERVER_URL`                | `config.json`                                      | Remote CLI/host use     | Server URL for standalone `bb` CLI and `host-daemon` commands on the current machine. The CLI defaults to `http://127.0.0.1:38886` when unset.                                                                                                                                                                                                                                                                 |
| `BB_ALLOW_INSECURE_SERVER_URL` | `env.json`, or environment                         | Compatibility only      | Set to `1` to allow a non-loopback `http://` server URL: on the server, for machine install commands; on a machine, for enrollment and its host daemon. Keys and session traffic then travel unencrypted, so use it only on a trusted network. Without it they refuse. |
| `BB_SERVER_BIND_HOST`          | `env.json`, environment, or `--server-bind-host`   | Startup-only            | Server listener host. Defaults to `127.0.0.1`; accepts only `127.0.0.1` or `0.0.0.0`. A full launcher or desktop app restart is required; until then, a previous `0.0.0.0` listener remains exposed.                                                                                                                                                                        |
| `BB_SERVER_PORT`               | `env.json`, environment, or `--server-port`        | Startup-only            | HTTP listener port. Defaults to `38886`. A full launcher or desktop app restart is required after a persistent set or unset.                                                                                                                                                                                                                                                                                   |
| `BB_HOST_DAEMON_PORT`          | `env.json`, environment, or `--host-daemon-port`   | Startup-only            | Local host-daemon API port. Defaults to `38887`. A full launcher or desktop app restart is required after a persistent set or unset.                                                                                                                                                                                                                                                                           |
| `BB_LOG_LEVEL`                 | `config.json`                                      | Startup-only debugging  | Log level: `trace`, `debug`, `info`, `warn`, `error`, or `fatal`. A full launcher or desktop app restart is required.                                                                                                                                                                                                                                                                                          |
| `OPENAI_API_KEY`               | `env.json`                                         | OpenAI opt-in routes    | Required only when selecting explicit OpenAI provider routes such as `openai/gpt-4o-mini` or `openai/gpt-transcribe`.                                                                                                                                                                                                                                                                                          |

By default, helper inference and voice transcription use Codex credentials from
the host daemon. Run `codex login` on the host for the default path. Set
provider env keys only when opting into a non-Codex provider route.

With a ChatGPT subscription login, `codex/` voice transcription posts to a
`chatgpt.com` endpoint that sits behind Cloudflare bot protection. On some
networks Cloudflare challenges that request; bb retries, then reports
"Voice transcription is temporarily unavailable" and logs the Cloudflare
challenge on the server. If that happens often, route transcription through an
API key instead: `codex login --with-api-key`, or set `BB_TRANSCRIPTION` to
`openai/gpt-transcribe` with `OPENAI_API_KEY`.

The microphone picker in Settings → Voice Input is client-local. It stores the
selected browser `MediaDevices` device id in localStorage as
`bb.voiceInput.audioInputDeviceId`; it does not change `config.json` or the
server-side transcription model.

The built-in Push notifications plugin has two booleans, `webEnabled` and
`desktopEnabled`, both true by default. Change each with
`bb plugin config push-notifications set webEnabled false` (or `desktopEnabled`).
Web and desktop clients receive system notifications while a bb tab or window
remains open; browsers require HTTPS or localhost and per-device notification
permission. Settings → Notifications offers permission and test controls.
`bb push-notifications test <web|desktop>` broadcasts a test to connected,
permitted clients; it does not confirm OS display.

The builtin Keep Awake plugin has one autosaving configuration page with a
level picker and an all-or-selected host picker. Levels:

- `off`: the computer sleeps as usual.
- `working` (default): while a Local thread runs on a host, and for 10 minutes
  after, macOS runs `/usr/bin/caffeinate -i -s -w <worker-pid>`. The screen can
  still turn off. The plugin checks running threads on every thread status
  change and once a minute. A thread waiting over an hour on a question or
  approval stops counting. If the check fails, awake hosts stay awake.
- `always`: `/usr/bin/caffeinate -d -i -s -w <worker-pid>` while Cloudroom runs,
  so the screen stays on too.

`-s` applies on power only. Linux helpers keep the screen on at both levels.
Old saved settings upgrade once: the old switch's "on" becomes `always`, "off"
becomes `working` (an earlier migration saved "off" for every install).
Closing a laptop lid or choosing Sleep manually still sleeps the Mac. Configure it from an agent or
terminal with:

```sh
bapx-cli keep-awake status [--json]
bapx-cli keep-awake level <off|working|always> [--json]
bapx-cli keep-awake enable [--json]    # same as: level always
bapx-cli keep-awake disable [--json]   # same as: level off
bapx-cli keep-awake hosts all
bapx-cli keep-awake hosts <host-id>...
```

The **Remove AI co-authors** toggle in Settings → Defaults defaults to on. Cloudroom
adds a Git config hook to every process it starts, so commits drop agent
`Co-authored-by` lines (Claude, Cursor, Codex, Copilot, Gemini, and similar) and
keep human ones. It also turns off Claude Code's own commit attribution, and
ends the pull requests Claude Code opens with `Built with [Cloudroom](https://cloudroom.dev)`
in place of Claude's own line ([ADR](../../docs/adr/20261117-113618-built-with-cloudroom-pr-footer.md)).
The hook needs Git 2.54 or newer; older Git ignores it. When it removes a line,
it prints one line to stderr naming the setting below. In Cloud it only touches
real repositories: the session's own (any worktree or submodule), `/repos/<owner>/<name>`,
and `/code/<name>` in a Personal thread. Test fixture repos in `/tmp` or nested in
a project keep their trailers. Local still touches every repository, and Cloud
OpenClaw sessions always strip, even with the setting off. Use
`bapx-cli settings general stripAiCoAuthorsEnabled <true|false>`. Start a new
session after changing it. Cloud threads need a core with `strip_ai_co_authors`
support.

The **Command Guard** toggle in Settings → Agents → Command Guard defaults to on. It blocks a
small set of catastrophic shell-command patterns in new Local Codex/Pi/Claude
Code sessions and Cloud Codex/Pi sessions. Use
`bapx-cli settings general commandGuardEnabled <true|false>` or the existing
`system.updateGeneralSettings` API. Start a new session after changing it.
Personal guards and running commands are unchanged. Cloud starts require a core
with `command_guard` support when enabled. This is accident prevention, not a
sandbox; scripts, alternate tools, and obfuscated commands can bypass it.

The "Show diagnostic events" toggle in Settings → General → Privacy & diagnostics shows provider
environment resolution and raw provider events that bb does not yet understand.
It defaults to off in all builds. Warnings, errors, and model fallback remain
visible. An existing unhandled-provider-events preference is preserved.
Set it with `bb settings general showDiagnosticEvents <true|false>` or
`bb.sdk.system.updateGeneralSettings` using the `showDiagnosticEvents` field.
For older SDK callers, the general-settings API still accepts and returns
`showUnhandledProviderEvents` as a deprecated alias. Both names control the same
setting. When a read-modify-write payload contains conflicting values, the
value changed from the saved setting wins. Hidden diagnostics do not count
toward timeline event or byte limits.

The "Default thread followup behavior" picker in Settings → General changes the
active-thread composer shortcuts when no typeahead suggestion is active. A
queued message waits and then runs when the agent stops. A steer message goes
to the agent during the current run. The picker defaults to "Queue": Enter
queues and Command+Enter steers. "Steer" swaps them. Ctrl+Enter is the same
modifier shortcut on Windows and Linux. Existing saved preferences are preserved.
Set it with `bapx-cli settings general steerActiveThreadOnEnter <true|false>`,
where `true` is "Steer".

For a bapX Core-managed Codex session running a revision with [the #224 rejection fix](https://github.com/getwinharris/agency/pull/224), a matched login rejection is an exception: the remaining queue stays paused. Even the same email and plan do not verify the original billing workspace, so generic Resume cannot release it. Inspect the queued work, cancel it, or explicitly issue it in a new session instead. If Core has been rolled back to an earlier revision, do not Resume the held queue: the old binary may release it. Restore a Core revision containing the fix before handling that queue; use inspection, cancellation or a new-session reissue instead of generic Resume.

The "Streamer mode" toggle in Settings → General hides every `customModels`
entry from `~/.bb/config.json` in all model lists: the web and mobile pickers,
`bb provider models`, and `sdk.providers.models`. Turn it on before a screen
share so a private or early-access model id does not appear. It defaults to
off. The entries stay in `config.json`, and a thread that names a hidden model
explicitly still runs with it. Default model resolution for a new thread also
keeps the full list, so a provider whose only models are custom still starts.
A composer whose stored selection is a hidden model treats it as unavailable
and falls back to the provider default; the next send records that default, so
select the custom model again after you turn streamer mode off. Set it with
`bb settings general streamerMode <true|false>`.

The "New branch prefix" field in Settings → General sets the text bb
puts in front of every branch name it creates for a managed worktree or a new
checkout branch. It defaults to `bb/`, which produces
`bb/fix-login-flow-thr_ab12cd34ef`. Change it to `sawyer/` to group your branches
under your own namespace, or clear the field to create
`fix-login-flow-thr_ab12cd34ef` with no prefix. bb rejects a prefix that cannot
start a valid git branch name, such as one with a space or a leading `-`, and
the prefix is at most 64 characters. The prefix applies to branches bb creates
after you change it; it does not rename an existing branch or worktree. Set it
with `bb settings general managedBranchPrefix <prefix>`.

Archiving a thread saves its worktree's work to its branch and removes the
folder; unarchiving the thread or sending it a message brings it back. There
is no setting. See [Worktrees](worktrees.md#cleanup).

Settings → Agents → Harness lists every registered agent provider in picker order:
the default first, then the providers you started the most threads with in the
last 72 hours, then the rest in plugin install order. Drag a row to set your own
order instead (`customProviderOrder`; Picker order → Most used, or `[]`, goes
back). `defaultProviderId` is the provider new threads use when neither the
caller nor the project chose one (`null` means the first available provider in
picker order). Set it with `bb settings general defaultProviderId claude-code`
(or `null`).

Each provider row also shows its login on this Mac and in the Cloud (Log in or
Connect when missing), its CLI version, the Auto-update switch
(`providerAutoUpdate`), and its update status.
With Auto-update on, Cloudroom checks connected machines on startup, on
reconnect, and every two minutes. It installs updates as soon as it finds them,
even while threads run. Settings shows progress. A failed update retries
on the first check at least two minutes later. After two failures, the sidebar
offers Retry and automatic checks retry that version hourly. Standalone Codex and native Claude Code use their
own release channels.
The switch is off by default and shows for agents whose newest version
Cloudroom can read: npm CLIs and Cursor (from its install script).
Agents that can be installed but are not appear under "Not installed" with an
Install button. Settings → Updates covers Cloudroom itself and other machines'
CLIs; it links here for this Mac's agents.

The "Collapse finished turns" switches in Settings → Agents → Harness choose, per
provider, how a finished turn appears in the thread timeline. Collapsed, the
turn's work folds into one "Worked for" row and the final answer stays
visible. Flat, every step of the finished turn stays visible, as it was while
the turn ran, under a "Worked for" row that only shows the duration. Each provider declares its default (`completedTurnDisplay` on
its registration): every first-party provider defaults to collapsed. Your choice is stored in
`providerCompletedTurnDisplay`, a map of provider id to `collapse` or `flat`;
a provider without an entry uses its default. The display applies to existing
threads as well as new ones, and to the conversation outline and
`bb thread log`. Set it with
`bb settings completed-turns <provider-id> <collapse|flat|default>`, where
`default` removes your entry, and list every provider's current display with
`bb settings completed-turns`.

Each provider's own options live on its plugin: Codex memory and native
subagents under the Codex provider plugin, and Claude Code memory, native
subagents, and the Workflow tool under the Claude Code provider plugin.

Claude Code starts without its Claude in Chrome browser tools when bb runs it,
even when the interactive `claude` CLI has Chrome enabled by default. Turn the
tools on for bb threads with
`bb plugin config provider-claude-code set chromeEnabled true`. bb then starts
Claude Code with `--chrome`. The host needs the Claude in Chrome extension and a
claude.ai login; API-key sessions keep Chrome off. A change restarts the thread's
Claude process before its next turn and keeps the conversation.

Outside an open typeahead menu, Shift+Enter inserts a newline. On
coarse-pointer touch devices, the software-keyboard Return path inserts a
newline and the submit button sends.
iPadOS WebKit additionally preserves the Enter and Command+Enter shortcuts
above for a connected Magic Keyboard.

## Themes

`bb theme` controls CSS-variable overrides for the app palette and typography.
Custom themes live at `<bb-data-dir>/theme/<name>/theme.css`; use `bb theme dir`
to find the directory and `bb theme show [id] --css` to inspect resolved CSS.

The typography tokens are mode-independent and belong in the `:root, .light`
block:

- `--font-sans` controls app UI and body text.
- `--font-mono` controls code blocks, diffs, file paths, and previews.
- `--font-serif` controls serif prose.
- `--font-terminal` controls the integrated terminal's font family.

Always end font stacks with a generic fallback such as `sans-serif` or
`monospace`. The complete theme token reference is in the room-cli skill's
`references/theming.md`.

## Keyboard Shortcuts

`Mod+Shift+P` opens the quick palette: type to filter, then run a command with
Enter. It lists only commands that apply on the current surface, shows each
one's shortcut, and offers recently run commands first. The numbered
accelerator families and the relative cycle commands stay rebindable but
unlisted. Plugins can add their own rows, listed under "Plugins".

Settings → Keyboard edits app command shortcuts. Overrides are stored in the
server database, applied live to every connected window, and kept across
restarts. Resetting a shortcut removes its override so future bb releases can
continue to update the default. Clearing a shortcut explicitly disables that
command. Command context and native-only availability remain server-owned and
are not editable. Actions supported by both clients use the same resolved
bindings in the browser and desktop app; browsers may still reserve some chords
before bb receives them.

`Mod` means Command on macOS and Control on Windows/Linux. Numbered thread and
pane shortcuts follow Slack's browser-safe convention: web uses
`Control+1…9` on macOS and `Ctrl+Shift+1…9` on Windows/Linux, while desktop
uses `Mod+1…9`. The web aliases leave native browser `Mod+1…9` tab switching
untouched. Previous and next thread use `Mod+Shift+[/]` on desktop and
`Control+Shift+[/]` on the web.

Plugin commands use `plugin:<plugin-id>/<command-id>` as their stable binding
ID. For example: `bb settings keyboard set plugin:example/open-issue Mod+Shift+I`.
`bb settings keyboard reset plugin:example/open-issue` restores the plugin's
default; `set ... disabled` explicitly unbinds it. The SDK supports the same IDs
through `system.updateKeyboardSettings` and `system.config`.
Overrides survive plugin disable/re-enable and reload. Every active plugin
command appears in Keyboard Settings; commands without defaults start unbound.
Conflicting plugin defaults stay unbound and display the conflicting command.
The UI offers Replace binding or Cancel when assigning an occupied shortcut.
`keyboard list` includes all saved overrides and core effective bindings;
plugin defaults and availability are resolved in each app window, where the
plugin frontend runs. CLI/SDK callers should clear conflicting explicit
bindings in the same update; plugin defaults yield to explicit bindings.

The "Show keyboard hints when holding CMD / Control" preference defaults
to on. Set it with
`bb settings keyboard hints <true|false>`. Turning it off hides the
delayed shortcut badges without disabling any shortcuts.

| Area      | Command                                   | Default                           | Availability             |
| --------- | ----------------------------------------- | --------------------------------- | ------------------------ |
| Palette   | Quick palette                             | `Mod+Shift+P`                     | All clients              |
| Threads   | New thread                                | `Mod+N` / `Mod+Shift+O`           | Desktop / web            |
| Threads   | Search threads                            | `Mod+K` / `Mod+F`                 | All clients              |
| Threads   | Rename focused thread                     | Unassigned                        | Thread view              |
| Threads   | Archive focused thread                    | `Mod+W`                           | Thread view              |
| Threads   | Previous / next thread                    | Surface defaults above            | Desktop / web            |
| Threads   | Open visible thread 1–9                   | Platform defaults above           | Web / desktop            |
| Layout    | Previous / next chat pane                 | Unassigned                        | While split              |
| Layout    | Focus chat pane 1–8                       | Platform defaults above           | Split (web / desktop)    |
| Layout    | Maximize / restore chat pane              | `Mod+Shift+E`                     | While split              |
| Layout    | Close focused chat pane                   | `Mod+Shift+X`                     | While split              |
| Window    | New window                                | `Mod+Shift+N`                     | Desktop                  |
| Window    | Settings                                  | `Mod+,`                           | All clients              |
| Layout    | Toggle sidebar                            | `Mod+\`                           | All clients              |
| Panel     | New tab / close tab / toggle              | `Mod+T` / Unassigned / `Mod+J`    | All clients              |
| Workspace | Quick open file / toggle diff             | `Mod+P` / `Mod+D`                 | All clients              |
| Workspace | Open terminal                             | `Mod+Shift+Enter` / `Mod+Shift+T` | Web / desktop            |
| Workspace | Open in preferred app                     | `Mod+O`                           | All clients              |
| Composer  | Focus composer                            | `Mod+Shift+C`                     | All clients              |
| Composer  | Toggle model picker                       | `Mod+Shift+M`                     | All clients              |
| Composer  | Cycle model forward / backward            | `Alt+M` / `Alt+Shift+M`           | All clients              |
| Composer  | Cycle provider forward / backward         | `Alt+P` / `Alt+Shift+P`           | All clients              |
| Composer  | Cycle reasoning effort forward / backward | `Alt+T` / `Alt+Shift+T`           | All clients              |
| Browser   | Focus location / reload / find in page    | `Mod+L` / `Mod+R` / `Mod+F`       | Desktop embedded browser |
| Questions | Choose visible answer 1–9                 | `1` … `9`                         | While a question is open |

Cycle commands wrap in both directions. Reasoning cycles only through the
current model's supported efforts in canonical low-to-high rank order, not the
provider response order. The cycle shortcuts act only from the active composer
or an open picker; unrelated editable controls retain their Option-composed
character input. A configured app shortcut takes precedence in editable
controls; when no matching command handles a chord, the control retains its
native behavior.

In the terminal, app shortcuts that use `Command`, `Alt`, or `Ctrl+Shift` win
over the shell. Plain keys, Escape, and `Ctrl+letter` always reach the shell,
so on Windows and Linux only `Mod+Shift` shortcuts work there. `Mod+W` never
archives the thread from the terminal.

The desktop application menu uses the same resolved bindings for New Thread,
New Window, New Tab, Archive Thread, Close, and Settings. There is no separate
menu shortcut configuration.

`BB_SERVER_URL` does not change where full `npx bb-app` startup binds locally.
It is for commands that need to target an already-running server, such as the
bundled `bb` CLI or a standalone host daemon. The CLI can omit it when targeting
the default local packaged server at `http://127.0.0.1:38886`; set it for remote
or non-default servers.

## Client SSH Targets

`~/.bb/client.json` is local to the machine showing the UI. The CLI resolves the
remote server's host ID and stores a mapping from that server/work-host to an SSH
target known to the local machine. The remote server does not read this file.

Example:

```json
{
  "servers": {
    "https://bb.example.test": {
      "hosts": {
        "host_abc": {
          "sshAuthority": "devbox"
        }
      }
    }
  }
}
```

When a remote bb page asks the local helper to open a work-host path, the helper
uses this mapping to launch remote-capable editors and terminals over SSH.
Browsers or devices without a helper can still use bb; local editor actions are
simply unavailable.

## Custom ACP Agents

Known ACP agents appear when their CLI is installed on the host. bb exposes
`acp-opencode` when `opencode` is on PATH and can be launched as `opencode acp`,
`acp-omp` when `omp` (oh-my-pi) is on PATH, `acp-grok` when Grok Build's `grok`
CLI is on PATH and can be launched as `grok agent stdio`, and
`acp-hermes-agent` when Hermes' `hermes` CLI is on PATH, `acp-openclaw` when the
`openclaw` CLI is on PATH (it runs through the host's OpenClaw Gateway), `acp-devin` when
Devin's `devin` CLI is on PATH, `acp-droid` when Factory's `droid` CLI is on PATH
(launched as `droid exec --output-format acp`), `acp-kilo` when Kilo Code's `kilo` CLI is on PATH
(launched as `kilo acp`), `acp-cline` when the `cline` CLI is on PATH (launched as
`cline --acp`), `acp-kimi` when Kimi Code's `kimi` CLI is on PATH (launched as `kimi acp`), and `acp-agent-zero` when Agent Zero's `a0` CLI is on PATH (launched as `a0 acp`; it bridges to your Agent Zero server). `acp-cursor` is always listed.

Add your own agent through the ACP providers plugin's `customAgents` setting,
which holds a JSON array. In the app it is the multi-line editor on the
plugin's settings page (Settings → Plugins → ACP providers); from the CLI:

```bash
bb plugin config provider-acp set customAgents '[
  {"id": "amp", "displayName": "Amp", "command": "amp", "args": ["acp"]}
]'
```

Each entry needs `id` (lowercase letters, digits and dashes), `displayName`,
and `command`. bb derives the provider id `acp-<id>`; it never changes once a
thread has used it. An id bb always lists (`cursor`) is reserved; an id bb
lists only where the agent is installed (`opencode`, `omp`, `grok`,
`hermes-agent`, `devin`, `droid`, `kilo`, `cline`, `kimi`, `agent-zero`) is not, so an entry with that id REPLACES the shipped agent.
A replacing entry keeps the shipped agent's `nativeSkillRoots` unless it sets
its own, and bb still lists the roots that agent's host config names (its
config directory, compat trees, configured paths, plugins) either way.
Optional fields: `args`, `env`, `cwd`, `modelCli` (CLI model listing and
selection), `reasoningCli` (launch-time reasoning flags), `nativeReasoning`
(ACP `session/set_config_option` reasoning), `nativeSkillRoots` (native skills
in the composer, as `{"user": [...], "project": [...]}` relative paths; an
entry is a path or `{"path": ..., "recursive": true, "ancestors": true}` for
an agent that nests skills or reads them from every ancestor directory),
`permissionCli` (permission-mode launch flags), `permissionEnv`
(permission-mode environment variables, as `{"full": {...}, "workspaceWrite":
{...}}`; they override every other variable), `supportsManualCompaction`
(only if the agent accepts an explicit compaction request — bb hides
`/compact` otherwise), and `dialect` (the vendor side channels bb reads for
the agent: `cursor`, `opencode`, `omp`, or `grok`).

The change applies immediately: the plugin re-registers its providers when the
setting changes, with no restart and no `config refresh`.

A configured agent's command is local code execution and only works with a
co-located daemon.

### The deprecated `customAcpAgents` config array

Before ACP agents were plugin-owned, custom agents lived in `customAcpAgents`
in `~/.bb/config.json`. bb still **reads** that array so an existing agent keeps
working, logs a deprecation warning for each one, and never writes to it.
Support ends in 0.41 — move each entry into the `customAgents` setting above.
The two shapes are identical except that the setting has no `logo` field: a
plugin-registered provider's icon is a host glyph or an asset the plugin ships,
so a configured agent shows the generic tool glyph, and bb drops the field when
it reads the old array. A setting entry wins over a config entry with the same
`id`.

## Custom Models

Register extra picker models by editing top-level `customModels` in
`~/.bb/config.json`. Use this for a model the provider accepts but does not
list, such as a non-public preview id. This list has no set/unset CLI surface:
edit the JSON, then restart the app.

```json
{
  "customModels": [
    { "providerId": "claude-code", "model": "claude-example-preview" },
    {
      "providerId": "acp-my-agent",
      "model": "my-proxy/my-model",
      "displayName": "My Proxy Model"
    }
  ]
}
```

`providerId` accepts a built-in provider id (`codex`, `claude-code`, `pi`,
`acp-cursor`) or any `acp-*` provider id: an installed-only plugin provider
such as `acp-opencode`, or a custom ACP agent's derived `acp-<id>`. `displayName` is
optional; bb derives the label from the model id when it is omitted. bb skips
an invalid entry with a warning and keeps the rest of the config.

Each entry appears in `bb provider models <providerId>` and in the model
picker after the provider's own catalog. The provider catalog wins on a model
id collision. The "Streamer mode" General setting
(`bb settings general streamerMode true`) hides every entry from these lists
until you turn it off again.

A `customModels` entry only makes the id selectable; the provider must still
accept it. Built-in providers such as `claude-code` and `codex` accept
unlisted ids. An ACP agent receives the id over the protocol at session start
and can reject it. OpenCode rejects a model that is not in its own catalog,
so do not pin OpenCode models here: add the model to the OpenCode config and
bb discovers it automatically.

An OpenCode "agent" (build, plan, or a custom primary agent) is a session
mode, not a model, so it does not belong in `customModels`. bb does not select
OpenCode agents; set the default agent in the OpenCode config instead.

## Agent Instructions

bb can inject user-level and workspace-level agent instructions into every
provider-backed thread's system prompt, alongside the skills convention.

For user-level defaults across projects, create `AGENTS.md` in the bb data dir:

```
<dataDir>/AGENTS.md
```

For repo-specific guidance, create `.bb/AGENTS.md` at the workspace root:

```
<workspace>/.bb/AGENTS.md
```

The file contents are appended alongside enabled plugin instructions when a
provider session starts, so the guidance applies regardless of which provider
runs. When both files exist, `<dataDir>/AGENTS.md` is appended first and
`<workspace>/.bb/AGENTS.md` second. An empty or whitespace-only file is treated
as absent.

No agent loads `.bb/AGENTS.md` natively, and provider-native instruction files
(`CLAUDE.md` for Claude Code, a repo-root `AGENTS.md` for Codex) remain
provider-specific. bb reads the files above itself and injects them, so use them
for guidance you want every bb thread to receive regardless of provider.

## Skills

User-level skills live under `~/.cloudroom/skills/<name>/SKILL.md`, shared by
every Cloudroom instance on the computer. Older versions kept them in
`<dataDir>/skills`; the server moves them on start. Project skills live under
`<workspace>/.bb/skills/<name>/SKILL.md` and override same-named user or plugin
skills. Running plugins contribute another tier: `skills/<name>/SKILL.md`
files in an installed plugin (relocatable via the manifest's `bb.skills` field)
are imported while the plugin is loaded, subject to its agent configuration.
Project and user skills override plugin skills by name. BB guide owns the
four bundled core skills and can disable them together or individually.

bb indexes each provider's native skill roots for that provider's `/` command
menu. Each provider plugin declares where its agent keeps skills and slash
commands, and resolves on the host what only that machine and workspace know
(a moved config directory, installed vendor plugins, config-file entries); bb
itself knows no agent's layout. The Skills page and `bb skill list` show
native skills for every provider whose plugin declares or resolves roots. The
table lists what the shipped plugins declare and resolve.

| Provider     | User roots                                                                                               | Project roots                                                                                                |
| ------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Codex        | `~/.agents/skills`, `$CODEX_HOME/skills`                                                                 | `.agents/skills` from the repository root to the current directory, plus `.codex/skills`                     |
| Claude Code  | `$CLAUDE_CONFIG_DIR/skills` or `~/.claude/skills`, plus enabled plugin skills                            | `.claude/skills` from the repository root to the current directory, plus enabled plugin skills               |
| Pi           | `~/.pi/agent/skills`, `~/.agents/skills`                                                                 | `.pi/skills` and `.agents/skills` from the repository root to the current directory                          |
| Cursor       | `~/.cursor/skills`, `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`                            | The same four roots in the workspace                                                                         |
| OpenCode     | `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`                                      | `.opencode/skills`, `.claude/skills`, and `.agents/skills` from the repository root to the current directory |
| omp          | The active `~/.omp/.../agent` roots and supported Pi, Agents, Claude, Codex, and OpenCode roots          | `.omp/skills` and the supported compatibility roots from the repository root to the current directory        |
| Grok Build   | `$GROK_HOME/skills` or `~/.grok/skills`, plus `~/.agents/skills`, `~/.claude/skills`, `~/.cursor/skills` | The same four roots from the repository root to the current directory                                        |
| Hermes Agent | `$HERMES_HOME/skills` or `~/.hermes/skills`                                                              | None                                                                                                         |

OpenCode also uses `$OPENCODE_CONFIG_DIR/skills` when that variable exists.
Pi and omp use `$PI_CODING_AGENT_DIR` when that variable exists. omp also uses
`$OMP_PROFILE` or `$PI_PROFILE` to select its active profile root. Cursor and
Hermes can organize skills in category directories. bb scans those roots
recursively. Pi settings and packages can add skill paths. omp reads
`skills.customDirectories` from its YAML configuration. Hermes reads
`skills.external_dirs` from `config.yaml`.

Grok reads recursive paths from `[skills].paths` in `config.toml`. It also reads
enabled Grok and Claude-compatible plugin skills. Its Cursor and Claude
compatibility roots follow the related config and environment switches.

### Install an Agency skill in native agents

The [release notes](release-notes.md) track public availability. Discovery of a
project skill depends on the locally installed agent and its configuration.

From the target Git checkout, install the bundled `file-tree` skill from
Agency’s GitHub repository. Keep any existing project copy. Use Node.js and
Git for the installer and the bundled tree command. Set `agency_revision` to
a reviewed Git commit to pin the skill source.

```sh
agency_revision=main
if [ ! -e .agents/skills/file-tree ] && [ ! -L .agents/skills/file-tree ]; then
  npx --yes skills@1.9.0 add "https://github.com/getwinharris/agency/tree/$agency_revision/skills" \
    --agent codex opencode --skill file-tree --copy --yes &&
    node .agents/skills/file-tree/scripts/tree.mjs .
fi
```

Codex and OpenCode discover the same `.agents/skills/file-tree/SKILL.md` from
the target workspace. In a fresh Codex session, open the skills picker with
`$`. Run `opencode debug skill` from the workspace to see OpenCode's discovery.

For Hermes, add the target workspace's absolute `.agents/skills` path to
`skills.external_dirs` in the chosen profile's `config.yaml`, keeping any
existing entries. Run `hermes skills list --source local --enabled-only` in
that profile and check for `file-tree`. An external directory remains available
to that Hermes profile when it changes projects, so use a dedicated profile if
the skill should stay with one workspace.

Agent Skills package instructions and supporting files. Install bb extensions
that add desktop UI, background jobs, or server routes through `bb plugin install`.
For callable MCP tools, register the tool server separately through the native
client's MCP commands. Codex, OpenCode, and Hermes each provide `mcp add` and
`mcp list` for managing their own server connections.

#### Read a published site's revision over MCP

The read-only site connector uses Streamable HTTP at `https://bapx.in/mcp`.
An operator can grant one client access to the selected publication of one
approved project for 24 hours. Ask the operator for a separate credential for
each client. Store it in the client's secret store. The server checks the
project binding on every read and accepts revocation immediately on subsequent
requests.

For Codex, set `BAPX_SITE_TOKEN` privately in the client environment and
register the endpoint:

```sh
codex mcp add bapx-site --url https://bapx.in/mcp --bearer-token-env-var BAPX_SITE_TOKEN
```

Claude Code 2.1.341 also connected in isolated testing with a dedicated bearer.
Check the server with `claude mcp list` after registering it through your
client's approved secret configuration. Hosted Claude OAuth and model execution
were outside that test.

Clients supporting Streamable HTTP and a bearer header can call
`bapx_site_status` with empty arguments. It returns the assigned hostname
and the revision selected in the publication store. Confirm public DNS, TLS
and HTTP reachability separately. The tool cannot publish, browse other sites,
use a model, or run a sandbox task. See the
[operator guide](../../deploy/README.md#issue-a-read-only-site-connection).

#### bapX enterprise workflow skill

Use the [bapX enterprise workflow skill](../../skills/bapx-enterprise-workflow/SKILL.md)
to prepare a scoped team handoff from an approved Git project. It reuses the
existing skill catalog; no new plugin, tool server, or account permission is
needed. It describes local project maps and indexes, authorized GitHub
context, Browser Use, and Automations. A paired private Core is an
authorized pilot, not evidence of public Cloud availability.

On an Agency source checkout, run `./gui/apps/cli/bin/bapx-cli repo skills list`
and `./gui/apps/cli/bin/bapx-cli repo skills read bapx-enterprise-workflow`.
For native discovery, use a reviewed Agency checkout and copy that one
`SKILL.md` into `.agents/skills/bapx-enterprise-workflow/` in the intended Git
project. Preserve existing files and do not copy through symlinks. Verify that
name in the Codex skills picker or `opencode debug skill`; an authorized
Hermes profile can verify it via its local skills list as described above.
This is not a public installer, a provider connection, or a permissions change.

#### Ego browser in Agency

For real-browser work, use the bundled `ego-browser` skill and the @ego
integration on an authorized host. The skill guides browser usage and
verification. Confirm availability with `ego-browser --help` on that host.

## Multi-machine

Settings → Machines offers Manual machine setup (the built-in `manual` provider)
alongside installed cloud, SSH and Tailscale providers. Manual machine setup prints
a private enrollment command and waits for the daemon. The one-line command
downloads `/install.sh` with a short-lived enrollment header. The server embeds
the pending bootstrap in its uncached response; cancelled, expired, or consumed
enrollments are rejected. `bb machine create
--provider manual` follows the same lifecycle; `--no-wait` returns the creating
host ID. Manual machines never suspend or retire automatically. Removal
revokes access; run the original installer with `--uninstall --host-id <id>` on
that machine to uninstall its daemon. The local host remains provider-less.

Settings → Machines can also rename and remove machines; project settings can add a path or clone source on
each machine; and thread creation can target any enrolled machine with a usable
source. The CLI equivalents are `bb machine list`, `bb project create
--machine <id-or-name> ...`, `bb project source add --machine <id-or-name>
...`, and `bb thread spawn --machine <id-or-name> ...`.

Multi-machine execution is independent of browser access. Tailscale and bb
connect let another browser reach the bb server; multi-machine support lets
that server dispatch work to non-primary host daemons. The Settings → Machines
installer can use a paired bb connect account to route the daemon and its CLI
back to the server. Machine credentials remain locally managed as described at
the top of this document.

Each machine has a permission ceiling (`maxPermissionMode`, default `full`).
The server resolves every thread on that machine down to the ceiling, so a
paired sandbox machine can keep Full Access while a personal machine stays at
Auto or Manual. A provider that supports no mode under the
ceiling is refused on that machine. Only an owner session sets it, on the machine
page (Settings → Machines → the machine, which also carries that machine's
projects, provider CLIs, update state, and rename/remove); it is deliberately
absent from the SDK and the `bb` CLI,
and machine credentials are rejected at both the bb connect gate and the
server. The boundary it defends is machine-to-machine: a process already
running on the server machine has the data directory and the server itself, so
it is trusted as the owner here exactly as it is for renaming or removing a
machine. The current value is readable through the host API and
`bb machine list --json`.

Machine installation and daemon protocol repair use the owning server as the
distribution source: `/install/version` reports the server package/protocol and
`/install/bb-app.tgz` serves its exact host-only package with a SHA-256 digest
and strong ETag. That package contains the daemon, its workers and native
dependencies, and the bundled `bb` CLI; it omits the server and web app. The
installer verifies the digest and skips the download and npm install when its
recorded installed digest receives `304 Not Modified`. If the package route
fails, installation stops with an error and prints the server's reason (`503
host_package_unavailable` when the server can't build the package); it never
falls back to npm or a `bb-app` on PATH. It installs the package under
the machine's bb data directory rather than npm's system-wide prefix, so
enrollment needs neither `sudo` nor a global npm configuration.
Installed services enable `--auto-update`; remove that flag from the launchd
plist or systemd user unit and reload the service to opt out. Updates only move
to a newer server protocol, retry failures with a persisted exponential backoff
from 5 seconds to 5 minutes, and never downgrade a daemon. Settings → Machines
and `bb machine retry-update <id-or-name>` can bypass the current backoff after
a transient failure.

## Sidebar preferences

Sidebar layout preferences are stored on the server in a keyed registry so
every window, device, and the CLI read the same value. Each key has a typed
schema, a default, and a revision that increments on every write. Writes name
the revision they expect and receive `409 ui_preference_conflict` when another
client wrote first, so a stale window cannot silently clobber a newer value.

| Key                               | Value                                               |
| --------------------------------- | --------------------------------------------------- |
| `sidebar.organizationMode`        | `project`, `chronological`, `machine`, or `harness` |
| `sidebar.chronologicalSort`       | `updated`, `created`, `alpha`, or `none`            |
| `sidebar.sectionSorts`            | Sort per section id; falls back to the global sort  |
| `sidebar.sectionOrder`            | Section id list for **By project**                  |
| `sidebar.manualSectionOrder`      | Section id list for **Manually**                    |
| `sidebar.machineSectionOrder`     | Section id list for **By machine**                  |
| `sidebar.harnessSectionOrder`     | Section id list for **By harness**                  |
| `sidebar.collapsedSections`       | Collapsed built-in sections (`pinned`, `threads`)   |
| `sidebar.collapsedProjects`       | Collapsed project ids                               |
| `sidebar.collapsedThreads`        | Thread ids whose children are collapsed             |
| `sidebar.collapseChildThreads`    | `true` collapses every thread with children         |
| `sidebar.expandedThreads`         | Thread ids expanded while that is on                |
| `sidebar.collapsedEnvironments`   | Collapsed environment ids                           |
| `sidebar.collapsedThreadSections` | Collapsed thread section ids                        |
| `sidebar.collapsedMachines`       | Collapsed machine ids                               |
| `sidebar.collapsedHarnesses`      | Collapsed harness provider ids                      |
| `sidebar.footerOrder`             | Footer action order                                 |
| `sidebar.hiddenFooterItems`       | Footer actions moved into More                      |
| `sidebar.pluginPanelOrder`        | Navigation entry order                              |
| `sidebar.visiblePluginPanels`     | Navigation entries shown, or `null` for every entry |
| `sidebar.navigationProvider`      | Plugin key, `__automatic__`, or `__builtin__`       |
| `sidebar.threadListProvider`      | Plugin key, `__automatic__`, or `__builtin__`       |
| `appearance.theme`                | `light`, `dark`, or `system` (default)              |
| `appearance.showSubagentBar`     | `false` hides the subagent bar under thread titles  |
| `defaults.startingMachine`        | `last` (default: Cloud, except a project where Local was picked in the last 24 hours) or `cloud` |
| `defaults.showUltraEfforts`       | `true` adds Claude Ultracode and Codex Ultra to the effort menu (default `false`) |

By project (`project`) is the default for `sidebar.organizationMode` when no
value is saved. Existing server and legacy browser choices are preserved.
`appearance.theme` and `defaults.startingMachine` also keep a local copy
(`bb.theme`, `cloudroom.startingMachine`) so each window applies them before the
server answers; a window's existing local choice moves to the server once.

Read and write them with:

```sh
bb settings ui list [--json]
bb settings ui get <key> [--json]
bb settings ui set <key> <value> [--json]
bb settings ui reset <key> [--json]
```

`set` takes a plain string for enum and provider keys and JSON for lists and
`null`, for example `bb settings ui set sidebar.organizationMode machine` or
`bb settings ui set sidebar.sectionOrder '["threads","pinned","projects"]'`.
It reads the current revision first and retries once on a conflict. `reset`
writes the default and advances the revision. The SDK exposes the same
operations as `sdk.system.uiPreferences.list()`, `.set({ key, value,
expectedRevision })`, and `.reset({ key })` over `GET /preferences/ui`,
`PUT /preferences/ui/:key`, and `DELETE /preferences/ui/:key`. Every write
broadcasts a `ui-preferences-changed` system change to connected clients.

The sidebar waits for these values alongside the project list, so it never
paints a default layout that then snaps to the saved one. The first client to
reach a server that has never stored a key uploads the value it finds in the
old browser storage once, then deletes that copy, so an existing layout
survives the upgrade; a second device that loses that race adopts the server
value. A change on one device reaches every other connected window through the
`ui-preferences-changed` broadcast without a reload.

Sidebar width and open state stay in the browser because they depend on the
window size.

### Thread naming

Settings → General → Thread naming chooses the model. The naming rules are in Settings → Prompts → Feature prompts.
A Claude model names threads on the account in use (Settings → Agents → Accounts), or on this machine's own Claude login when no account is added.
Local and Cloud threads retry failed naming automatically. Each model gets 30 seconds.
Retries wait 10 seconds, 30 seconds, 1 minute, 2 minutes, then 5 minutes between attempts.
Pending names survive app restarts. Setting a name manually cancels automatic naming.

### Thread purpose

Hovering a thread's title shows its purpose: one short line on its goal and current state, plus a percent done.
It is written from the first message alongside the name, then rewritten after every reply. It never changes the title.
Settings → Thread purpose turns it off (`threadPurpose.enabled`, on by default), picks the model
(`threadPurpose.model`), and sets reasoning effort (`threadPurpose.reasoningEffort`, default medium).
Its Show in sidebar switch (`threadPurpose.showInSidebar`, on by default) hides only the card on sidebar threads.
The default model is Haiku 5.5 on Claude Code, falling back to GPT-6 Luna on Codex. Codex-only users get GPT-6 Luna.
With neither signed in on this Mac, no purposes are written.
`bapx-cli thread show` prints it.

### Wrong-project hint

While you type a new thread's prompt, a line under the project picker suggests another project when Jev is sure the
prompt belongs there. The first Enter switches the project; the second sends. Clicking Send always sends. Esc hides it for that prompt.
It checks after a 500 ms typing pause once the prompt has 5 words, and never checks the same text twice.
Each project gets a one-paragraph summary from the Thread purpose models, written 30 s after the app starts and when a project is added, and rewritten every 7 days; projects with no
folder on this Mac are skipped. Settings → Wrong-project hint turns it on or off (`projectNudge.enabled`; null is on
for paid plans and off for Free) and sets how sure Jev must be (`projectNudge.confidence`, 1–99 percent, default 70).
Settings → Smart search turns Jev ranking in Cmd+K on or off (`search.smart`; null is on for paid plans and off for Free).
Off keeps search on this Mac.

### Sidebar footer

Settings → Appearance → Sidebar footer lets users reorder and hide built-in and
registered plugin actions. Right-click an action and choose Hide to move it into
More. More appears only when registered actions are hidden; they remain usable.
Hiding an open disclosure closes it; selecting it from More opens it again.

The UI preferences `sidebar.footerOrder` and `sidebar.hiddenFooterItems` contain
stable IDs: `builtin:settings`, `builtin:report-bug`, and
`plugin:<encoded pluginId>/<encoded registrationId>` (URI-encoded components).
Unknown and disabled-plugin IDs are retained across reloads; new actions default
visible. The existing SDK UI preferences and CLI manage the same values:

```sh
bb settings ui set sidebar.hiddenFooterItems '["builtin:report-bug"]'
bb settings ui set sidebar.footerOrder '["builtin:report-bug","builtin:settings"]'
bb settings ui reset sidebar.hiddenFooterItems
```

## Thread splits

Thread splits enable up to eight panes in the app's multi-pane thread view and
its sidebar, menu, and keyboard split controls. Edge placement creates panes
through the eighth pane; at the eight-pane limit, opening a new thread with an
edge placement replaces the focused pane. Every pane header can temporarily
maximize that pane without unmounting or resizing the underlying split tree;
the same control restores the exact arrangement. Maximization follows focus and
newly opened panes, closing the maximized pane restores the surviving layout,
and both the split tree and maximized pane restore after reload. Compact
viewports show the ordinary single-page surface while preserving that desktop
layout state.
It also enables explicit split placement through
`bb thread open <thread-id> --split right|down|left|top|replace` and the matching
SDK request, plus pane presentation controls through
`bb thread pane maximize|restore|toggle|spotlight|clear-spotlight [thread-id]` and
`sdk.threads.paneAction({ threadId, action })`. Pane actions apply only when the
target thread is already open in a multi-pane app window; the response reports
how many connected clients received the broadcast. `spotlight` focuses the
target pane and persistently dims the others; `clear-spotlight` focuses it and
persistently restores undimmed splits.

## Accounts

The builtin Accounts plugin is always on (ADR 0194). Connect up to 30 Claude
Code and 30 Codex subscriptions at the top of Settings → Agents → Claude Code
or Codex. The machine's own CLI login is the first entry and is never copied, so
the CLI and Cloudroom never refresh the same token.

Every Local and Cloud thread, old and new, uses the selected account from its
next turn (ADR 0197). **Use** selects another; nothing switches automatically. A
turn that hits a subscription limit marks the account "Limit hit". The mark goes
at the reset time or when that limit lifts. Reload checks Claude again after a
plan upgrade. A new successful turn also clears a general account limit. The sidebar
usage box shows each provider's in-use account in a chip; with several accounts,
the chip's dropdown switches between them.

**Claude Code:** adding an account takes two browser approvals. A full
`claude auth login` signs in the account's own Claude folder,
`<data-dir>/plugins/accounts/profiles/<id>/`, and Claude renews it in its own
Keychain entry. Then `claude setup-token` gives Cloud a one-year token, kept in
0600 files under `<data-dir>/plugins/accounts/secrets/`. Both must be the same
organization. Local Claude Code runs with `CLAUDE_CONFIG_DIR` set to the folder,
so claude.ai connectors load, and rebuilds its session silently on a switch. The
folder links chat history, settings, skills, and plugins to `~/.claude` and gets
a copy of the user's MCP servers and their OAuth sign-ins (`mcpOAuth` from the
main Keychain entry or `.credentials.json`; unexpired access tokens only, no
refresh tokens) before each turn. Accounts added before full
logins keep running on `CLAUDE_CODE_OAUTH_TOKEN` until **Sign in again**. Adding
an account never switches; the machine's own login stays a tile. Once Cloud is on
another account, the first **Use** on it asks for one `setup-token` approval so
Cloud can follow it. The
selected Claude account becomes the Cloud Claude login through
`POST /api/v1/cloudroom/account/claude/token`.

**Codex:** accounts need a Cloudroom sign-in. They sign in with OpenAI's device
code, and the website keeps them and is the only place that renews them (ADR
0195). This machine and sandboxes get access tokens only; the machine caches
them in `<data-dir>/cloudroom-codex-accounts.json` (0600), so Local threads keep
working while the website is unreachable. Local Codex signs its app server in
memory with `chatgptAuthTokens`, so `~/.codex` stays untouched and the token
never reaches agent shells. Sandboxes get the selected account as
`~/.codex/auth.json` without its refresh token, and it is never saved back over
the Mac's own login. "This Mac" stays selectable: Cloud then uses the copy of
the Mac's login, as before. Codex accounts that older versions kept on the Mac sign in again.

After a switch, awake Cloud sessions of that agent sleep once idle, so their
next message restarts them with the new login. Awake sandboxes get a new Codex
login at once, and Core sends "keep working" to threads a usage limit stopped
(ADR 0117). Asleep sandboxes are not woken.

## Cloudroom Connect

Cloudroom Connect opens this Mac's Cloudroom from a phone or another computer at
`https://<id>.cloudroom.run`, through our relay (`apps/connect/`, ADR 0184). The
builtin **connect plugin** (`plugins/connect/`) registers this Mac once you are
signed in to Cloudroom, stores its relay credential in the plugin's kv storage,
and holds the tunnel in its background service: it proxies relayed requests to
the server's own loopback and reconnects with capped backoff. There is no
foreground client and no pairing step.

- `bapx-cli connect phone` prints the phone setup link, cloudroom.dev/m.
  `bapx-cli connect sign-out-phones` ends every phone session.
- `bapx-cli connect expose <port>` run from a thread shares that thread
  environment's enrolled host. Server-host URLs are
  `https://<id>--<port>.cloudroom.run`; remote hosts use
  `https://<machine-id>--<port>.cloudroom.run` and proxy directly through the
  owning daemon. Outside a thread the command defaults to the server host;
  `--host <name-or-id>` overrides host resolution. Only phones and browsers
  signed in to this Mac can open a share. `unexpose` and `shares` use the same
  host resolution; their JSON rows include `hostId`, `hostName`, `port`, and
  `url`, and `shares --json` also includes the resolved `host`.
- A shared app sees a loopback `Host` and no `X-Forwarded-Host`. Rails and
  Django need a small dev-only setup to build share URLs and pass CSRF. The
  `share-server-links` skill has the recipe.
- Remote hosts from Settings → Machines get their own relay credential, sent as
  `x-bb-connect-machine`. The relay forwards their `/internal` and `/api/v1`
  calls as a machine and refuses host-management changes. Removing the machine
  revokes the credential.
- Disabling the plugin (`bapx-cli plugin disable connect`) cuts off all remote
  access; `bapx-cli plugin enable connect` restores it.

## Message editing

Message editing is available for eligible, accepted root user messages in a
Codex, Claude Code, or Pi thread, including failed or incomplete turns. Grouped
multi-message requests are not yet editable. Opening the editor does not change
history; if the thread is running, submission stops the current turn and waits
for it to settle before atomically replacing that message and every later turn
while keeping workspace changes.

## Experiments

Experimental surfaces are changed in Settings → Updates → Experiments or with
`bb settings experiment <key> <true|false>`. All experiments start off.
The default-off `changelogPreview` experiment shows the latest release notes
as a compact, dismissible card on Settings → Updates.
The `mobileApp` experiment turns on pairing for the bb mobile app: the
**Add mobile device** card under Settings → Remote access and the
`bb connect machine-code` command (see "Pairing the bb mobile app" above). It
is off by default while the app is in early access.

BB releases restorable provider sessions after 30 idle minutes. The daemon
checks for these sessions every five minutes. Active turns, commands, agents,
workflows, and monitors keep their sessions loaded.

The `sidebarProgressiveDisclosure` experiment is off by default. In **By
project** and **By machine**, it shows the first five groups in the current sort
order, keeps attention groups visible, and reveals ten more per **Show more**
click. Revealed groups stay visible through activity and sort-order changes.
**Manually** is unchanged. Toggle it with `bb settings experiment
sidebarProgressiveDisclosure <true|false>`.

The `timelineWindowing` experiment is on by default. When enabled, long
timelines and large expanded timeline details retain stable height-preserving
wrappers while mounting only rows near their active scrollport. Toggle it with
`bb settings experiment timelineWindowing <true|false>`.

The `multiMachinePicker` experiment is off by default. When enabled, projects
with at least three machines use a searchable, target-first environment picker,
and machine-only pickers become searchable when they have more than five
machines. Toggle it with `bb settings experiment multiMachinePicker
<true|false>`.

## Thread Timeline Window

Timeline pages select conversation groups using user-message anchors. The
`BB_FF_TIMELINE_WINDOW_EVENT_BUDGET` setting (default 1500) guides the number
of groups selected and limits the number of content leaves returned. Grouping
loads complete selected turns, their delegation descendants, and lifecycle
context. The setting is not a hard limit on query bytes, event count, or CPU:
one large turn can require substantially more work.

Pages target 4 MiB of rendered rows. An oversized group is continued by an
opaque content cursor after grouping. Turn/delegation ancestors keep their
canonical IDs, source ranges, and summary counts while their children are
paged. A single indivisible row may exceed the byte target; its content is not
silently discarded. Retained tool-output previews and full-output availability
continue to use the large-output sidecar policy.

A walk is bound to its initial history sequence, grouping version, and display
options. Appends do not move that snapshot. Edits, deletions, or out-of-order
insertions invalidate its cursor, including after a server restart. A new
latest response replaces the client's loaded snapshot when its identity
changes; old page responses cannot merge into it. This conservative behavior
also handles late events that change earlier grouping. It can require loading
older pages again during live updates.

Older activity loads as the user scrolls. `bb thread log --all` walks one
snapshot and joins repeated summary ancestors; rerun it if an edit invalidates
the walk. The API and SDK contract is described in
[timeline-pagination.md](timeline-pagination.md). The budget is a server-start
operator setting, not an app preference.

Timeline builds slower than 150ms log `Thread timeline build blocked the event
loop` with a per-stage breakdown, and event-loop stalls over 500ms log `Event
loop stalled`. Both log at `info`, so they are visible in `~/.bb/logs/` without
raising `BB_LOG_LEVEL`.

## Plugins

Plugins are on by default. Builtin plugins, including connect, ship with bb;
user-installed plugins come from `bb plugin install` or the bundled official
store.

Plugin state lives under the data dir:

```
<dataDir>/plugins/<id>/data.db     Per-plugin SQLite database
<dataDir>/plugins/<id>/secrets/    Secret settings and the plugin HTTP token
<dataDir>/plugins/<id>/logs/       bb.log output (plugin.log, JSONL, rotated
                                   at 5MB; read with `bb plugin logs <id>`)
<dataDir>/plugins/git/, npm/       Managed installs for git:/npm: sources
<dataDir>/marketplaces/staging/    Throwaway checkouts a git: marketplace
                                   refresh reads its manifest from, deleted
                                   as soon as the catalog is stored
<dataDir>/skills-generated/        Server-generated skills (the
                                   plugin-commands skill listing plugin CLI
                                   commands, injected into agent threads)
```

BB's official plugins (GitHub, Docs, Memory, and Tasks) ship bundled
inside the app and install from the local bundled copy — no network, no remote catalog.
Discover them with `bb plugin search` or the Plugins page; users
cannot add, remove, or configure the bundled official plugin set. Installed official
plugins are pinned to the bundled copy and update with BB app releases. Local
path installs remain available directly through `bb plugin install ./path` or
`path:...`, and direct `npm:`/`git:` installs stay supported.

Marketplace catalogs and their validated icon bytes live in the bb database,
not on disk. `bb marketplace add|list|refresh|remove` and Settings → Plugin
marketplaces manage them; the reserved `bb-community` marketplace comes from
`BB_MARKETPLACE_URL` and cannot be added or removed. Adding a marketplace
installs nothing, and removing one keeps its installed plugins as direct
installs.

### Multi-plugin repositories

A repository can hold several plugins. Each plugin directory keeps its own
`package.json` and `bb` manifest; an optional `.bb/plugins.json` collection
manifest at the repository root indexes them:

```json
{
  "$schema": "https://getbb.app/schemas/plugins.schema.json",
  "schemaVersion": 1,
  "name": "acme-plugins",
  "plugins": [
    { "name": "notes", "source": "./plugins/notes" },
    { "name": "status", "source": "./plugins/status" }
  ]
}
```

The file is strict: `schemaVersion` must be `1`, names match
`^[a-z0-9][a-z0-9-]*$`, unknown fields and duplicate names are rejected, and
each `source` is a repository-relative directory starting with `./` — absolute
paths, `..`, empty segments, and the repository root itself are refused. An
invalid file is rejected whole. The manifest is an index only; it never
overrides a plugin's identity, branding, entry points, or engine ranges.

Install one plugin of the repository with
`bb plugin install git:<url>[@<ref|semver-range>] --plugin <name>` (resolves a collection
entry) or `--subdirectory <relative-path>` (the primitive, which needs no
collection manifest). Both flags work for `path:` sources and are mutually
exclusive. Installs from the same repository and commit share one cached
checkout, and the selected subdirectory is recorded with the install, so
`bb plugin outdated`, `update`, rollback, and `remove` act per plugin. A
repository that has a collection manifest and is not a plugin itself refuses
an unselected install and lists its entry names.

### Plugin updates

Bundled builtin and official plugins update with BB app releases. For direct
`git:`/`npm:` installs, update application is manual: `bb plugin outdated` or
the "Check for updates" key on the Plugins page checks tracking sources, and
`bb plugin update <id>` / `bb plugin update --all` or the "Update x.y.z" pill
applies compatible candidates. The server also checks every installed plugin
every 6 hours (the first check runs when any plugin has no recorded check or
the oldest one is older than 6 hours), at most four plugins at a time, and a
manual check joins a sweep already in flight; a check only records what is
available and never installs or runs plugin code. There is no automatic plugin update
application or update audit feed. Reinstalling an already-installed managed plugin is
refused — use `bb plugin update`. Before activation bb snapshots the plugin
database, host-managed settings/storage/schedules, secrets, and registration.
A failed activation restores that snapshot and records the latest failure on
the plugin so it can be surfaced as needing attention.

### Provider retry plugin

The builtin Provider retry plugin is enabled on fresh installations. When a turn
fails on a structured Codex or Claude Code subscription-window limit that
reports a reset time, it queues that turn after the window opens. It also
retries structured provider overloads with exponential backoff and jitter.
Prior output or tool activity does not block recovery. If the provider accepted
the failed input, core sends an agent-only continuation; if it rejected the
input before starting, core re-sends the original message as agent-only. Disable
the plugin under Settings → Plugins or with
`bb plugin disable provider-retry`.

It never blocks a send. A remembered rate limit is a stale picture of the
provider's state, so the plugin never refuses a dispatch on one — if you raised
your plan or the window opened early, the next send simply works. The cost is
that several threads on one exhausted subscription each fail once before each
schedules its own retry; the retries are jittered so they do not all wake in the
same instant. Overload retries start after 5–10 seconds, double their delay
after each failure, and share the five-total-attempt cap with limit retries.
The `maximumWait` setting defaults to `6 hours`; resets beyond that horizon are
not scheduled. Choose `24 hours` or `No limit` under the plugin settings, or
configure it from the CLI:

```bash
bb plugin config provider-retry set maximumWait "24 hours"
```

A pending retry is a queued row on the thread, not an in-process timer, so it
survives a restart and shows its reason and time on the queue card above the
composer — the one surface that narrates the wait. Inspect them with
`bb provider-retry status`, cancel one on that card or with
`bb provider-retry cancel <thread-id>` (stopping the thread also cancels it), or run
`bb provider-retry retry <thread-id>` to send it now instead of waiting. Limits
that do not reset on a clock — credit and spend-control exhaustion — schedule
nothing, because waiting does not fix them.

### Workflows plugin

The builtin Workflows plugin is disabled on fresh installations. Enable it
under Settings → Plugins or with `bb plugin enable workflows`. Its six
settings are bounded integers, edited with numeric inputs in the plugin's
details on the Plugins page or with `bb plugin config workflows set <key> <value>`:

| Key                    |    Default |       Allowed range | Behavior                                               |
| ---------------------- | ---------: | ------------------: | ------------------------------------------------------ |
| `maxActiveRuns`        |        `4` |            `1`–`32` | Concurrent runs across the plugin; changes apply live. |
| `maxConcurrentAgents`  |        `8` |            `1`–`64` | Concurrent agent calls within one run.                 |
| `maxAgentCalls`        |      `100` |          `1`–`1000` | Total agent calls within one run.                      |
| `totalRunTimeoutMs`    | `86400000` | `60000`–`604800000` | Maximum total run duration in milliseconds.            |
| `retentionDays`        |        `7` |          `1`–`3650` | Days to retain completed workflow data.                |
| `maxNotificationBytes` |    `16384` |     `1024`–`262144` | Maximum UTF-8 size of a completion notification.       |

The five settings other than `maxActiveRuns` are snapshotted into each new run.
Settings changes do not require a plugin reload.

`bb plugin install npm:<package>[@<version|tag|range>]` uses BB's shipped npm
and its running Node runtime; neither executable needs to be on PATH. Packages
are installed with `--ignore-scripts`. Git plugins also use this npm with
lifecycle scripts disabled and `--omit=dev --omit=optional`. Plugins may keep
normal development dependencies in their manifests; npm resolves these but
does not install them. They may depend on third-party runtime packages; bb
then builds both their server and frontend bundles. `node_modules` is
retained, because a dependency can load data files that bundling cannot
inline. A committed `dist/` is always replaced by the bundles bb builds.
Dependency resolution and bundling run on install and update-apply only —
never on an update check, which reads the manifest and stops. An omitted npm
spec tracks the newest compatible stable release, ranges track within the
range, dist-tags track the tag, and exact versions are pinned. A bare HTTP(S)
Git repository URL or `git:<url>[@<ref|semver-range>]` requires `git`. Git
URLs must not embed a username, password, or token; private repositories sign
in through Git's credential helper. A marketplace listing's Git URL login is
dropped. An
omitted ref tracks the repository's default branch, explicit branches track
their head, and tags and commits are pinned. A semver range
(`git:<url>@^1.2.0`, or `@semver:<range>` to state the intent explicitly)
tracks the repository's `[<tag-prefix>]vX.Y.Z` release tags: bb installs the
highest release the range allows, excludes prereleases unless the range names
one, records the tag and the commit it pointed at, and refuses that tag later
if it moved. `--tag-prefix <prefix>` ranges over one plugin's tags in a
multi-plugin repository. A bare range that is also a literal branch or tag
name fails the install and asks for `@semver:` or `@ref:`. Local
path installs register the directory in place and never delete it. Builtin
plugins use `builtin:<name>` and ship with bb unless removed. Managed
(`git:`/`npm:`) installs
refuse plugins whose optional `engines.bbPluginSdk` range does not match the
running SDK, or whose `dist/*.meta.json` plugin identity
does not match the package manifest; installing a non-builtin source whose
derived id collides with a builtin name (automations, connect,
custom-instructions, inline-vis, secrets, workflows) is also refused.

`engines.bbPluginSdk` is a floor, not a ceiling. bb reads the lowest version
the range allows and runs the plugin on any SDK at or above it within the same
major, so a caret range such as `^0.4.1` keeps working after the SDK moves to
`0.4.3` or a later `0.x`. Only a plugin that asks for a newer SDK than this bb
provides, or one pinned to a different major, is incompatible. Declare the
oldest SDK you need (`>=0.4.3`); a breaking plugin API change bumps the major.

The same tracking intent drives updates: `bb plugin outdated` checks for
compatible candidates (and reports blocked incompatible newer releases);
`bb plugin update <id>` / `bb plugin update --all` applies them. Pinned source
intent is never widened by update; remove and reinstall to choose a different
source intent. Cloudroom ignores `engines.bb` (BB's app version); only
`engines.bbPluginSdk` gates compatibility.
Update confirmation matches install (full-trust code; `--yes` skips; non-TTY
refuses without it). Plugins are full-trust code running inside the bb server
process: they can read all local bb data, including other plugins' secrets.

## Startup Flags

Use launcher flags for per-run startup details:

```bash
npx bb-app --data-dir ~/.bb-test --server-port 48886 --host-daemon-port 48887
```

The server listens on `127.0.0.1` by default. Set
`--server-bind-host 0.0.0.0` (or `BB_SERVER_BIND_HOST=0.0.0.0`) only when a
trusted network boundary must reach the listener directly. The public API is
unauthenticated and permits command execution and file reads, so never expose a
wildcard-bound server to an untrusted network. The only accepted bind hosts are
`127.0.0.1` and `0.0.0.0`; this startup-only setting is not available in
`config.json`.

The startup `Server listening` and `app` lines show the actual listener address.
With wildcard binding they show `http://0.0.0.0:<port>`, while bb's health check
and colocated host daemon continue to connect through `127.0.0.1`. That local
connection does not narrow the listener. `0.0.0.0` exposes IPv4 interfaces only;
bb does not currently offer an IPv6 wildcard bind option.

The data directory is the root directory for all bb-managed state: the SQLite
database, logs, host identity, thread storage, custom themes (`theme/`,
including optional Pierre / VS Code `pierre-dark.json` and `pierre-light.json`),
and
plugins. Cloudroom defaults to `~/.gui-cloudroom/` for the packaged app. The `pnpm dev` source launcher derives an isolated data
directory under `~/.gui-cloudroom-dev/<checkout-instance>/` from the checkout path. The
checkout instance id is the sanitized path to the checkout, relative to your
home directory, plus a short hash suffix. Use `--data-dir` to point packaged-app
instances at different data directories for fully isolated environments.
The development Cloud gateway avoids both BB's packaged ports (38886/38887)
and Cloudroom's (39886/39887), so the two apps can coexist.

If the default ports are already in use, set explicit ports before starting:

```bash
npx bb-app --server-port 48886 --host-daemon-port 48887
```

The Settings → Machines installer assigns every enrolled standalone host daemon
a stable local API port so it can coexist with the desktop app and with daemons
enrolled to other servers. The selected port is persisted in the machine data
directory and reused by subsequent runs. Its generated command accepts
`--host-daemon-port <port>` when an explicit port is required.

## Source Development

For source development only, `pnpm dev`, `pnpm start:worktree`,
`pnpm start:worktree-remote`, `pnpm start:worktree --dryrun`,
and `pnpm start` load the repo-root dotenv
cascade. Add a repo-root `.env` only when you need to override the defaults
described above.

The standard [dotenv-cli](https://github.com/entropitor/dotenv-cli) cascade
applies to source development. `pnpm dev` loads `.env`, `.env.local`,
`.env.development`, and `.env.development.local`, then overrides the instance
selectors (`BB_DATA_DIR`, server URL/port, host-daemon local API port, and Vite
port) with deterministic values derived from the checkout path. The SQLite
database path is always derived from `BB_DATA_DIR`. Both the main server and
Vite app bind to loopback by default; an explicit `BB_DEV_APP_HOST` still
overrides the Vite listener. Remote HTTP dev via `BB_DEV_APP_HOST` also requires
`BB_SERVER_BIND_HOST=0.0.0.0` for realtime updates; the Tailscale Serve HTTPS
path avoids this because WebSocket traffic goes through the Vite proxy.
`pnpm start:worktree` loads the same development dotenv cascade and uses the
same checkout-specific data directory, server port, and host-daemon port. It
builds production artifacts and serves the frontend bundle from the main
server, so there is no separate Vite listener or hot reload. Telemetry remains
disabled for this source-development command. Its worktree data directory,
ports, inherited skills, listener host, absent Vite port, and telemetry policy
take precedence over conflicting values saved in that instance's `config.json`
or `env.json`.
Add `--dryrun` to `pnpm start` or `pnpm start:worktree` to prepare through Turbo,
print the same resolved ports and paths that normal startup uses, and exit.
This writes build outputs and may repair native modules, but does not start
services, migrate instance data or require ports to be free. Normal startup
also runs Turbo preparation and preserves the command's runtime policy. See
[Prepared Worktree Restarts](debugging-and-qa.md#prepared-worktree-restarts).
`pnpm start:worktree-remote` applies the same policy while binding the main
server to `0.0.0.0` for direct access on a trusted network. The API is
unauthenticated and permits command execution and file reads, so protect the
port with a trusted network boundary such as Tailscale and a host firewall.
`pnpm start` loads `.env`, `.env.local`, `.env.production`, and
`.env.production.local`.

Production startup from source uses the same launcher policy as the packaged
app while reading build outputs directly from `apps/app`, `apps/server`, and
`apps/host-daemon`. `pnpm start:host-daemon` continues to run the packaged
`packages/bb-app/dist/bb-app.js host-daemon` entrypoint. Source-only scripts do
not own production ports or data-dir defaults.

Source checkout commands such as `pnpm bb`, `pnpm bb:dev`, and `pnpm reset`
are thin wrappers around `@cloudroom/scripts`. Those wrappers force `NODE_ENV` to the
intended mode so ambient shell state does not silently retarget bb.

Use `pnpm reset` or `pnpm reset:dev` to clear a data directory. These only
remove bb-managed state, not provider credentials.

`BB_PROVIDER_BRIDGE_RECORD_DIR=<dir>` in the host daemon's environment turns
on bridge record mode: every provider bridge writes the lines that cross its
runtime and provider wires as NDJSON under `<dir>/<providerId>/<threadId>/`.
It is a development and diagnostics knob, off by default, and never reaches a
provider child. See [provider-bridge-protocol.md](provider-bridge-protocol.md),
"Record mode", and [debugging-and-qa.md](debugging-and-qa.md). Raw recordings
can contain secrets; redact them with `scripts/provider-recordings/redact.mjs`
before you share them.

## Browser Automation runtime

Agents use `bb browser-automation` through its bundled skill. Screenshot results
contain temporary JPEG paths and the browser host ID; remote captures can be
fetched with `bb file read <path> --host <host-id> --json`. Read or copy images
before closing the session, which deletes its temporary files.

The Browser Automation plugin supports desktop attachment and headless Chrome on enrolled hosts. Cloud browsers are deferred. The plugin pins one exact `dev-browser` npm release (currently 1.0.0-rc.3) with per-platform binary digests in `plugins/browser-automation/runtime-pin.ts`; the pin, the verification steps, and the bump procedure are documented in `plugins/browser-automation/README.md`.

On each selected browser host, the plugin's host worker installs that release automatically on first use under `<plugin host dataDir>/runtime/npm/`, using the host's `npm` with scripts disabled, verifying the registry signature and SLSA provenance, downloading the matching GitHub release binary, and checking its digest before launch. Later sessions reuse the verified install without network access. Headless mode discovers installed Chrome/Chromium or uses `<plugin host dataDir>/runtime/chrome`. These files belong to the plugin host storage directory; they are not paths on the server or invoking agent host, and the user's global npm installation is never modified. No runtime sandbox-disabling setting is provided.

For isolated development smoke tests only, `DEV_BROWSER_SMOKE_BINARY` selects the absolute binary path for the runtime smoke, `DEV_BROWSER_SMOKE_CHROME` selects the absolute Chrome path, and `DEV_BROWSER_SMOKE_NO_SANDBOX=1` enables the fixture's no-sandbox wrapper where the test host requires it. The `smoke:install` task performs a real install of the pinned release into a disposable directory. These variables do not change normal plugin runtime behavior.

## Agent guidance plugin settings

Cloudroom guide (`cloudroom-guide`) is installed and enabled by default. In
Settings → Prompts → Cloudroom guide, `skills` controls all three bundled
skills, and `roomCli`, `pluginAuthoring`, and `skillCreator` control individual
skills. All default to true. Disabling Cloudroom guide removes its skills; other
plugins and independently installed skill copies retain their own configuration.

Connect's `sendRemoteInstructions` setting ("Tell agents about remote access")
defaults to true. When false it suppresses Connect's active/recent remote-use
message without disabling sharing.

Use `bb plugin config <id> set <key> true|false` or the SDK's
`plugins.updateSettings({ pluginId, values })`. These settings apply when
agent configuration is next assembled, not retroactively to existing text.

### Machine server access

Machines settings expose **Server URL reachable by machines** (`machineServerUrl`)
and **Default machine access** (`defaultMachineAccess`). The URL must be HTTP
or HTTPS without embedded credentials. A non-loopback `http://` URL would send
machine keys unencrypted, so adding a machine fails unless the server's
`env.json` sets `BB_ALLOW_INSECURE_SERVER_URL=1` (trusted networks only). Its
install commands then pass the opt-in on, and the machine saves it in its own
`env.json`. An unset URL falls back to
`BB_EXTERNAL_URL`. The URL input appears when Manual is selected. An unset access provider selects
bb connect, even when unpaired; Machines settings links to its setup. Choose
Manual (`direct`) explicitly to use your own URL. An explicit provider must
be installed and available. Configure these with `bb settings general
machineServerUrl <url-or-null>` and `bb settings general defaultMachineAccess
<provider-id-or-null>`. `bb settings show --json` reports the effective access
selection. Access grants serve ongoing runtime requests as well as enrolment.

Bootstrap v2 carries optional provider headers. The machine persists them as
`serverHeaders` in its private `config.json`; the daemon reads them from that
file. They never pass through a process environment, which other programs of the
same user can read on macOS. These headers are private
credentials and cover enrollment, HTTP, WebSocket, and runtime proxy requests.
Direct grants omit headers. Legacy `machineCredential` configuration is translated
into the corresponding request header when loading an existing machine.

For machine enrollment, `BB_DATA_DIR` selects isolated machine state instead of
`~/.bb-machines/<server-host>`. `bb machine enroll` refuses the default `~/.bb`
directory and a conflicting host or server identity. Local `bb machine
start|stop|uninstall --host-id <id>` treats `BB_DATA_DIR` (or `--data-dir`) as an
ownership assertion, not permission to act on arbitrary files: lifecycle commands
require a canonical installer-owned directory under `~/.bb-machines` and verify
identity and service/process ownership. Optional `--server-url` asserts the server.
Without an explicit directory, lifecycle commands locate the unique matching host.

### Machine environment

Core resolves machine contributions through
`apps/server/src/services/hosts/host-environment.ts` before dispatching setup and
teardown hooks. Ordinary setup uses `environment.attach`; explicit hooks use
`environment.hook.run`. Both carry transient `contributedEnv` values;
the daemon applies them to the hook child process. Hook progress and errors are
forwarded as-is, so contributed values printed by the child remain visible.
Machine selection and precedence stay in the server
resolver, which returns no contributions for the local host.

Settings → Machines → Machine environment defines variables for all enrolled
machine hosts. Local hosts do not receive them. All values are encrypted in the
database using AES-256-GCM and are never returned by settings reads. The server
keeps the encryption key in its data directory's `machine-environment-key` file
(mode 0600); include this file with database backups. Names and notes are public
metadata. Existing plaintext settings and private secret files migrate on first
access; each old secret file is removed only after its encrypted record is saved.
Historical backups may still contain values stored before migration.

The server synchronizes the machine environment into enrolled daemons before
they accept work, on reconnect, and when settings change. The daemon and its
new child processes inherit these values, including background git and gh
commands. Replacement snapshots remove stale overrides and restore the original
daemon values. This does not alter unrelated OS processes or already-running
children, and does not restart cached provider runtimes. Those runtimes retain
their launch environment until recreated. Core also resolves the environment for each agent turn, project-source
clone, host setup call, and new BB terminal. User variables override built-ins; agent-provider
contributions override host variables for agent turns. Existing terminals keep
the environment they started with: open a new terminal after a change. Agent
turns receive refreshed values on their next turn and after resume. Codex rebuilds
its loaded session from the existing conversation when the environment changes.

Plugin host calls start immediately using the current environment while any calls
are active in that plugin worker. Changed or removed machine variables take
effect on the next call after all active calls finish. Continuous overlapping
calls can keep the previous values until the worker becomes idle.

Ordinary setup variable delivery requires host-daemon protocol 205; immediate
plugin-call reuse across environment changes requires protocol 206. Daemon-wide
machine environment synchronization requires protocol 207. Older daemons must
update before the server accepts their session.

The built-in GitHub row uses `gh auth token --hostname github.com` and `gh api
--hostname github.com user` on the server host. It supplies `GH_TOKEN`, Git's
`GIT_CONFIG_*` environment entries for an HTTPS credential helper and SSH URL
rewrites for github.com, and author/committer identity. The helper expands
`GH_TOKEN` when Git calls it; no helper file, global Git config, or credential
store is installed. Private email uses `<id>+<login>@users.noreply.github.com`.
A user `GH_TOKEN` overrides the built-in token, and the row shows overridden.
Tokens obtained from gh are never persisted by the server. Image construction
does not receive these contributions.

Use `bb machine env list --json`, `bb machine env set NAME [--note
text] --json`, and `bb machine env unset NAME --json`. Set reads its value from
stdin, removes one trailing newline, and never accepts a value in argv. For
example, `printf '%s' staging | bb machine env set DEPLOY_REGION`. Pipe secrets
from a secure source instead of putting them in shell history.

SDK parity: `sdk.system.machineEnvironment()` and
`sdk.system.replaceMachineEnvironment({ variables })`. Replacement is atomic;
pass every row to retain, using `value: null` for an unchanged saved secret. All
list rows have `value: null` and `secret: true`.
`bb machine env list` reports the built-in readiness as `builtInGit`.

Automatic machine GitHub credentials are enabled by default. Use
`bb settings general machineGitCredentialsEnabled false` to stop forwarding the
server gh credentials to machines; `true` enables them again. In Machines →
Advanced settings, the automatic GH_TOKEN switch controls the same setting.
This does not log the server out or suppress an explicit custom GH_TOKEN.
Changes apply to new turns, setup commands and terminals.

## Repository build caches

App production builds persist validated React Compiler transform results at
`<git-common-dir>/bb-cache/react-compiler`, shared safely across this
repository's worktrees. Non-Git checkouts use Vite's cache directory. Missing,
invalid, or corrupt entries are rebuilt; development and compiler diagnostic
modes bypass the cache. The cache has no user configuration and can be removed
while no builds are running. See [build performance](build-performance.md) for
its identity, portability, and verification contract.

Usage telemetry can be disabled in Settings → General → Privacy & diagnostics → Share usage data and setup errors,
or with `bapx-cli settings general telemetryEnabled false`. The saved server-wide preference
takes effect immediately and persists across restarts. SDK callers can use
`system.updateGeneralSettings` with `telemetryEnabled`. `CLOUDROOM_TELEMETRY=false`,
`BB_TELEMETRY=false`, or `DO_NOT_TRACK=1` always disables telemetry, even when the saved
preference is enabled. Details: https://cloudroom.dev/privacy.
