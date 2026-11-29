---
name: tasks
description: "Work on or manage records in Cloudroom Tasks, including task keys such as ABC-12."
---

# Cloudroom Tasks

Use `room-cli tasks` to inspect tasks, post milestone updates, attach artifacts, update status, and coordinate worker threads.

## Working a task

1. Read the full record first:

   ```sh
   room-cli tasks show ABC-12
   room-cli tasks show ABC-12 --json
   ```

2. Fetch relevant attachments before making assumptions:

   ```sh
   room-cli tasks attachment get <attachment-id> --out <path>
   ```

3. Post concise comments at meaningful milestones (add `--notify` only to steer the thread that wrote the latest agent comment):

   ```sh
   room-cli tasks comment ABC-12 --body "Implemented the fix; tests pass."
   ```

4. Attach result artifacts (reports, patches, screenshots):

   ```sh
   room-cli tasks attachment add ABC-12 --file ./report.md
   ```

5. Update status accurately (`backlog`, `todo`, `in_progress`, `in_review`, `done`, `canceled`):

   ```sh
   room-cli tasks update ABC-12 --status in_review
   ```

6. Attach or detach your thread so active work stays accurate:

   ```sh
   room-cli tasks attach ABC-12
   room-cli tasks detach ABC-12
   ```

## Linking tasks in messages

Emit a standalone directive line instead of plain text keys:

```md
::task{key="ABC-12"}
```

Optional `title="..."` gives a fallback label while loading.
