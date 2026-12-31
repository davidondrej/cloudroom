# CLI, Guide, And Skill

Keep the discoverable surfaces in sync whenever you add or change a `bapx-cli` command, flag, or a user-facing configuration knob (env var, `.bb/` workspace file, settings field):

- Update the in-CLI guide templates under `packages/templates/src/templates/room-guide-*.md`, turbo regenerates `packages/templates/src/generated/templates.generated.ts` (not committed) before every build, typecheck, and test task.
- For core commands, update the room-cli skill at `plugins/cloudroom-guide/skills/room-cli/SKILL.md` or its relevant reference. For plugin commands and settings, update the owning plugin's `skills/<name>/SKILL.md` or supporting reference, including built-in plugins. Keep plugin-specific behavior out of the core CLI skill. Configuration knobs also belong in `docs/configuration.md`.
- Match the existing chapter/section style; keep entries concise and accurate against the implementation.

Environment lifecycle hooks are core policy: cloudroom runs `.bb-env-setup.sh` after
an environment provider creates an owned path, and `.bb-env-teardown.sh` before
provider removal. Each has a 15-minute timeout; setup failure fails provisioning,
while reported teardown script failure does not block removal. Transport failure
keeps cleanup pending until the daemon confirms hook termination. Hook identity
and completion persist across server restarts. Attached checkout and
personal-workspace paths skip both hooks. These semantics apply equally to CLI,
SDK, and app launches; see [worktrees.md](worktrees.md).

The Machines settings creation drawer prepares an existing-machine command when access is ready, otherwise shows setup guidance. After access is ready, Choose a machine provider reviews provider inputs and launches through `hosts.experimental_create`/`bapx-cli machine create`. A machine belongs to no project; projects reach it later through project sources.

`bapx-cli machine list` enumerates persistent machines and takes `--all` to include
disposable provider sandboxes, matching the app's Show all machines reveal.
`bapx-cli updates` and `bapx-cli skill install-cli-skills` default to persistent machines
and still accept a sandbox through an explicit `--machine`.

Machine maintenance state is part of `bapx-cli machine list --json`; there is no
separate machine lifecycle command. Keep the machine guide and cloudroom command
index aligned with this surface.

Local installed-daemon start, stop, and uninstall operations are flags on
`install-machine.sh`, not `bapx-cli machine` subcommands.

For `bapx-cli thread spawn --machine cloud`, pass the destination provider and
its catalog model explicitly. A Local parent's model preference does not
override the Cloud selection. Use `--parent-self` to link from the current
thread and `--base-branch` for a branch already pushed to the project remote.

`bapx-cli thread spawn --machine-inputs <json>` configures either an explicit
`--new-machine` or the machine provider owned by a composed
`--environment-provider`; a composition rejects separate machine selectors.

## Local project inventory

From any directory inside a local Git checkout:

```sh
bapx-cli project inventory generate
bapx-cli project inventory check
room-cli project inventory map
room-cli project inventory index
```

Both command names share one implementation. `generate` writes a Mermaid
directory outline to `.agents/map.mmd` and a versioned JSON path list to
`.agents/index.json` at the Git root. It refuses handwritten reports and links.
`check` is read-only and exits nonzero on missing or stale output. `map` and
`index` write only to standard output. Use a stable, owner-controlled checkout.
Each report is replaced atomically, but the pair is not a single transaction;
if publication stops between reports, `check` detects the mismatch. Rerun
`generate` to repair it once the checkout is stable.

Reports use allowlisted tracked source names and common manifests from Git,
checking that the current paths are ordinary files in that checkout. They
exclude untracked files, hidden directories or files (including `.git` and
`.env`), credential-named or generated/vendor paths, symlinks and submodule
entries. The implementation reads source names and metadata, not source bytes.
There is no Docker, daemon, API, remote-project or Enterprise lookup. The Mermaid
view is bounded to the first two folder levels and 100 folders; the full index
has a 5,000-file and 3 MiB limit. The separate Agency `repo inventory` command
still validates the Agency-specific web architecture and release boundaries.


## Project doctor

Diagnose the Git checkout that encloses the current directory, including a
nested directory. Both CLI names use the same read-only command:

```sh
bapx-cli project doctor --json
room-cli project doctor --json
```

The `bapx-project-doctor/v1` report identifies the selected local Git root
and the states of `.agents/map.mmd` and `.agents/index.json`. It does not
read source bodies, print indexed paths, write reports or contact an app
server. Ambient app connection and project settings do not select the
checkout. Explicit `--project`, `--machine`, `--host` or `--environment`
selection is unsupported and returns a blocked report without local fallback.

- `0`: Both reports are healthy.
- `1`: One or both reports are missing or stale. Run
  `bapx-cli project inventory generate` from that checkout if approved.
- `2`: An unsupported selector, unavailable Git checkout, or unsafe or
  unreadable inventory blocked the check. The fixed `reason` and `next`
  fields describe the next safe step; no automatic repair is attempted.

This command is not an authenticated managed-project, CRM, hosting or
domain diagnostic.

## Approved team handoff

Use the existing [bapX enterprise workflow skill](../../skills/bapx-enterprise-workflow/SKILL.md)
with the local project inventory. The [Project skills guide](configuration.md#bapx-enterprise-workflow-skill)
explains checkout catalog lookup and native discovery. If the user authorizes
a handoff to a known project thread, confirm its project and use the existing
`bapx-cli thread show THREAD_ID --no-pr --json` and
`bapx-cli thread tell THREAD_ID --message-file PATH` commands as supported.
No scan, share, scheduled run, GitHub write, or hosted entitlement is implied.
