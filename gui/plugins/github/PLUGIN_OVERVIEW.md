Browse GitHub issues and pull requests across tracked Cloudroom repositories and send them directly to agents.

## Features

- Sidebar **GitHub** panel with Issues and Pull requests tabs, qualifier search (`is:`, `repo:`, `label:`, `assignee:@me`), and New issue creation.
- **My PRs** shows cached pull requests you opened. Select the thread title to read the conversation or **Unarchive and open** to continue working.
- Thread links use the pull request branch and project. Forks, ambiguous matches and threads older than the project's newest 1,000 have no source link. Review threads appear separately.
- Full issue & PR detail views (comments, labels, assignees, open/close state, diff viewer, checks) plus a **GitHub PR** right-panel action inside threads.
- **Send agent** and **Review with agent** spawn linked worker threads and warn before acting on issues from outside authors.
- `@` and `#` mentions in any composer and `room-cli github` commands (`repos`, `issues`, `prs`, `sync`).
- Uses your local `gh` CLI login; stores no GitHub tokens.
