# Research Findings

Paths under `gui/` are relative to `gui/apps/server/src/services/` unless they start with `gui/`.

## Q1: Trace a Cloud thread from creation to a running agent process

### Findings
- A Cloud thread lives in one of two places (`cloudroom/runtime.ts:352-362`):
  - **Sandbox mode:** a per-thread sandbox managed by the website.
  - **Direct mode:** one saved Core connection.
- `newThreadsInSandboxes()` decides which mode a new thread uses (`runtime.ts:358-362`).
  - It returns false unless the saved connection has `sandboxToken` and `account`.
  - It returns true if no direct `token` is saved.
  - Otherwise it asks the website with `action: "mode"` (`cloudroom/sandboxes.ts:1300-1312`, cached for `RECHECK_MODE_MS`, defaults to true when the website is unreachable).
- `dropRetiredVm()` removes a saved hosted VM `url` and `token` from hosted accounts, with the comment "hosted VMs are retired" (`runtime.ts:334-349`).
- Creation happens in `cloudroom/messaging.ts:140-261`.
  - Validation: provider, permission mode and capabilities. Sandbox mode uses cached `savedCapabilities()`. Direct mode fetches live capabilities (`:158-167`).
  - One transaction writes four things (`:208-245`):
    - a `threads` row with `executionTarget: "cloud"`
    - a `cloudroom_threads` row whose `coreUrl` is the connection URL or `"sandbox:" + threadId` (`:220`)
    - a first `prompt` command in `cloudroom_commands`
    - start-progress steps
  - `firstWakeHints` with `target: "vps" | "cloud"` are kept in memory (`:253-255`; `sandboxes.ts:74,1693`).
  - It then calls `hooks.deliver` (`:258-259`).
- Delivery goes `deliverPending` (`cloudroom/delivery.ts:216`) to `rt.client(saved, wakeFn)` (`:230`) to `coreConnection()` (`runtime.ts:415-442`).
  - A `sandbox:` address goes to `SandboxDirectory.connection()` (`sandboxes.ts:1235-1296`).
    - It POSTs `{action:"wake", thread, project, harnesses, trigger, ...hints}` to `${website}/api/desktop/sandboxes` with Basic `userId:token` (`:993-996, 1262-1266`).
    - The returned `origin` and `token` become the Core URL and token (`:1295`).
    - Failures back off: 2 s three times, then doubling up to 5 min (`:1274-1289`).
  - A plain URL uses the single saved connection. A mismatch gives 409 `cloudroom_connection_changed` (`runtime.ts:437-441`).
- The agent starts with `client.start(startRequestId, CLOUD_HARNESSES[harness], {...})`, which returns `session_id` (`delivery.ts:383-386`). `saveBinding` stores it (`:447`).
- Provisioning is not in this repo. The `SandboxDirectory` doc says sandboxes are "managed by the website" (`sandboxes.ts:942`). The app only sends `wake`, `archive`, `restore`, `move`, `lookup` and `vps` actions (`cloudroom/lifecycle.ts:81-253`; `sandboxes.ts:1685-1688`).
- Records kept:
  - **Table `cloudroom_threads`** (`gui/packages/db/src/schema.ts:649-666`): `threadId`, `coreUrl` (NOT NULL), `startRequestId`, `sessionId`, `model`, `reasoning`, `cursor`, `nativeId`, `turnId`, `queuePaused`, `error`, `accountId`, `lastWorkspace`, `lastGitStatus`.
  - **Table `cloudroom_commands`** (`schema.ts:668-677`).
  - **Per-thread JSON state** with mode 0600 (`cloudroom/cloud-threads.ts:79-120`), plus an install tag that prefixes request ids (`:32-66`).
  - **In memory** in `SandboxDirectory`: `views`, `awake`, `backoff`, `firstWake`, `placed` and `moves` (`sandboxes.ts:944-965,1169,1529-1542`).
  - There is no sandbox table. The sandbox identity is the thread id encoded in `coreUrl` (`sandboxes.ts:25-26`).
- Several threads can share one sandbox address. Child threads reuse the parent's `coreUrl` (`cloudroom/children.ts:298`). `coreInUse` checks whether an address is still in use (`cloudroom/store.ts:133-137`).

## Q2: Abstractions in `services/machines/`

### Findings
- The provider contract is `PluginMachineProviderDefinition` (`gui/packages/plugin-sdk/src/machine-provider.ts:69-108`). Its operations:
  - `availability()` returns `available | setup-required | unavailable` (`:19-22`).
  - `validate?`.
  - `create(ctx)` returns `created{name, resource} | failed`. The context has `key`, `attempt`, `checkpoint`, `report` and `signal` (`:31-48,88-90`).
  - `reconcileCleanup` (`:92-96`).
  - Optional `suspend` and `resume` (`:97-104`).
  - `remove` (`:105-107`).
- There is no health operation on the provider. Liveness comes from `hub.hasDaemonForHost(hostId)` (`machines/machine-services.ts:23`) and `hosts.lastSeenAt` (`schema.ts:134`).
- Providers are looked up by string id in a registry (`gui/apps/server/src/plugins/plugin-machine-provider-registry.ts:15-34`). There is no kind enum.
- The only built-in implementation is `manual` (`machines/manual-provider.ts:11-61`).
  - `create` issues an enrollment and waits up to 15 min for the host daemon to connect (`:31-40`).
  - `remove` tells the user to run `install-machine.sh --uninstall` (`:55-60`).
  - It has no suspend or resume.
  - It is registered at `gui/apps/server/src/server.ts:711`. Plugin providers are added at `:712`.
- The orchestration engine is `machines/provider-orchestration.ts`.
  - Create and remove: `invokeCreate` (`:231`), `removeResource` (`:259`), `submitMachine` (`:621`).
  - Suspend and resume: `suspendMachine` (`:675`) and `resumeMachine` (`:949`). Both return 409 `machine_suspend_unsupported` when the provider lacks them (`:830-836`).
  - Sweeps: `sweepMachineLifecycles` (`:1412`).
- The `hosts.phase` column takes these values (`schema.ts:109-120`):
  - creating
  - active
  - suspending
  - suspended
  - resuming
  - removing
  - destroyed
