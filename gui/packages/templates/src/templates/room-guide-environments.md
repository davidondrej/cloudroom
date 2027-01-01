---
kind: instruction
title: Cloudroom Guide — Environments
summary: Command reference for environment setup, inspection, commits, and merges.
intent: Provide complete environment command documentation for agents.
editingNotes: Keep flags accurate against the CLI implementation.
---
Environment commands

Environments determine where threads run. Multiple threads can share an environment
(e.g., a coding thread and a review thread in the same worktree).
The first-party choices are Project checkout (the project's existing directory),
Worktree (a fresh Git worktree), and Personal workspace (a projectless workspace).

Making your repo work with bb:

  If the default environment plugin is disabled or missing, creation fails
  before inserting a thread. Enable the plugin or explicitly choose another
  environment; Cloudroom does not silently replace an isolated worktree with a checkout.
  Host-dependent preflight checks require the selected machine to be connected.
  Directory switching creates a core-owned attachment with no provider identity.

  Commit a .bb-env-setup.sh script at the repo root when new cloudroom worktrees need
  repo-specific setup. Hooks run outside every sandbox, so cloudroom never runs the
  copy in the workspace folder, which a sandboxed agent can change. At the
  environment's first setup, before any agent runs there, it reads
  .bb-env-setup.sh and .bb-env-teardown.sh from Git, as committed where the
  environment branched off its base branch (for a fork or a move: the source's
  base branch), and saves them in its data folder. Only those copies run. If the
  base commit has no script, provisioning continues with no error.

  So the script must be committed on the base branch. An untracked or edited
  copy, a copy committed only on a thread's own branch, a carried file, a
  .worktreeinclude copy, or a fork's uncommitted files never run. A hook edited
  after an environment was set up applies to new environments, not that one.

  Cloudroom runs the saved hook like `bash ./.bb-env-setup.sh` from the root of
  the new workspace: $0 and BASH_SOURCE are ./.bb-env-setup.sh, so dirname gives
  that root until the script changes directory; save $PWD at the top to keep
  it. A hook that runs other files from the folder (a script, `source`,
  package scripts) runs whatever is there, so keep teardown self-contained.

  On Windows cloudroom runs the script with the bash that Git for Windows
  installs, so the same script works there; without Git for Windows the hook
  fails with a message naming it. The hook
  inherits the host daemon's sanitized environment: NODE_ENV and every BB_*
  variable are removed, and cloudroom does not inject ROOM_PROJECT_ID, ROOM_ENVIRONMENT_ID,
  or ROOM_SOURCE_PATH.

  Core admits and claims the path before hooks, and runs hooks only
  after create confirms ownsPath: true. Attached project
  checkouts and personal workspaces never run hooks. Hook IDs derive from the launch attempt. A server restart can join the same
  operation while the daemon remains alive. Hook state is held only in daemon
  memory; a daemon restart leaves an interrupted hook outcome unknown.

  A non-zero exit, timeout, signal, or cancellation fails provisioning and Cloudroom
  removes the new worktree after confirming the script has stopped. An unknown
  hook outcome blocks automatic cleanup and requires inspection before recovery.
  Keep optional setup steps non-fatal inside the
  script if the environment should still open. Provisioning progress reports
  "Running .bb-env-setup.sh" and then ".bb-env-setup.sh finished",
  ".bb-env-setup.sh failed", or ".bb-env-setup.sh cancelled".

  Commit a .bb-env-teardown.sh script at the repo root when setup creates
  resources outside the managed worktree. Cloudroom runs the copy it saved at
  setup, from the worktree root, before it removes the worktree. An environment
  set up before cloudroom saved hooks skips teardown with a logged note. The
  hook receives the same sanitized environment as the setup hook, and stdin is
  closed.

  Teardown has a separate 15-minute timeout. A non-zero exit, timeout, or
  signal reports failure in the destroy transcript, but cloudroom removes the
  worktree after script termination. If transport fails, cloudroom cancels the hook
  and confirms its process group has stopped before releasing the workspace.
  An unreachable daemon leaves cleanup pending for retry. If the daemon no
  longer knows the hook, cleanup remains blocked with an explicit unknown-outcome
  error. There is no cross-restart script recovery or persisted process tracking.
  Teardown only runs for paths whose ownership was confirmed by create.

  New worktrees do not contain untracked files such as .env.local. To copy
  them from the source checkout, commit a .worktreeinclude file at the repo
  root. It uses gitignore syntax: one pattern per line, # for comments, ! to
  negate an earlier pattern. cloudroom copies each untracked file in the source
  checkout that matches a pattern:

    .env
    .env.*
    !.env.example
    certs/

  cloudroom copies files only. It follows no symlinks, and it replaces nothing that
  the worktree already has. The copy runs after `git worktree add` and before
  .bb-env-setup.sh, so the setup script can read the copied files. A pattern
  that matches nothing, or a file cloudroom cannot read, is reported in the
  provisioning transcript and does not fail provisioning.

  Large directories such as node_modules are copied file by file. Install
  dependencies in .bb-env-setup.sh instead of listing them here.

  For files that customize agent instructions and skills (AGENTS.md,
  .bb/AGENTS.md, .bb/skills/), run `room-cli guide agent-configuration`.

  room-cli environment providers                List registered environment providers in picker order:
                                          Project checkout, Worktree, then other installed providers
                                          by display name; includes id, name, the `requires` facts (host,
                                          projectCheckout, gitCheckout, gitRemote, projectless), and whether
                                          it takes --environment-inputs (--json prints the JSON Schema)
    --project <id>                        Filter by structural eligibility for this project
    --machine <id-or-name>               Scope structural eligibility to this machine
    --host <id-or-name>                  Alias for --machine
  room-cli environment list                     List environments that are not destroyed
    --project <id>                        Only environments in this project
    --provider <id>                       Only environments this environment provider produced
    --host <id-or-name>                   Only environments on this machine
    --instance-key <key>                  Only the environment its provider named with
                                          this instance key (with --provider, the one
                                          row that provider's launch produced)
    --status <status>                     Only environments in this status: provisioning,
                                          ready, error, destroyed (the only way to see
                                          destroyed rows)
    --limit <n> / --offset <n>            Page through the rows, oldest first
  room-cli environment delete <id>              Request provider cleanup; refused while threads are
                                          live or stopping. The command returns with cleanup
                                          requested; lifecycle becomes destroyed only after
                                          provider removal completes
  room-cli environment show <id>                Show environment details (path, branch, status, lifecycle, retirement deadline and teardown attempts)

  room-cli environment status <id>              Show workspace status
    --merge-base-branch <branch>          Include merge-base status

  room-cli environment branches <id>            List local and remote branches
    --query <query>                       Filter branch names
    --limit <count>                       Limit local and remote results

  room-cli environment paths <id>               Search workspace paths
    --query <query>                       Fuzzy path query
    --limit <count>                       Maximum results
    --files                               Include only files unless combined with --directories
    --directories                         Include only directories unless combined with --files

  room-cli environment diff <id>                Show file summary and full git diff
  room-cli environment diff-files <id>          List changed-file metadata
    --target <target>                     uncommitted, branch_committed, all, or commit (required)
    --merge-base-branch <branch>          Required for branch_committed and all
    --sha <sha>                           Required for commit

  room-cli environment diff-file <id>           Read one side of a changed file
    --target <target>                     Diff target (required)
    --path <path>                         Repository-relative path (required)
    --side <old|new>                      File side (required)
    --merge-base-ref <sha>                Required for branch_committed and all
    --sha <sha>                           Required for commit

  room-cli environment diff-patch <id>          Fetch selected file patches
    --target <target>                     Diff target (required)
    --path <path>                         Changed path; repeat for multiple files (required)
    --merge-base-branch <branch>          Required for branch_committed and all
    --sha <sha>                           Required for commit

  room-cli environment update <id>              Update environment metadata
    --merge-base-branch <branch>          Set merge-base branch override
    --clear-merge-base-branch             Clear merge-base override
    --name <name>                         Set display name
    --clear-name                          Clear display name

  room-cli environment commit <id>              Create a commit in the environment

  room-cli environment archive-threads <id>     Archive all threads in an environment

  When the last thread of a worktree environment is archived, the worktree
  plugin waits five minutes and then tears it down: it runs
  .bb-env-teardown.sh, stops every process whose working directory is inside
  the worktree (the agent process, background jobs it left behind, and also
  shells, editors, or servers you started there yourself; SIGTERM, then
  SIGKILL after a short grace period), removes the worktree, and records the
  environment as destroyed. The branch is kept. Deleting the last thread starts
  teardown without the retirement grace; cleanup still completes asynchronously. Unarchiving a thread inside the grace window cancels the
  teardown. Move your own shells out of the worktree first if you want to
  keep them.

  room-cli environment pull-request show <id>   Inspect a pull request
  room-cli environment pull-request ready <id>  Mark a pull request ready
  room-cli environment pull-request draft <id>  Convert a pull request to draft
  room-cli environment pull-request merge <id>  Merge a pull request
    --method <method>                     merge, squash, or rebase

Every inspection command accepts an arbitrary environment ID and supports
`--json`. Non-git status/diff responses are reported explicitly. `diff-file`
prints UTF-8 content directly and labels base64 binary content; diff and patch
truncation markers are preserved.

Remote access (cloudroom connect):

  Cloudroom Connect opens this computer's Cloudroom from a phone or another computer at
  https://<id>.cloudroom.run. It sets itself up once you are signed in to Cloudroom:
  the server registers with the relay, holds the tunnel itself, and reconnects on
  restart. A phone opens cloudroom.dev/m and signs in with the Cloudroom account.

  room-cli connect status                       Show remote-access status
  room-cli connect phone                        Show how to set up Cloudroom on your phone
  room-cli connect sign-out-phones              Sign out every phone and browser
  room-cli connect expose <port> [--host <name-or-id>]    Share a host's HTTP port
      [--name <words-with-dashes>]                        Pick the link's name yourself
  room-cli connect unexpose <port> [--host <name-or-id>]  Stop sharing on that host
  room-cli connect shares [--host <name-or-id>]           List that host's shares

  Port sharing works from threads on any enrolled host. In a thread,
  `room-cli connect expose <port>` resolves the thread environment's host; outside a
  thread it defaults to the server host. `--host <name-or-id>` overrides that
  choice for expose, unexpose, and shares. Start the server first: the link gets a
  readable name from the page's title and folder, like
  `https://todo-list-app.cloudroom.run`, and the app keeps it. The port's own address,
  `https://<id>--<port>.cloudroom.run`, works too (`<machine-id>` for a remote host,
  proxied directly through that machine's daemon). Only phones and browsers signed in to this computer can open them;
  they are not public internet links. Agents should run expose from the thread that
  started the server, share the returned URL, and unexpose from the same thread when
  it stops. `room-cli connect status` shows all shares with host + URL. `shares --json`
  returns the resolved `host` and rows with `hostId`, `hostName`, `port`, and `url`.

  Remote hosts added in Settings → Machines reach this computer through the same relay
  with their own credential. Removing the machine revokes it.

  Remote access is owned by the builtin "connect" plugin. Disabling the plugin
  (`room-cli plugin disable connect`) cuts off all remote access; re-enable with
  `room-cli plugin enable connect`.

Core owns environment retirement and teardown. After the last live thread is archived or deleted, the provider policy sets the retirement deadline. `room-cli environment show <id>` reports lifecycle phase and teardown status, attempt and failure message. Failed teardown retries automatically; checkout environments do not retire. A worktree whose folder was removed to save disk reports `parked`, and `restoring` while unarchive or a message rebuilds it: use its folder only once it reports `active`. `room-cli environment status <id>` waits for the rebuild (up to a minute). A failed rebuild stays `parked` with a restore error; the thread's next message retries it. A worktree whose work can't be saved automatically (such as over 200 MB of its own ignored files) stays `retiring`, shows `Kept:` with the reason, and is checked again every hour.

Explicit environment or project deletion bypasses the retirement grace, including the never-retire policy. Provider cleanup retains the host, path and resource until removal completes; inspect progress with `room-cli environment show <id>`.

`room-cli environment providers --json` includes each choice’s `description` and `icon`, as well as its label, inputs, and availability.

`room-cli environment providers --project <id>` omits providers whose declared requirements are unmet on every persistent machine, and reports each provider's `machineAvailability` per machine in `--json`. Add `--machine <id>` to scope structural eligibility to that machine and print its availability: `available`, `setup-required`, `unavailable` with the plugin's reason, or `unknown` while the background probe has not answered. Listing never waits on a machine; probes run in the background, are cached for ten minutes per project and machine, and are checked afresh for the selected provider and machine during thread creation.

Cloudroom source checkout startup

  In the Cloudroom repository, `pnpm start:worktree` prepares and serves production
  artifacts using stable checkout-specific dev data and ports (no Vite).
  Add `--dryrun` to `pnpm start` or `pnpm start:worktree` to prepare through
  Turbo, print resolved paths/ports, and exit. It does not launch services,
  migrate instance data or require ports to be free. It still writes artifacts
  and may repair native modules. Install dependencies beforehand when needed.
  Both normal and dry-run startup preserve their runtime policy and use the same
  dotenv settings. Preparation writes the
  checkout's build files; warm a separate staging checkout's cache if the live
  instance still serves those paths. Keep the serving checkout path stable to
  preserve its data and ports. See `docs/debugging-and-qa.md` for the restart
  sequence and source programmatic helpers. These are repository maintenance
  commands, not environment lifecycle hooks or installed `room-cli` commands.
