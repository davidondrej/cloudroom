# Automation script runtime

Read this file before you use a script file or depend on the script runtime.

## Stored script files

`--script-file` reads a file through the host file API. A relative path starts
at the current directory.

Inside a thread, the command reads from the thread environment host. Outside a
thread, or in a Cloud thread through `room-cli mac run`, it reads from the
server host. Use `--host <name-or-id>` for another machine.

The plugin stores a snapshot of the script directly in its SQLite database and
materializes a temporary file only while a run executes. Source edits do not
apply until an update copies the file again.

The create and update commands print the exact refresh command. `room-cli loop
show --json` returns the stored script content as `execution.script`.

## Variables and CLI lookup

The plugin injects these variables:

```text
ROOM_SERVER_URL        The Cloudroom server API base URL
ROOM_PROJECT_ID        The automation project
ROOM_AUTOMATION_ID       The automation ID
ROOM_AUTOMATION_RUN_ID   The run ID
ROOM_CLI               The absolute Cloudroom CLI path, when available
ROOM_CLI_CMD           Windows only: the room-cli.cmd launcher beside ROOM_CLI
```

On Windows, `ROOM_CLI` is a script Python and PowerShell can't start
(`WinError 193`). Start `ROOM_CLI_CMD` instead. cmd.exe re-parses its arguments,
so pass them as JSON in `ROOM_CLI_ARGV`:
`subprocess.run([os.environ["ROOM_CLI_CMD"]], env={**os.environ, "ROOM_CLI_ARGV": json.dumps(args)})`.

The plugin does not inject `ROOM_ENVIRONMENT_ID` or `ROOM_HOST_DAEMON_PORT`.

The plugin resolves `room-cli` from `ROOM_CLI`, the internal `ROOM_CLI_DIR`, `PATH`, and
common macOS install paths. It adds the selected directory to `PATH`.

If it cannot find `room-cli`, the script still starts with a warning. A later
`room-cli` call then fails normally.

## Execution safety

- An automation has at most one active run. A duplicate tick or manual request
  uses the active run.
- A scheduled run of a recurring Local loop that fails retries after 1 minute, then 15 minutes.
  Other failed runs (Run now, a run its agent reports failed, Cloud runs)
  usually wait for the next scheduled time.
- The third consecutive failure pauses the automation. A Local recurring loop
  that fails because Cloudroom is down stays on and keeps retrying instead.
- A loop paused by failures retries on its own after 1 hour, 6 hours, then
  every 24 hours. One more failure pauses it again. After 10 consecutive
  failures the timed retries stop. A loop you pause yourself stays off.
- A successful or skipped run clears the failure count. A resume command also
  clears the count.
- A missing or deleted target thread disables every automation that targets
  it. This path does not retry and does not use the failure count.
- An archived target thread pauses its automations with the reason. Unarchiving
  the thread resumes them. An errored, pending, starting, or stopping thread
  still gets the run; the server queues it.
- A timeout or output limit stops the process group. On Windows, it stops the
  direct child.
- Startup settles runs interrupted by a server restart or plugin reload.
  Script runs without a process become skipped.
- Agent runs without a thread become skipped. Other agent runs follow their
  thread state.

An exit-zero run with no output is a silent skipped tick. A final non-empty
line of `{"wakeAgent": false}` has the same result.
