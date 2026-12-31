---
name: tasks
description: "Work on or manage records in bapX Tasks, including task keys such as ABC-12."
---

# bapX Tasks

Use `bapx-cli tasks` to inspect tasks, post milestone updates, attach artifacts, update status, and coordinate worker threads.

## Working a task

1. Read the full record first:

   ```sh
   bapx-cli tasks show ABC-12
   bapx-cli tasks show ABC-12 --json
   ```

2. Fetch relevant attachments before making assumptions:

   ```sh
   bapx-cli tasks attachment get <attachment-id> --out <path>
   ```

3. Post concise comments at meaningful milestones (add `--notify` only to steer the thread that wrote the latest agent comment):

   ```sh
   bapx-cli tasks comment ABC-12 --body "Implemented the fix; tests pass."
   ```

4. Attach result artifacts (reports, patches, screenshots):

   ```sh
   bapx-cli tasks attachment add ABC-12 --file ./report.md
   ```

5. Update status accurately (`backlog`, `todo`, `in_progress`, `in_review`, `done`, `canceled`):

   ```sh
   bapx-cli tasks update ABC-12 --status in_review
   ```

6. Attach or detach your thread so active work stays accurate:

   ```sh
   bapx-cli tasks attach ABC-12
   bapx-cli tasks detach ABC-12
   ```

## Linking tasks in messages

Emit a standalone directive line instead of plain text keys:

```md
::task{key="ABC-12"}
```

Optional `title="..."` gives a fallback label while loading.
