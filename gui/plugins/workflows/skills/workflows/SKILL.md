---
name: workflows
description: "Author, validate, run, and inspect durable multi-agent workflows in Cloudroom."
---

# Cloudroom Workflows

Write a self-contained JS script starting with `export const meta = { name, description, phases }`.

## Available globals

- `args`: JSON input passed to the run.
- `phase(title)`: updates the live progress phase.
- `agent(prompt, options?)`: runs a worker thread and returns its text or schema-validated JSON output (`outputSchema`).
- `parallel([() => ..., () => ...])`: runs thunks concurrently; returns `null` for failed entries.
- `pipeline(items, stage1, stage2, ...)`: maps items through async stages concurrently.
- `budget()`: returns `{ remainingCalls, maxCalls }`.

## Running and inspecting

Start with `room_workflow_run` and emit the returned `previewDirective` once on its own line.
Inspect runs with `room-cli workflows status <run-id>` and `room-cli workflows history <run-id> --cursor 0 --limit 25`.