- `enrollments.ts:132-216` issues enroll keys and polls for the connection. `bootstrap.ts:103-168` runs the installer through a plugin executor. `lifecycle.ts:64-226` drains the host before suspension.
- Machine providers and Cloud threads are separate concepts.
  - Machines are `hosts` running `gui/apps/host-daemon`, used by local-style threads.
  - `messaging.ts:153-154` rejects native machine targets for Cloud.
  - Nothing in `services/machines/` imports `services/cloudroom/`.
- The only vendor example is a ladle fixture "Modal Sandbox" (`gui/apps/app/.ladle/machine-story-fixtures.ts:110-113`).
- `gui/apps/vps` is a Cloud-layer sandbox host and does not use `MachineProvider`.
  - `main.ts:1-3` (ADR 0319) runs each Cloud thread's sandbox as a Docker container on the user's VPS, driven by the website.
  - HTTP API on `127.0.0.1:9850` with a Bearer pairing token (`main.ts:22,37-40,124-129`):
    - `GET /health`
    - `POST /pull`
    - `GET /sandboxes`
    - `PUT|GET|DELETE /sandboxes/<name>`
    - `POST /sandboxes/<name>/start|stop|exec|files`
    - `GET /sandboxes/<name>/file`
  - It is reached through the `cloudroom.run` relay (`gui/apps/vps/src/tunnel.ts`, `gui/apps/connect` Cloudflare Worker with `TunnelDO`).
  - `docker.ts` uses the Docker Engine socket (`gui/apps/vps/src/docker.ts:6`).
    - Image: `ghcr.io/cloudroom-dev/sandbox` (`:9`).
    - Names: `room-*` (`:14`).
    - `create` (`:85-113`):
      - Command is `sleep infinity`.
      - Core's `9840/tcp` is published on `127.0.0.1:20000-29999`.
      - Memory is 90% of host memory.
      - `PidsLimit` 8192, `OomScoreAdj` 500, 1 GiB shm.
      - `cloudroom.slice` is the cgroup parent when Docker uses the systemd driver.
      - No restart policy.
    - `start` returns the host port (`:204-209`). `exec` runs `bash -c` as `cloudroom-agent` or as root (`:222-242`).
  - ADR 0319 and `web/lib/providers/vps.ts` (named at `docker.ts:8`) are not in this repo.

## Q3: How the app connects to a Core

### Findings
- The direct connection is a 0600 JSON file (`cloudroom/runtime.ts:294-316`) using `savedConnectionSchema` (`cloudroom/protocol.ts:90-108`).
  - Fields: `url`, `token` (minimum 32 characters), `gateToken`, `projectId`, `account`, `websiteUrl`, `sandboxToken` (64 hex characters), `onboarding`.
  - Tokens are never stored in the DB.
- `configure()` (`cloudroom/account-auth.ts:82-132`):
  - Normalizes the URL (`:90`).
  - Calls capabilities and then `ready()`. A 401 maps to "Core refused the API token" and a connection failure to "Can't reach your Core" (`:101-115`).
  - Refuses to switch VM URLs while bindings to the old VM exist (`:94-97`).
- Whether there is one Core or many depends on the mode.
  - **Direct mode:** one URL per profile.
  - **Sandbox mode:** one Core per sandbox, with `{origin, token}` fetched from the website on every wake and never persisted (`sandboxes.ts:29-35,54-58,1169,1248,1295`).
  - `connection()` throws 409 `cloudroom_sandbox_only` when only a `sandboxToken` exists (`runtime.ts:326-328`).
- Auth:
  - The client requires https, or http only to loopback, and rejects credentials, query or fragment in the URL (`core/integrations/bb/client.ts:370-389`).
  - It sends `Authorization: Bearer <token>`, `X-Cloudroom-Token`, and optionally `Cookie: _port_auth=<gateToken>` (`:474-481`), with `redirect: "error"` (`:505`).
  - Core's `authenticate` compares the token byte for byte and returns 401 otherwise (`core/src/api/mod.rs:504-532`). Auth applies to every route (`core/docs/api.md:7`).
- Protocol: plain HTTP on `127.0.0.1:9840` (`core/docs/api.md:3`).
  - POST commands return 202 with `request_id` idempotency (`api.md:8-11`).
  - The SSE stream is `GET /v1/sessions/{id}/stream?after=N`, resumable with `Last-Event-ID` (`api.md:57`).
  - Paged history is `/events` (`api.md:56`).
- Handshake: `GET /v1/capabilities` (`core/src/api/mod.rs:37,841-843`). The app requires `version: 1` and `stop`, `resume` and `launch_settings` to be true (`protocol.ts:114-120`). The result is cached (`runtime.ts:289,365-370`).
  - Core's version is `CARGO_PKG_VERSION` (`core/src/lib.rs:32`).
  - On wake, the website receives the Mac's harness versions (`sandboxes.ts:1261-1265`).

## Q4: How Core maps sessions, workspaces and processes to users and directories

### Findings
- One Core process runs many sessions. Each session is one harness child process (`core/src/session/mod.rs:1959-2001`).
  - There is no cap on running sessions. Only startup is throttled, to `max(cpus/2,1)` at once (`session/mod.rs:741-742`; `core/docs/session-lifecycle.md:39`).
  - Idle sessions sleep after 30 min (`session-lifecycle.md:25`).
- The spawn command is built in `core/src/runtime/mod.rs:1339-1392`.
  - It starts with `env_clear`.
  - It loads `<state_dir>/environment` at every start (`:1350-1358`), then adds `linux::agent_env()`.
  - It sets `PATH`, `HOME=account_home`, `LANG` and `cwd=config.repository`. That cwd is overridden per session with the workspace path (`session/mod.rs:1974,1981`).
- Protected mode (`core/src/runtime/process.rs:106-108`; `core/src/runtime/linux.rs`):
  - Each spawn gets a cgroup `<cgroup_root>/agent-<pid>-<n>` (`linux.rs:217-226`).
  - Without a cgroup root, the child is only marked `CLOUDROOM_WORKLOAD` and "the sandbox is the boundary" (`:191-193,228,241-243`).
  - `pre_exec` does the following (`linux.rs:767-814`):
    - joins the cgroup
    - sets `PR_SET_NO_NEW_PRIVS` unless `agent_sudo`
    - calls `setgroups(0)`, `setgid` and `setuid` to the single agent uid
    - clears all capabilities
  - It uses no namespaces (no `unshare` or `CLONE_NEW*` in runtime).
  - It freezes and kills through `cgroup.freeze` and `cgroup.kill` (`:251-259,374,408`).
