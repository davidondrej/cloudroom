# Cloudroom

- `core/`: the Rust core. Keep one Rust package and one service; apps call its API. From `core/`, run `cargo fmt --check`, `cargo clippy --locked --all-targets -- -D warnings`, and `cargo test --locked --all-targets`.
- `gui/`: the desktop app, built on BB. Build and checks: [gui/README.md](gui/README.md).
- `skills/`: built-in skills the app gives every agent.
- Keep credentials and internal notes in ignored files. Keep upstream license notices.

## Memory budget

The local app must fit a 4 GB box and stay lean: **600–700 MB RSS is the target, 512 MB is the known baseline** (measured with no agents running). Agent CLIs — Codex, Claude Code, Kilo, Antigravity, and the like — and the browser tab are **out of scope**: they are separate processes sized by their own design. The local server is what we control and what this budget governs.

- Measure the app, not the whole desktop: server, host-daemon, and core RSS, after startup and after a normal session. Report both numbers for any change that adds code to a long-running process.
- Keep the steady-state floor flat. A feature that raises idle RSS by more than a few MB is a regression, not a tradeoff.
- No new always-on processes. Fold work into the existing core, server, or host-daemon. No extra runtimes, no second bundled Node, no Electron-style shell.
- Load on demand. Models, plugin catalogs, skill listings, and UI panels load lazily; caches stay bounded and release on idle.
- Judge dependencies by their install and memory cost, not only their API. No heavy transitive trees without approval.
- Features are cheap to add and expensive to run. Ship the smaller design: fewer files, fewer timers, fewer background watchers.
- Agents: apply this rule to every ticket. If a task cannot be done without breaking the budget, say so before coding.
