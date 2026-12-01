Run durable JavaScript workflows that orchestrate multiple Cloudroom worker threads with replayable step caching and live progress cards.

## Features

- Deterministic QuickJS WASM sandbox with `agent()`, `parallel()`, `pipeline()`, `phase()`, `budget()`, and JSON Schema structured output support.
- Prefix replay caching via `resumeRunId` so resumed runs reuse unchanged completed steps.
- Live `::workflow-preview` cards in chat, active-run banner above the composer, and a full **Workflow run** inspector panel.
- `room_workflow_run` / `room_workflow_result` agent tools and `room-cli workflows` (`validate`, `run`, `status`, `history`, `list`, `stop`).
