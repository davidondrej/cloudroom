# Worktrees, setup scripts, and teardown scripts

When you start a thread in bb, you can run it in your project's existing
checkout or in a fresh **managed worktree** — a separate working copy on disk
with its own branch. Worktrees let bb work on multiple things in parallel
without touching your main checkout, and they make it easy to throw away
whatever the agent does without affecting the rest of your work.

You can pair a worktree with a **`.worktreeinclude` file** that lists the local
files each new worktree needs, and with a **setup script** that bb runs the
first time the worktree is created — useful for installing dependencies,
generating secrets, or anything else you need before the agent starts.
You can also add a **teardown script** that releases resources outside the
worktree before bb removes it.

## What is a managed worktree?

A managed worktree is a `git worktree` of your project's repo, on a fresh
branch. Under the hood it's `git worktree add` plus some bookkeeping:

- It shares the repo's `.git` state with your main checkout — cheap to
  create, no full clone.
- It gets its own branch so multiple threads can run in parallel.
- It lives at
  `<ROOM_DATA_DIR>/plugins/environment-git-worktree/host-data/worktrees/<thread-id>/<repo-name>`
  — for example, `~/.gui-cloudroom/plugins/environment-git-worktree/host-data/worktrees/thr_abc.../myrepo`.
  That path sits under a hidden (dot) folder. Tools that skip any path with a
  dot folder in it can pass while checking nothing: `svelte-check` before
  4.7.0 skips every `.svelte` file there without a `tsconfig.json` or
  `jsconfig.json`, or with `--no-tsconfig`, `--incremental`, or `--tsgo`.
  Upgrade to `svelte-check` 4.7.0 or later
  ([upstream fix](https://github.com/sveltejs/language-tools/issues/3034)).
- Once every thread using it is archived, or nobody has used it for a while,
  Cloudroom saves its work to its branch and removes the folder. Unarchiving
  a thread or sending it a message brings the folder back at the same path.
  See Cleanup.

Worktrees are created by bb's built-in **Worktree** plugin, which is enabled by
default. Disabling it in Settings → Plugins leaves existing worktrees alone
but stops bb from making new ones: a thread that asks for one waits until the
plugin is running again.

## Start a thread in a worktree

In the app, pick **Worktree** in the environment picker when starting
a thread.

From the CLI:

```bash
pnpm bb thread spawn \
  --project <project-id> \
  --new-environment worktree \
  --prompt "..."
```

Omit `--base-branch` for bb's smart default. Explicit values are exact:
`main` is local and `origin/main` is remote.

## Move a running thread into a worktree

`room-cli thread worktree` moves a Local thread out of the project checkout
into a new managed worktree, starting from its current commit. It keeps its ID
and chat; the move happens when its current turn ends, and messages wait until
it finishes. When a running agent moves itself, Cloudroom resumes it in the new
worktree automatically once the move completes (unless you stopped the thread or
queued a message). Uncommitted files stay behind unless the agent names them with
`--carry`, since other agents may share the checkout. Carried files land before
`.bb-env-setup.sh` runs, so it can read them. A carried symlink stays a
symlink. A carried file with more than one name (a hard link), or one reached
through a symlinked folder, fails the move with a message, and the thread stays
where it was. The hooks themselves come from
where the thread branched off its base branch, not from its commits or carried
files (see below). It works for every agent. Claude Code and Codex keep their
native session. Any other agent starts a fresh session in the worktree and gets
the chat as hidden context, without tool output; a provider opts out of that
with `resumesInNewFolder`. To fork into a new thread instead, use
`room-cli thread fork --new-environment worktree`.

## Copy local files with `.worktreeinclude`

A new worktree checks out tracked files only. Your `.env`, your local
certificates, and anything else git ignores stay behind in your main checkout.

Commit a `.worktreeinclude` file at the root of your repo to list what a
worktree needs. It uses gitignore syntax — one pattern per line, `#` for
comments, `!` to negate an earlier pattern:

```gitignore
# Local credentials the agent needs
.env
.env.*
!.env.example
certs/
```

bb copies every untracked file in the source checkout that matches a pattern,
after it creates the worktree and before it runs `.bb-env-setup.sh`. Your
setup script can therefore read the copied files.

For speed, give every pattern a path, like `/.env` or `web/.env.local`. bb then
looks only there. A pattern that can match at any depth, like `.env` or
`certs/`, makes bb scan every untracked file, including `node_modules`.

Contract:

- bb copies files. It does not create symlinks, and each worktree gets its own
  copy — an edit inside the worktree does not change your main checkout.
- bb never replaces anything the worktree already has. If the branch tracks a
  file at that path, the tracked file wins and bb reports the skip.
- bb skips symlinks in the source checkout rather than copying their targets,
  including files under a symlinked folder, and it never writes through a
  symlink in the worktree. It also skips a file with more than one name (a
  hard link) and anything that isn't a regular file, like a FIFO. An agent can
  write the checkout, so a link could otherwise copy a file its sandbox hides.
- A pattern that matches nothing, an unreadable file, or a failed copy is
  reported in the provisioning transcript. Provisioning continues.
- Large directories such as `node_modules` are copied file by file, which is
  slow. Install dependencies in `.bb-env-setup.sh` instead.

## Run setup with `.bb-env-setup.sh`

Commit a file named `.bb-env-setup.sh` at the root of your project. After an
environment provider creates a path it owns (`ownsPath: true`), bb runs it there
before handing the thread to the agent. Core owns this policy for every
provider. Attaching a project checkout (`ownsPath: false`) or a personal
workspace does not run either hook. Provider-specific preparation, including
`.worktreeinclude` copying, finishes before setup starts.

Hooks run outside every sandbox, and a sandboxed agent can change any file in
its folder. So bb never runs the copy in the folder:

- At the environment's first setup, before any agent runs there, bb reads
  `.bb-env-setup.sh` and `.bb-env-teardown.sh` from Git, as committed where the
  environment branched off its base branch, and saves both in its data folder.
  Only these copies ever run.
- For a new worktree that is its start commit. For a fork or a move it is where
  the source branched off its base branch, so the source's uncommitted files,
  its agent's commits, carried files and `.worktreeinclude` copies never count.
  A base that names no branch here falls back to the default branch.
- So a hook added or edited only in a thread's worktree, or committed only on
  its branch, does not run. Commit it to the base branch. An edit made after an
  environment was set up applies to new environments, not that one; the
  provisioning transcript says when the folder's copy differs.
- This protects which script runs. A hook that runs other files from the folder
  (`./scripts/setup.sh`, `source`, `pnpm install` reading `package.json`
  scripts) runs whatever is there, so keep teardown self-contained.

Use it for anything the agent will need in a fresh checkout — install
dependencies, sync local state, generate tokens, etc. To bring local files in
from your main checkout, prefer `.worktreeinclude` above.

```bash
#!/usr/bin/env bash
set -euo pipefail

pnpm install
```

Contract:

- The script runs like `bash ./.bb-env-setup.sh` from the root of the new
  worktree: the working directory is that root, and `$0` and `BASH_SOURCE` are
  `./.bb-env-setup.sh`, so `dirname "$0"` gives the root until the script
  changes directory. Save `$PWD` at the top if you need the root later.
- stdin is closed. stdout and stderr stream into the thread's provisioning
  transcript in the app.
- A non-zero exit, a signal, or a timeout (15 minutes) fails provisioning and
  the thread doesn't start.
- A bash script on every platform. On native Windows Cloudroom runs it with the bash
  that Git for Windows installs and fails with a message naming Git for Windows
  when there is none.

## Cleanup

You don't need to clean up worktrees by hand. The Worktree plugin watches every
worktree it made and removes the ones nothing is using:

- On this computer, archiving the last thread on a worktree removes its
  folder right away. First, uncommitted changes are committed to its branch
  (a new `cloudroom/saved-*` branch if HEAD is detached), and the ignored
  `private/` folder is set aside. If that save fails, the folder stays and is
  checked again every hour. So does a worktree with more than 200 MB of its
  own ignored files (below), rather than lose them. `room-cli environment
  show` and the thread's Environment row say why it was kept. Deleting the
  thread then removes it. A submodule's own uncommitted changes can't be
  saved to the worktree's branch, so they keep the folder too. Before you
  archive, copy any submodule work you need to a folder outside the
  worktree. In a folder already kept for this, copy it out before you commit
  in the submodule. The worktree's branch records only the submodule's
  commit hash, so a submodule commit that exists only in this worktree can
  disappear when the folder is cleaned up.
- Unarchiving the thread or sending it a message rebuilds the worktree at the
  same path from that branch. Saved changes come back uncommitted, `private/`
  comes back, and `.worktreeinclude` files are copied again. Other ignored
  files of the worktree's own, like a `.env` you made there, come back too, up
  to 200 MB. Dependencies and build output are not kept (`node_modules`,
  `.venv`, `.next`, `.turbo`, Elixir's `_build` and `deps` beside a
  `mix.exs`, and folders a tool tagged as a cache, like Rust's `target`), so
  reinstall them. The setup script does not run again; the agent
  is told its folder was rebuilt.
  Unarchiving while the folder is still being removed waits for that
  (up to 20 s), then rebuilds it. If the removal failed, unarchive waits
  for its retry a minute later, unless only the empty folder is left
  (Windows can hold one open): then the thread comes back at once and the
  rebuild checks out into that folder.
  Unarchive returns before the rebuild ends. The environment's lifecycle
  reads `restoring` until the folder is back and `active` once it is usable.
  A failed rebuild stays `parked` with its `restoreError`; the next message
  retries it.
- A worktree nobody uses is parked the same way while its threads stay open
  ([ADR](../../docs/adr/20261121-215228-park-unused-worktrees-under-open-threads.md)).
  Below 30 GB free, that is one unused for a day, longest unused first, until
  50 GB is free. Unused means no thread in it ran or was changed, nothing
  sent it a message, opened a terminal in it, forked it or Teleported it, no
  terminal is open in it, and no process runs in it. Only looking at a thread
  doesn't count. A pinned thread keeps its worktree, and so does a worktree
  with a teardown script or with more than 200 MB of its own ignored files.
  Not on Windows, which can't see what runs in a folder. The thread shows
  "Parked"; its next message, a terminal, a fork or a Teleport brings the
  folder back. A park that failed partway is retried, but never while a turn
  runs in the folder (#3623).
- Deleting the last thread removes the worktree for good. The branch stays.
- Worktrees on other machines ("Run threads here") are removed 3 days after
  their last thread is archived, without saving first.
- Settings shows how much disk worktrees use. Below 10 GB free, the app warns.
  Below 30 GB free, no spare worktrees are prebuilt.
- Teleporting the last thread to Cloud removes the local worktree after 2 days.

Removal runs `.bb-env-teardown.sh` inside the worktree first, then stops
every process whose working directory is inside the worktree — the agent's
provider process, its background jobs (dev servers, MCP servers, `nohup`
jobs), and any process you started there yourself, such as a shell you `cd`'d
into the worktree or an editor terminal. Each process gets `SIGTERM`, then
`SIGKILL` after a short grace period. Then `git worktree remove --force` runs
and the directory is deleted. The branch is left behind, so work you committed
to it survives the worktree. If you want to keep uncommitted work, commit and
push (or open a PR) from inside the worktree before letting the thread go, and
move your own shells out of the worktree first if you want to keep them.

## Run teardown with `.bb-env-teardown.sh`

Commit a file named `.bb-env-teardown.sh` at the project root when setup
creates resources outside the worktree. For example, the script can remove a
database, a proxy registration, a container, or a port reservation. bb runs the
copy it saved at the environment's first setup (see above), never the one in
the worktree.

```bash
#!/usr/bin/env bash
set -euo pipefail

docker rm -f "my-project-${USER}"
```

Contract:

- bb runs the script before calling a provider to remove a path it owns,
  including cleanup after failed setup. Attached paths do not run it.
- bb runs the saved script like `bash ./.bb-env-teardown.sh` from the
  worktree root before it removes the worktree, so the script can read tracked
  and generated files.
- An environment set up before bb saved hooks from Git has no saved copy: its
  teardown is skipped, and the server log says so.
- stdin is closed. bb records stdout and stderr in the server lifecycle logs.
- The script gets a separate 15-minute timeout.
- A non-zero exit, a signal, or a timeout reports a failure. It never stops bb
  from removing the worktree.
- The script receives the same sanitized environment as the setup script.
- A bash script on every platform. On native Windows Cloudroom runs it with the bash
  that Git for Windows installs and fails with a message naming Git for Windows
  when there is none.

Hook operation IDs and their started/finished state are saved per launch attempt.
After a server restart, bb reconciles the original daemon operation instead of
starting setup again. If an RPC disconnects, cleanup cancels the operation and
waits for its process group to terminate before releasing the path. An
unreachable daemon leaves cleanup pending for retry. Durable daemon cancellation
records resolve never-started operations and prevent delayed execution.

## If something isn't working

A few quick checks:

1. If worktree creation fails, look at the thread's provisioning transcript
   in the app. Failures from `git worktree add` (dirty source checkout,
   invalid base branch, conflicting branch name) show up there with the exact
   git error.
2. If `.bb-env-setup.sh` doesn't seem to run, make sure it's committed to
   the base branch the worktree starts from. A file that exists only in the
   working copy of your main checkout, or only on a thread's branch, doesn't
   run. The provisioning transcript says when it skipped or replaced one.
3. If your setup script hangs, remember stdin is closed. Anything that
   prompts for input will time out at 15 minutes.
4. Run `bash .bb-env-setup.sh` manually in a clean clone to verify it works
   outside bb before debugging through the provisioning transcript.
5. Run `bash .bb-env-teardown.sh` manually before you delete a test worktree.
   Confirm that repeated runs do not fail or remove shared resources.

## Fresh project clones on machines

Core applies the same setup and teardown policy when a project checkout is freshly
cloned onto a new machine and the environment provider reports that it owns the
checkout. The hooks come from Git where the checkout's HEAD meets its default
branch. `.bb-env-setup.sh` must succeed before the environment is ready.
`.bb-env-teardown.sh` runs before removal with its own 15-minute timeout; a failure
is reported but does not prevent removal. A user-maintained checkout attached to
BB remains unowned and runs neither hook.

Fresh machine clones do not apply `.worktreeinclude`: no local source checkout
exists on the new host. Supply local files and secrets through core Machine
environment settings. Keep the repo hook's cache/no-op logic in the repository.

Restoring a machine filesystem does not rerun `.bb-env-setup.sh`. Setup runs when core first creates an owned environment. Fresh machine clones do not apply `.worktreeinclude`; supply local files and secrets through Machine environment settings.

Thread startup does not validate workspace fingerprints, probe agent authentication, or automatically install agent CLIs.