- Unprotected test mode is `CLOUDROOM_UNPROTECTED_TEST_MODE=1`. It needs a loopback listener and uses no cgroup or setuid (`core/src/config.rs:49-71`).
- Workspaces (`core/src/workspace/mod.rs`):
  - Root is `/code` in protected mode, otherwise `<state_dir>/code` (`:38-48`).
  - Registry is `<state_dir>/workspaces/<id>.json` (`:43`).
  - Path is `<root>/<name>`, then `<root>/<name>-<id>` (`:180-210`). Children must sit under their parent (`:102-131`).
  - There is a reserved `root` id (`:18`).
  - Every workspace must be on the same device as `config.repository`, with no symlinks (`:53-56,66-86`).
- State lives under `CLOUDROOM_STATE_DIR` (`config.rs:217`).
  - Session journal plus `snapshot.json` (`core/src/session/state.rs:212-257`).
  - `plan-limits.json`, `sync.json`, prompts.
  - History upload to `CLOUDROOM_API_URL`, unless `CLOUDROOM_LOCAL_HISTORY=1` (`config.rs:246-268`).
- Shared by every session on one host:
  - **Home and harness logins:** one `HOME`, so `~/.claude`, `~/.cursor`, Codex and Pi homes are shared (`config.rs:96,115-205`). Login import routes apply to the whole host (`core/src/api/mod.rs:238-245,345-357`).
  - **Synced skills and settings** (`core/src/sync/mod.rs:149-186`).
  - **The `environment` file.**
  - **Git:** the host-wide `/etc/cloudroom/repo-sync.json` (`core/src/workspace/repo_sync.rs:19`). Git credentials come from the shared home; there is no credential code (`core/src/git.rs:70-73` only hardens `GIT_*` env).
  - **Display and browser:** the virtual screen and browser (`core/src/computer_use/mod.rs:97`; `session/sleep.rs:125`).
- Secrets are requested per session and written to a dotenv file in the cwd (`core/src/secrets/mod.rs:27-35,260-275`).
- Core calls its host "this sandbox" (`api/mod.rs:299,312,353`; `helper/jobs.rs:17`; `computer_use/SKILL.md:8-9`).
  - Several threads can explicitly share a sandbox: "a thread sharing another's sandbox" (`api/mod.rs:908`).
  - The child-thread CLI has a `--shared-sandbox` flag. Without it, a child starts "in a sandbox of its own" (`session/children.rs:427,786`).
  - Children in another sandbox are relayed through the website (`children.rs:252,1448`; `api/mod.rs:659`).

## Q5: Isolation and host requirements Core assumes

### Findings
- Supported host (`core/docs/setup.md:5,7`):
  - A fresh VM for one trusted user, with sudo, systemd and cgroup v2. Containers and other distributions are out of scope.
  - The agent must not get sudo or a Docker socket.
- ADR 0001 accepts a privileged service but never root agents (`core/adr/0001-accept-privileged-core-service.md:5-7`).
- Users (`core/install/install.sh:75-83`):
  - `cloudroom` is the system service user, home `/var/lib/cloudroom`, mode 700.
  - `cloudroom-agent` is a bash user.
  - `/code` is mode 700 and owned by the agent.
  - `/etc/cloudroom` is 750 root:cloudroom.
  - `configure.py` requires distinct non-root uids and gids (`core/install/configure.py:15-25`).
- The systemd unit `core/install/cloudroom.service`:
  - Runs as `User=cloudroom` and reads `/etc/cloudroom/core.env`.
  - `Delegate=yes` (`:13`).
  - Capabilities limited to SETUID, SETGID, DAC_READ_SEARCH and KILL (`:16-25`).
  - `NoNewPrivileges` and `UMask=0077`.
  - `storage.json` sets `cgroup_root=/sys/fs/cgroup/system.slice/cloudroom.service/agents` (`configure.py:40-41`).
- `core/install/sandbox-start.sh` is for hosts without systemd, such as hosted sandboxes and containers. It runs as root on every boot or wake (`:1-9`; `setup.md:230`).
  - If `/tmp` and `/code` are on different devices, it re-execs under `unshare --mount` and bind-mounts `/var/lib/cloudroom-tmp` over `/tmp` (`:15-20`).
  - It reads only `CLOUDROOM_*` lines from `image.env` and `core.env` (`:22-31`).
  - It starts Core as `cloudroom` via `setpriv` with `env -i`, restarting it with back-off up to 30 s (`:46,63,69`).
  - With `"cgroup_root":null` it skips cgroups and capabilities (container mode) (`:34,37,47`).
  - Agents keep the full bounding set, so their sudo is root inside their own sandbox (`:50-52`).
- Packages: Ubuntu 24.04 is the only tested OS (`install.sh:26-27`). It installs `curl git ca-certificates python3 openssl` and Node 24 (`:34,64-72`). Previews need OpenSSH and Python 3.11 or later (`core/docs/previews.md:34`).
- Install, `install.sh`:
  - Downloads a GitHub `core-v` release and checks its sha256 (`:39-61`).
  - Creates a token with `openssl rand -hex 32` (`:90-103`).
  - Runs `configure.py` and `previews.py --tunnel`.
  - Polls `/v1/health` (`:104-119`).
- Update, `core/install/update.py`:
  - Runs as root, holds a lock, never downgrades, and needs free disk (`:367-376,432-436`).
  - Waits for idle: no working agents and 10 min quiet (`:107-147`).
  - Puts an iptables REJECT gate on the Core port (`:173-184`).
  - Backs up, swaps, verifies, and rolls back on failure (`:389-418`).

## Q6: How previews, the Mac helper, transfers and repo sync reach the Core host

