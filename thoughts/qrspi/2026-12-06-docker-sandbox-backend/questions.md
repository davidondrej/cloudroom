# Research Questions

## Context
Focus on how Cloud threads are created and reached, in both `gui/apps/server/src/services/cloudroom/` and `gui/apps/server/src/services/machines/` (including `sandboxes.ts`, `manual-provider.ts` and `provider-orchestration.ts`), and on how the Rust Core in `core/` runs sessions and workspaces on the Linux host.
Also look at the install and isolation setup under `core/install/`, `core/docs/` and `core/adr/`.
Question 7 is external research about a third-party technology, not this repo.

## Questions
1. Trace a Cloud thread from creation in the app to a running agent process: which modules in `gui/apps/server` decide where the thread runs, how a sandbox or Core is chosen or provisioned, and what records (`sandboxes.ts`, `store.ts`, the DB schema) are kept about it.
2. What abstractions exist in `gui/apps/server/src/services/machines/` (`manual-provider.ts`, `provider-orchestration.ts`, `provider-availability.ts`, `bootstrap.ts`, `enrollments.ts`, `lifecycle.ts`), what operations do they define (create, start, stop, delete, health, enroll), and what implementations of each exist in this repo?
3. How does the app connect to a Core: URL and token storage, the HTTP/SSE protocol in `client.ts`, `protocol.ts` and `core/docs/api.md`, and whether one Core is assumed per account or many Cores (one per thread or sandbox) are supported.
4. Inside `core/`, how are sessions, threads and workspaces mapped to processes, Unix users and directories under `/code` (`core/src/session/`, `core/src/runtime/process.rs`, `core/src/runtime/linux.rs`, `core/src/workspace/`), and what is shared between threads on the same host (harness logins, skills, secrets, env files, git credentials)?
5. What isolation and host requirements does Core assume (`core/adr/0001-accept-privileged-core-service.md`, `core/install/install.sh`, `core/install/sandbox-start.sh`, `core/install/cloudroom.service`, `core/docs/storage.md`): privileges, cgroups, capability dropping, `/tmp` and `/code` device layout, systemd, and how install and update are performed?
6. How do previews, the Mac helper and tunnels, file transfer, and repo sync (`core/src/preview/`, `core/src/helper/`, `core/src/mac/`, `core/src/workspace/repo_sync.rs`, `teleport.ts`, `project-copy.ts`) reach code and ports on the Core host, and what network assumptions (ports, hostnames, SSH) do they make?
7. External: what are Docker Sandboxes (Docker's microVM-based sandboxes)? Cover the architecture and isolation model, supported host OSes (Linux support and KVM or nested virtualization needs), the CLI or API for creating, starting, stopping and deleting sandboxes, how files and workspaces are mounted, networking and port exposure, persistence, resource limits, licensing and maturity, and how they compare with alternatives such as Firecracker, Kata Containers and gVisor.
