# Tasks Plugin Overview

## Architecture

- `server.ts`: Plugin entrypoint registering SQLite storage, HTTP attachment routes, RPCs, mentions, CLI, and thread lifecycle sync.
- `src/schema.ts` & `src/store.ts`: SQLite schema migrations (`folders`, `projects`, `tasks`, `labels`, `task_labels`, `comments`, `attachments`, `task_threads`, `presets`, `task_list_revision`), monotonic ULIDs, fractional positioning, and revision-checked pagination.
- `src/attachments.ts`: Streamed upload/download/delete routes with MIME sniffing and description reference checks.
- `src/delegate.ts`: Agent dispatch, thread attach/detach, lifecycle event reconciliation, and comment steering.
- `src/api.ts`: RPC handlers (`tasksRpcContract`), provider-hydrated comments, PR aggregation, and `@` mention provider.
- `src/cli.ts`: Complete `room-cli tasks` command surface with `--json` output and workspace file bounds.
- `app.tsx` & `src/ui/`: Navigation panel, sidebar badge, list/board/detail/manage views, Tiptap markdown editor, `::task` directive card, and thread side panel.