### Findings
- Core listens on `127.0.0.1:9840` over plain HTTP. TLS comes from a front proxy or Tailscale (`core/docs/storage.md:38`; `setup.md:161,172-177`).
- Previews (`core/src/preview/mod.rs`):
  - Agent-owned listening ports are found through `/proc/net/tcp*` (`:905-933`).
  - Targets are always `127.0.0.1:PORT` on the Core host (`:402-415,663-666`).
  - Agent socket `/run/cloudroom/preview.sock` (mode 0666, peer uid checked) (`:679-715`).
  - `GET /v1/previews/{port}/tunnel` upgrades (websocket or `cloudroom-tunnel`) to raw bytes (`:749-781`).
  - SSH mode is hosted only: user `cloudroom-preview` with `permitopen` keys (`:1051`; `core/install/previews.py:37-82`).
  - Self-hosted installs use `--tunnel`, with no SSH (`previews.py:131-144`).
- Mac helper (`core/src/helper/tunnel.rs`):
  - It binds a loopback proxy and serves `p{port}-{id}.localhost` (`:116,309-329`).
  - Relay mode calls Core's tunnel endpoint over the Core URL (`:807-842`). SSH mode uses `ssh -N -L` with a pinned host key (`:238-276`).
  - Sandbox listing and pairing go to `https://www.cloudroom.dev` (`core/src/helper/net.rs:14,364-382`).
- Mac access: helper jobs stream over Core HTTP `/v1/mac/*` (`core/src/mac/mod.rs:492-498`). Agents use `/run/cloudroom/mac.sock` (`:43,993-994`). `transfer.rs` runs tar and sha jobs on the Mac through that socket (`core/src/mac/transfer.rs:35-43,235-317`).
- GUI transfers:
  - Teleport uses `/v1/teleports*` (`core/integrations/bb/client.ts:405-426`). `cloudroom/transfers.ts:58-74` wakes a sandbox or uses the direct connection.
  - Project copy uploads a tar.gz in 4 MiB parts through `POST /v1/vm/run` (`cat >>`, then `tar -xzf`) (`client.ts:358,437`; `cloudroom/project-copy.ts:605-632`). A GitHub clone is the alternative (`:61`).
- RepoSync runs git as the agent every 10 s against `origin` with the agent's own credentials. It never force-pushes and opens no ports (`core/src/workspace/repo_sync.rs:26-31,59,101-113,427-447`).
- There are no reverse SSH tunnels in Core. `gui/apps/vps` reaches out through the `cloudroom.run` relay (`gui/apps/vps/src/tunnel.ts`).

## Q7 (external): Docker Sandboxes

### Findings
- Product: the `sbx` CLI plus a local `sandboxd` daemon. It replaces the deprecated Docker Desktop `docker sandbox` command. ([docs](https://docs.docker.com/ai/sandboxes/), [releases](https://github.com/docker/sbx-releases))
- Isolation ([blog, 2026-04-16](https://www.docker.com/blog/why-microvms-the-architecture-behind-docker-sandboxes/)):
  - One microVM per sandbox, with its own kernel and a private Docker daemon inside.
  - Docker's own VMM (not Firecracker), using KVM on Linux.
  - Credentials are injected by a host-side proxy and never enter the VM.
- Linux requirements ([install](https://docs.docker.com/ai/sandboxes/install/)):
  - Ubuntu 24.04 or later, x86_64 or arm64, KVM, and the user in the `kvm` group.
  - No Docker Desktop or Engine needed.
  - Nested virtualization is "required only if you run local sandboxes inside a virtual machine". Docker publishes no list of tested platforms.
  - Arm's guide says KVM "does not work on virtual machines" ([learn.arm.com](https://learn.arm.com/install-guides/sbx/)). This conflicts with Docker's docs and is unverified on Proxmox.
- CLI ([reference](https://docs.docker.com/reference/cli/sbx/)):
  - Lifecycle: `create`, `run`, `stop`, `rm`, `ls`, `inspect`, `exec`, `cp`, `prune`.
  - Ports: `port publish|unpublish|ls`.
  - Other: `policy`, `secret`, `template`, `daemon`, `diagnose`.
  - `--no-input` for scripted use.
  - No documented public REST API or SDK for local sandboxes. A cloud API exists behind `--cloud`.
- Files ([architecture](https://docs.docker.com/ai/sandboxes/architecture/)):
  - A direct mount uses virtiofs passthrough at the same absolute path.
  - `--clone` mounts the repo read-only at `/run/sandbox/source` and returns changes through a `sandbox-<name>` git remote.
  - Since 0.42.0 a workspace is optional.
- Network:
  - All outbound traffic goes through a host proxy that enforces policy (`sbx policy`, `--deny-network`).
  - Inbound uses `sbx create -p [[HOST_IP:]HOST_PORT:]SANDBOX_PORT` or `sbx port publish`.
- Persistence: state survives stop and start, and `rm` deletes it.
- Limits: `--cpus` defaults to all CPUs. `-m` defaults to 50% of host memory, clamped to 512 MiB-32 GiB. There is no disk flag.
- Licensing and maturity:
  - The CLI is free, including commercial use, but the binary is proprietary.
  - Versions are pre-1.0 (0.33 to 0.45 seen) and several commands are experimental.
  - Linux support arrived around April 2026.
- Alternatives:
  - **Firecracker:** KVM; REST over a unix socket; nested virt "not well tested".
  - **Kata Containers:** OCI runtime, KVM.
  - **gVisor:** user-space kernel; no KVM needed; OCI runtime for Docker.
  - **Cloud Hypervisor:** KVM; REST API.
  - **microsandbox:** Apache-2.0 beta; KVM; SDKs.
  - **E2B self-host:** Firecracker; heavy Nomad and Consul stack.
  - **Daytona:** containers by default; license sources conflict.
  - Ignite and Flintlock are likely unmaintained since Weaveworks shut down (2024).
  - Only the microsandbox and E2B facts were fetched from primary sources. The rest is from background knowledge.

## Cross-Cutting Observations
- There are three layers of "where code runs":
  1. Machine providers (`hosts` plus host-daemon), used for local-style threads.
  2. Cloud direct mode: one Core URL.
  3. Cloud sandbox mode: one Core per sandbox, addressed through the website.
- Only layer 1 has an in-repo provider interface. Sandbox lifecycle decisions (create, wake, sleep, archive, placement on VPS or cloud) are made by the website (`www.cloudroom.dev`), which is not in this repo.
- The app's sandbox contract with the website is narrow and pull-based: `wake` returns `{state, origin, token}` per thread (`sandboxes.ts:29-35,1262-1295`). Core is the same binary in every placement.
- Core already supports running inside a container. `sandbox-start.sh` has a container mode with no systemd or cgroups (`:34`), and `gui/apps/vps` runs one Core per Docker container from `ghcr.io/cloudroom-dev/sandbox`, with Core's port published on loopback.
- Within one Core, isolation between sessions is per-spawn cgroups plus one shared agent uid. There are no namespaces, and home, logins, env and git credentials are shared.
- Request idempotency (`request_id`, `startRequestId`) and atomic 0600 file writes are used consistently across app and Core.

## Open Areas
- Q8 covers the website contract only from the client side. The server-side behavior is not visible: how `wake` provisions, how state moves between `new`, `awake`, `asleep` and `archived`, and when `/v1/drain` is called. The `automations` and `org` reply shapes are not validated by the client.
- ADR 0319 and the website's `web/lib/providers/vps.ts` (the caller of `gui/apps/vps`) are not in this repo. Not checked:
  - how the website chooses between the VPS and the hosted cloud
  - how the sandbox image is built
  - how `wake` maps to `PUT`/`start`/`exec` on the VPS
- Not read:
  - `gui/apps/vps/src/tunnel.ts` (beyond its role)
  - `host-bridge.ts`
  - `CloudroomAccountPanels.tsx`
  - `core/docs/scopes/sandboxes.md` (referenced at `children.rs:1192`, existence unverified)
  - harness-specific `*_auth.rs`
- Whether the website's `mode`, `wake` and `vps` endpoints can be pointed at a local stand-in. `CLOUDROOM_WEBSITE_URL` allows `http://127.0.0.1:PORT` (`cloudroom/protocol.ts:75-87`), but the full endpoint contract is only partly visible from the client side.
- Docker Sandboxes, not verified:
  - behavior inside a Proxmox KVM guest
  - any public `sandboxd` API
  - how to run a custom image or template, such as the Cloudroom sandbox image, under `sbx`
  - how a published port is reached from outside the host

## Q8 (follow-up): The website endpoint contract, as seen from the clients

Paths under `cloudroom/` are relative to `gui/apps/server/src/services/cloudroom/`.

### Transport (`cloudroom/sandboxes.ts:984-1022`)
- Every request is `POST {websiteUrl}/api/desktop/<path>` with a JSON body. The default path is `sandboxes`, and `action` in the body selects the operation.
- Auth is `Authorization: Basic base64(userId:sandboxToken)` (`:993-997`). Redirects are errors. The timeout is 120 s, or 305 s for `antigravity`.
- Errors come back as `{error?: string, code?: string}` (`:1002-1018`).
  - A 409 whose message matches `/busy/` is treated as a connection error and retried.
  - A 5xx has its status nulled and is retried with backoff.
  - The client acts on these codes:
    - `desktop_signed_out` signs the app out (`:174,1014`).
    - `cloud_paused` makes the cloud paused once two such answers have arrived (`:1016,1036`).
    - `cloud_usage_limit` sets the usage limit (`:1011`).
    - `cloud_queue`, `cloud_region` and `cloud_capacity_reserved` reset the mode (`:1013`).
    - Wait codes are `sandbox_restarting`, `sandbox_restoring`, `sandbox_repairing`, `sandbox_full`, `sandbox_outage` and `cloud_paused`. They show a notice and are retried after at most 60 s (`:172`).
    - Start refusals are the `cloud_*_limit` codes (`:175`).
    - `sandbox_moving` is retried after 5 s (`:1282`).
- `RECHECK_MS = 60_000` (`:79`).

### Website base URL and sign-in
- The website is `CLOUDROOM_WEBSITE_URL`, or `https://www.cloudroom.dev` when unset (`cloudroom/protocol.ts:19,75-87`). It must be a bare origin, either https or `http://127.0.0.1:<port>`. Anything else returns 503 `cloudroom_website_invalid`.
- Sign-in (`cloudroom/account.ts:103-188`):
  1. The app opens `<origin>/desktop?callback&state&challenge[&provider]` in the browser.
  2. The browser returns to a one-shot `127.0.0.1:0/cloudroom/return?code=<64hex>&state`.
  3. The server sends `POST /api/desktop/redeem {code, verifier}`, unauthenticated. The `verifier` is checked against `challenge = sha256(verifier)` hex.
  4. The reply (`handoffSchema`, `:19-23`) is `{account:{id: uuid, email}, connection?:{url, token>=32, gateToken?}, sandboxes?:{token: 64hex}}`, with at least one of `connection` and `sandboxes`.
- The handoff is saved through `configure()` into `cloudroom.json` (`account-auth.ts:126-132`).
- Sandbox mode is on when `sandboxToken && account` are both set (`runtime.ts:352-355`; `protocol.ts:233`).
- Sign-out sends `POST /api/desktop/sign-out` best-effort (`sandboxes.ts:933-938`).
- A manual `POST /api/v1/cloudroom {url, token}` needs no website (`routes.ts:798-805`).

### `sandboxes` actions that drive the sandbox lifecycle
| action | request | response | caller |
|---|---|---|---|
| `mode` | `{}` | `{sandboxes, limited=false, queue:{position,total}\|null, region_blocked=false, capacity:"paid"\|"priority"\|null, plan:string\|null, preload=false}` | `runtime.ts:361` (cached 60 s; on error keeps the last answer, else `true`) |
| `wake` | `{thread, project, repository?, folder?, target?:"vps"\|"cloud", launch?, launcher?, from?, parent?, harnesses, trigger?}` | viewSchema `{thread, state:"new"\|"awake"\|"asleep"\|"archived"\|"deleted"\|"failed", generation, issue\|null, origin?:url, token?, startup?:{source, duration_ms}, vps?}` (`:29-35`) | `runtime.ts:427`. A reply with no `origin` or `token` throws `issue` (`:1294`) |
| `wake` (preload) | the same with `trigger:"sidebar_preload"` | viewSchema, errors ignored | `runtime.ts:593`, only if `mode.preload` |
| `awake` | `{}` | `{sandboxes:[{thread, origin, token}], runs:[{thread, project, title, session:/^cr_/, source, harness?, model?, reasoning?, parent?}], recheck_ms: 1000..3600000}` (`:39-58`) | `connection(wake=false)`, `delivery.ts:104`, `lifecycle.ts:292`. Polled every `recheck_ms`, every 2 s for 90 s after an automation run |
| `lookup` | `{thread}` | viewSchema | `stream.ts:140`, `move()` polling every 5 s for up to 35 min |
| `archive` | `{thread}` | unvalidated | `lifecycle.ts:109,252`, `cloud-sync.ts:548` |
| `restore` | `{thread, session?}` | unvalidated; a busy 409 is retried every 3 s, up to 30 times | `lifecycle.ts:198` |
| `remove` | `{thread}` | must be `{thread, state:"deleted"}` | `cloud-sync.ts:589` |
| `move` / `from_copy` | `{thread}` | viewSchema / unvalidated | `transfers.ts:237,244` |
| `warm` | `{project, trigger, repository?, folder?, moved?, harnesses}` | unvalidated | `status-previews.ts:72` |
| `capabilities` | `{}` | `{capabilities}` | `runtime.ts:378` |
| `secrets` | `{thread}` | `{secrets: string[]\|null, found?}` | `messaging.ts:83,92` |

### `sandboxes` actions for cross-device thread sync
| action | request | response | caller |
|---|---|---|---|
| `threads` | `{since?, pinned_only?}` | `{threads: threadChange[], next, more, recheck_ms=3600000, recheck_offline_ms=600000}` (`:45-52`) | `cloud-sync.ts:210,263`. A 400 marks an older website (`:1605`) |
| `records` | `{thread, session, after, limit:1000}` | `{records: unknown[], more}` | `stream.ts:52-107`, `cloud-sync.ts:506` |
| `label` | `{thread, title?, project_name?, project?, session?, harness?, model?, parent?, moved?, v?:2}` | `{saved}` | `children.ts:147` |
| `local` | `{thread, session}` | `{saved}` | `teleport-local.ts:241` |

### Other `sandboxes` actions and other paths (account features)
- **Usage and billing:**
  - `sandboxes` actions `usage` (`:1402`), `usage_wave` and `thread_credits`.
  - Paths `usage-request`, `invites`, `wrapped` and `active`.
- **Logins:** path `logins` with these actions:
  - `status`, which returns a boolean for each harness plus `github`
  - `get` and `remove` for a named login
  - an upload, `{name, value, chosen?}`, skipped when the digest is unchanged
  - `github`
  - `deepapi`, every 30 min
  - Paths `antigravity` and `codex-accounts` also handle logins.
- **Environment:** path `environment` with actions `get`, `set`, `remove`, `setup`, `addRepo`, `removeRepo`, `githubRepos`, `githubBranches`, `mcp` and `repoSync`. It returns `{variables:[{name,hint}], setup, repos, mcp, repoSync:[{repo,branch,every,on}], ...}`. Called from `routes.ts:372`.
- **Settings:** paths `config` (`upload`, which returns a presigned `{url}` for a gzip PUT, and `push`), `auto-delete` and `vps` (`status`, `code`, `disconnect`, `settings`).
- **Pass-through paths, response not validated:** `automations` (`list`, `update`, `delete`, `archived`, `run`, `tokens`), `org`, `snippets`, `project-shares`, `gpu`, `shares` and `popups`.
- **AI helpers:** `inference` (a grant cached 24 h), `thread-title`, `project-suggest`, `search-rank`, `skill-rank`, `transcribe` and `gitlab`.
- **Telemetry, outside `call()`:** `onboarding` (`status-previews.ts:142`), `events` (`telemetry.ts:402`, production only), `bug-reports` (`bug-reports.ts:34`) and `setup-events`.

### Core to website (`CLOUDROOM_API_URL`, `core/src/session/history.rs:14-116`)
- Auth is Bearer with the Core token, plus `x-cloudroom-store` and `x-cloudroom-instance` headers. Redirects are not followed. The timeout is 30 s, or 70 s for `post_waking`.
- Core will not start without `CLOUDROOM_API_URL` or `CLOUDROOM_LOCAL_HISTORY=1` (`core/src/config.rs:246-268`).
- `core/docs/setup.md:76` says "Any server that answers the same five calls can stand in for it; `tests/fake_api.py` is a minimal one". That file is 121 lines and has `do_GET`, `do_POST` and `do_PUT` handlers (`core/tests/fake_api.py:89-95`).
- The calls and what local history mode (no API) does with each:
  - `POST uploads`, then a `PUT` gzip to the returned URLs, and `GET records`: history. Local mode keeps the journal only.
  - `POST report`: feedback. Local mode gives 409.
  - `POST diagnostics`: local mode keeps diagnostics in local files.
  - `POST limit`: plan-limit reports. Local mode sends none.
  - `POST automation`: loops. Local mode has none.
  - `POST thread`: continue and own-thread reports. Local mode settles locally.
  - `POST launch` (`thread.rs:552-576`): top-level thread spawn from a thread. Local mode gives 409.
  - `POST child` (`thread.rs:607-611`, `relay.rs:896-916`): a child in its own sandbox. Local mode gives 409 and the hint "Add --shared-sandbox".
  - `POST relay` (`relay.rs:225-382`): tell, stop and archive fall back to `via_app`. Compact and pin give 409.
  - `GET chat` and `GET children`: child output and listing. Local mode degrades.
  - `GET usage`, `POST team`, `POST snippets` and `POST gpu`: local mode errors or does nothing.
- The website calls into Core through inbound handlers: `/v1/drain` before stopping a sandbox, which flushes plan reports and history (`core/src/api/mod.rs:299-325`), and `claude_switched`, `cursor_switched` and `codex_switched` after it writes a login (`:349-360`).

### Mac helper to website (`core/src/helper/net.rs`)
- The website is `connection.websiteUrl`, accepted only if it equals `https://www.cloudroom.dev`, equals `config.website`, or is a loopback origin (`net.rs:14,364-383`).
- `config.website` is taken from the app's `CLOUDROOM_WEBSITE_URL` at helper setup, and only when it starts with `https://` (`core/src/helper/mod.rs:486-490,508`). The helper runs under launchd without the app's environment.
- Calls use Basic auth and a 5 s timeout:
  - `sandboxes {action:"awake"}` lists sandbox Cores for previews and Mac access (`net.rs:575-633`).
  - `previews {}` returns SSH metadata, only when signed in (`:499-515`).
  - `sandboxes {action:"secrets", thread}` (`core/src/helper/jobs.rs:1387-1426`). A failure limits Mac access.
  - `mac-reviews` (`jobs.rs:1575-1586`).
- With no `sandboxToken`, the helper uses only the paired VM Core (`net.rs:550-554`).

### Connect relay (`cloudroom.run`)
- `connect-relay.ts:7-36` sends `POST {CLOUDROOM_CONNECT_URL ?? https://cloudroom.run}/api/register` with Basic `userId:sandboxToken`. It returns `{handle, credential, serverUrl}`.
- The relay worker checks the sign-in against `{WEBSITE_URL}/api/desktop/connect` (`gui/apps/connect/src/worker.ts:342-374`; `gui/apps/connect/wrangler.jsonc:16`).
- It is used by the Connect plugin's "Remote access", which is on by default (`gui/plugins/connect/src/server.ts:35-41`; `phone.ts:76-109`). It serves phone and other-Mac access and is not used by thread execution or previews.

### Hardcoded hosted URLs that do not honor `CLOUDROOM_WEBSITE_URL`
- `HEAD https://www.cloudroom.dev`, a reachability check (`setup-telemetry.ts:286`).
- The inference base URL (`provider-cloudroom-agent/src/host.ts:62`).
- The update check `/download/latest` (`gui/apps/app/src/hooks/useDesktopUpdateInfo.ts:36`).
- The changelog (`changelog-preview.ts:8-9`).
- Billing, upgrade and download links in the app UI (`upgrade-prompt.ts:45`, `AccountOverview.tsx:25,29`).

## Q9 (follow-up): The hosted service, observed (P0a, 2026-12-12)

Sources: `~/cloudroom-recordings/desktop.jsonl` (570 redacted requests, 13:43-14:44 UTC, outside the repo) and `~/cloudroom-recordings/sandbox-inspection.txt`.
One hosted thread (`homelab-factory`, Claude Code) was driven through new, login refresh, sleep, resume, archive, restore and delete.
Every request returned 200.
The leak check found nothing.
The installed app reports `app_version: 200.0.0`.

### Timeline (UTC; local is UTC-5)
| time | event | website call | latency |
|---|---|---|---|
| 13:44:52 | app start, signed in | `mode`, `capabilities`, `threads`, `warm` (`trigger: app_activity`), `logins` uploads | 0.1-0.3 s |
| 13:46:57 | composer opened | `warm {project, trigger: "composer", repository, folder, harnesses}` returns `{warming: true}` | 0.1 s |
| 13:47:24 | new thread | `wake {thread, project, repository, folder, launch: "app", harness, harnesses}` | 6.1 s, `startup.source: "image"`, 5.6 s boot |
| 13:47:31 | title | `label {v:2, title, project_name, project, session, harness, model, parent}`, then `label {v:2, title}` | 0.15 s |
| 13:47:45 | first send | `secrets {thread, v:2}` | 0.2 s |
| 13:53:58-13:54:41 | Claude re-login | `logins {action: "remove", name: "claude"}`, then upload `{name: "claude", value}` | |
| ~13:57 | sandbox slept | the thread drops out of `awake`; the app sends `label {thread, v:2, session}` | |
| 14:43:16 | thread opened after the wait | `records {thread, session, after: 629, limit: 1000}`, then `wake {..., trigger: "thread_view"}` | 7.2 s, `startup.source: "resume"`, generation 1 to 2 |
| 14:43:46 | archive | `archive {thread}` returns `{thread, state: "archived", generation, issue}` | 12.3 s |
| 14:44:01 | restore | `restore {thread, session}` returns `state: "asleep"` | 0.5 s |
| 14:44:14 | delete | `remove {thread}` returns `state: "deleted"` | 5.0 s |
| 14:44:38 | sign-out | `POST /api/desktop/sign-out` with no body returns `{ok: true}` | |

### Contract, confirmed against Q8
- The shapes in the Q8 tables match.
  These fields were not in Q8:
  - The `wake` reply also carries `reach: {keys, environment, allow_mac}` and `startup.id` (an empty string).
  - The `secrets` reply is `{secrets: null, keys: null, allow_mac: true, found: true, environment: null}`, and the request carries `v: 2`.
  - A `wake` sent from the app carries `launch: "app"` and `harness`. A wake on opening a thread carries `trigger: "thread_view"`.
- `mode` returned `{sandboxes: true, limited: false, queue: null, capacity: null, region_blocked: false, plan: "free", preload: false}`. With `preload: false`, no `sidebar_preload` wakes were sent.
- `capabilities` returned `{capabilities: null}`.
- `awake` returned only the sandboxes that are running: `[]` before the wake, one entry while awake, `[]` again after the sleep, and `runs: []` throughout.
  The app polled it about every 30 s.
  It polled `mode`, `warm` and `capabilities` about once a minute.
- The `origin` is a per-sandbox hostname, `https://<20 hex>.s3.cloudroom-sandbox.com`.
  It was the same before and after the sleep.
  This matches design decision 3's `*.sandbox.example.com` scheme.
- `generation` went up by one on resume, not on sleep.
- `restore` lands in `asleep`, and the next wake starts the sandbox.
- `remove` and `archive` are slow (5 s and 12 s), so the website does the teardown or snapshot synchronously.
- `threads` and `records` were used, because the hosted website supports cross-device sync (`followsThreads`, `sandboxes.ts:1598-1612`).
  The app treats a 400 on `threads` as an older website: it then skips `records`, thread listing and earlier-session loading (`stream.ts:51`, `cloud-sync.ts:191`).
  So a stand-in can return 400 for `threads` and leave `records` unimplemented.
- `vps {action: "status"}` returned `{connected: false, state: null, name: null, useForCloud: true, fallback: true, health: null, busy: null, critical: null}`.
- Logins:
  - `status` returns a boolean per harness (`claude`, `codex`, `pi`, `opencode`, `hermes`, `devin`, `antigravity`, `kimi`, `agent-zero`, `openclaw`, `github`, `cursor`, `environment`, `mcp`).
  - The app uploaded `{name, value}` for `claude`, `codex`, `hermes` and `pi` at sign-in, and again for `claude` after the re-login.
  - `get {name: "claude"}` returns `{value}` and was polled about once a minute (59 times).
    The website stores login values and hands them back to the app.
  - A re-login sends `remove` before the new upload.
  - The re-login did not wake or extend the sleeping sandbox.
- Sleep: the last reply was at 13:50:51, and the sandbox was gone from `awake` by 13:57:24, about 6.5 min later.
  The `records` read on resume showed `state: "suspended"`, with the reason `"Claude: service stopped owned harness (exit code 0 ...)"`.
  The hosted idle timeout is minutes, not the 30 min assumed in design decision 8.
- Telemetry (`events`, `active`, `setup-events`, `popups`, `leaderboard`, `referrals`) and account features (`automations`, `environment`, `org`, `project-shares`, `gitlab`, `antigravity`, `codex-accounts`, `config`, `auto-delete`, `thread-title`, `skill-rank`, `uncensored`) were all called.
  They are covered by the design decision 4 stubs.
  `uncensored` and `leaderboard` were not in Q8.

### Inside the hosted sandbox
- **Isolation:**
  - Each thread is a **full KVM virtual machine**, not a container.
    It has its own kernel (`6.1.155+`), `/sbin/init` (systemd) as PID 1, a virtio disk (`/dev/vda`), and no DMI product name.
    The `ACPI:Ged` interrupts suggest Firecracker or Cloud Hypervisor; this is an inference.
  - Size on the free plan: 4 vCPUs, 8 GB RAM, no swap, a 32 GB root disk.
  - No Docker socket, and no Docker inside.
- **OS and Core:**
  - Debian 12, Core `0.1.157 (194cf383a2d6)`.
    This repo is at Core `0.1.126` (`d87487dc`), so the hosted service runs 31 Core releases ahead of the public source.
  - Core listens on **`0.0.0.0:9840` over plain HTTP**, with `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP` set.
    TLS ends outside the VM, at the `*.cloudroom-sandbox.com` edge.
    This answers the "Core's listen address" risk in favor of the Caddy plan.
  - `/run/cloudroom-supervisor.pid` exists, and no systemd unit is named `cloud*`.
    `sandbox-start.sh` (4486 bytes, from the image build) is the likely starter.
- **Config:**
  - `/etc/cloudroom/image.env` is part of the image (Dec 11 23:02).
    Its keys are `CLOUDROOM_LISTEN`, `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP`, `CLOUDROOM_ACCOUNT_HOME`, `CLOUDROOM_STATE_DIR`, and `CLOUDROOM_{CODEX,PI}_{BINARY,HOME,MODEL}` plus `CLOUDROOM_PI_PROVIDER`.
  - `/etc/cloudroom/core.env` is written per sandbox at boot (13:47).
    Its keys are `CLOUDROOM_TOKEN`, `CLOUDROOM_STORE`, `CLOUDROOM_INSTANCE` and `CLOUDROOM_API_URL`.
    Hosted Core sends its history to the website, not `CLOUDROOM_LOCAL_HISTORY`.
  - `/etc/cloudroom/storage.json` (owned by `cloudroom`, mode 0600, written at boot) has the keys `agent_uid`, `agent_gid`, `cache_dir`, `cgroup_root`, `agent_sudo`, `warning_bytes`, `pause_bytes` and `resume_bytes`.
  - The agent's cgroup is `/cloudroom/agents/agent-1184-2`.
    `cgroup_root` is therefore set: this is VM mode, not the container mode.
- **Files pushed at boot:**
  - These files in `/usr/local/lib/cloudroom/` were all stamped 13:47, the wake time:
    - `harness-updates.sh`, `mcp-servers.py`, `mcp-npmrc`, `git-email.gitconfig`, `setup-files.sha256`
    - `antigravity.sh`
    - the `*-fix.sh` scripts (`brotli`, `chromium`, `chromium-policy`, `ffmpeg`, `hermes`)
  - The website pushes setup files on every wake, with a checksum manifest.
  - The baked image holds the `cloudroom` binary, `sandbox-start.sh`, the harness trees (`agents`, `cursor`, `kimi`, `pi`, `fx`, `antigravity`), `browser-harness`, `cua-driver`, `shared-skills`, `base-tools.txt` and `commit`.
- **Users:** `cloudroom-agent` (uid 1000) runs agents, and `cloudroom` (uid 999) runs the service.
- **Logins** land in `/home/cloudroom-agent`: `.claude/`, `.claude.json`, `.codex/`, `.config/`, `.gemini/`, `.hermes/`, `.pi/` and others.
  `.claude/` and `.claude.json` were written at 13:48, a minute after boot.
  That fits a login injection after Core is up.
- **Not captured:** the user process tree (the `ps` output was cut off by kernel threads) and `findmnt`.

## Re-verification against upstream v200 / Core 0.1.157 (2026-12-12)
The repo was fast-forwarded from `d87487dc` (GUI v169, Core 0.1.126) to `6ab7156e` (GUI v200, Core 0.1.157).
File:line references above point at the old tree; `plan.md` carries the current ones.
- Unchanged: `core/install/sandbox-start.sh`, `core/src/config.rs`, `core/docs/setup.md`, the `storage.json` policy, the Core login routes, `viewSchema`, `awakeSchema`, the `mode` reply, `capabilities`, `wake`, the `threads` 400 fallback, the Mac login uploads, the helper's website check and awake poll, and `handoffSchema`.
- Moved: `core/integrations/bb/client.ts` is now `core/integrations/client/client.ts`; the app re-exports it from `gui/apps/server/src/services/cloudroom/client.ts`.
- New in Core: `POST /v1/drain?archive=true` ends unstarted first prompts before an archive; `/etc/cloudroom/vps` makes disk notices name a shared host disk.
- New in the app: `secrets` may send `v: 2` and falls back on a 400; the logins upload may carry `chosen`, `accountMode`, `envId` and `thread`.
- New in `gui/apps/vps/src/docker.ts`: the create/remove race fix (#2429), a disk check before pulls (#3826), and the note that an unpacked sandbox image takes about 9.4 GB.
- Image `0.1.157-b1e4ef1` has digest `sha256:1c88547b7a18a3abf9e5ea0a36ff1a99ea795ee535c041099378aac209da8fb4`, amd64, `Cmd ["sleep","infinity"]`, no entrypoint, like 0.1.126.
- The P0a recordings were made with app v200 against Core 0.1.157, so the stub shapes in Q9 already match this version.
