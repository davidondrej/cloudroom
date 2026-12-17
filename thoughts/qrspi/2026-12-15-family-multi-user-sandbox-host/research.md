# Research Findings

Paths are relative to the repo root.
`SH` = `gui/apps/sandbox-host`.
`S` = `gui/apps/server/src/services/cloudroom/sandboxes.ts`.

## Q1: How does sandbox-host authenticate requests and identify accounts today?

### Findings
- One account per host.
  `Account = {id, email, sandboxToken}` (`SH/src/auth.ts:13`), documented as "The one account this host serves" (`auth.ts:12`).
  `Host` holds a single `account` (`SH/src/context.ts:8-15`).
- Account storage: `${dataDir}/account.json` holds `{id, sandboxToken}` (`auth.ts:15,19-27`).
  It is created on first start with a random UUID and 32 random bytes as hex.
  `email` is not stored there, it always comes from `config.email`.
  `loadAccount` is called once, in `startServer` (`SH/src/server.ts:139`).
- Request auth for `/api/desktop/*` (`server.ts:66-110`):
  - `/desktop` is routed before any auth (:66-68).
  - Non-POST under `/api/desktop/` returns 404 (:69-71).
  - `redeem` is unauthenticated (:73-79).
  - Everything else needs `Authorization: Basic base64(<account.id>:<token>)` (`auth.ts:44-57`).
    The check compares SHA-256 digests with `timingSafeEqual` against `${account.id}:${token}` for each candidate token.
  - Failure returns 401 `"Signed out"` with code `desktop_signed_out` (`server.ts:83-85`).
- Three token kinds:
  - Desktop token `account.sandboxToken`: one per host, rotated on sign-out.
  - Sandbox Core token `SandboxRecord.token`: per thread, 64 hex, created at first wake (`SH/src/sandboxes.ts:310`), written to `core.env` as `CLOUDROOM_TOKEN` (`sandboxes.ts:62-63`), never rotated by sign-out.
  - `config.vm.token`: the single-VM Core's token, accepted additionally on `onboarding` and `previews` (`SH/src/contract/stubs.ts:11`, `server.ts:80-82`) and handed out at redeem (`SH/src/desktop.ts:141`).
- Sign-out: `rotateToken` replaces `account.sandboxToken` in memory and on disk, id unchanged (`auth.ts:30-39`, `desktop.ts:151-154`).
  Because `authorized` reads the live token each request, the old token dies at once.
- Sign-in page `/desktop` (`desktop.ts:90-118`):
  - GET requires `callback` (regex `^http://127.0.0.1:\d{1,5}/cloudroom/return$`, :9), `state` (64 hex) and `challenge` (64 hex PKCE).
  - POST checks one password with `checkPassword(password, config.passwordHash)`.
    A wrong or unset password sleeps 1000 ms then returns 401 (:12,100-103).
  - Success redirects to `callback?code=<code>&state=...`.
- Redeem (`desktop.ts:121-149`):
  - Requires `code` and `verifier`, 64 hex each.
  - Reply: `{account:{id,email}, connection?:{url,token,gateToken?} (only when config.vm), sandboxes:{token}}`.
- `SignInCodes` (`auth.ts:74-101`) is an in-memory map, 5 min TTL, one-shot, challenge checked as `sha256hex(verifier)`.
  Codes are not tied to an account.
- Password: scrypt `N=2^15,r=8,p=1`, format `scrypt$<salt>$<key>` (`auth.ts:59-72`), stored as `passwordHash` in `config.json` (`SH/src/config.ts:15`).
  Set with `node dist/main.js set-password` (`SH/src/main.ts:17-30`).
  An empty hash only warns at startup (`main.ts:49-55`) and refuses sign-in.
- Places that assume the single account: `server.ts:80,83` (id and token check), `desktop.ts:136,147,152`, `server.ts:139`.
  Handlers in `contract/*`, `sandboxes.ts`, `logins.ts` and `lifecycle.ts` never read the account id.
- Proxy auth for `<id>.<sandboxDomain>` origins: sandbox-host adds none.
  `sandboxFor` runs first on every request (`server.ts:146-155`), and a matching sandbox is proxied with the client's `Authorization` header passed through.
  Core checks its own Bearer token (`SH/src/proxy.ts:2`, comment at `server.ts:152`).

### Patterns
- Constant-time digest compare, one-shot codes, scrypt for the password.
- The app only ever sends one Basic credential, `userId:token`, taken from the redeem reply.

## Q2: How does sandbox-host store and key state, and associate a sandbox with an owner or request?

### Findings
- Everything lives under `dataDir`, default `/var/lib/sandbox-host`, overridable by env `DATA_DIR` (`config.ts:42-44`).
- Files:
  - `config.json`: all config.
  - `account.json`: the one account.
  - `logins.key`: 32 random bytes, 0600, created with flag `wx` (`SH/src/logins.ts:78-92`).
  - `logins.json`: `{version:1, values:{<loginName>:{iv,tag,data}}}`, AES-256-GCM with the login name as AAD (`logins.ts:100-124`).
  - `sandboxes/<id>.json`: one `SandboxRecord` per thread.
- Logins are keyed by login name only, from 14 `LOGIN_NAMES` (`logins.ts:16-31`).
  They are global to the host and are applied to every sandbox (`sandboxes.ts:154-158,363-365`).
- `SandboxRecord` fields: `thread, id, token, port, state, generation, issue, lastActive, createdAt` (`SH/src/sandboxes.ts:21-37`).
  There is no owner field.
  `id` is 20 hex chars (`randomBytes(10)`, :309), filename must match `^[a-f0-9]{20}\.json$` (:183-185).
  In-memory index is `Map<thread, record>` (:92,187), `byId(id)` is a linear scan (:252-257).
- Atomic write: tmp file `${path}.<4 random bytes hex>.tmp` at 0600, then `rename`; folder mode 0700 (`SH/src/state.ts:6-11`).
  `readJson` returns null on ENOENT (`state.ts:14-21`).
- Config (`config.ts`):
  - Only env vars are `DATA_DIR` and `NODE_ENV` (:43,116).
  - Defaults (:29-38): `listen 127.0.0.1:8790`, `mode vm`, `driver runc`, `kataRuntime kata`, pinned `image@sha256`, `idleMs 600000`, `memoryBytes 4 GiB`.
  - No default for `publicOrigin`, `email`, optional `vm`.
  - `mode` is `sandboxes` or `vm`.
  - `loadConfig` throws if `config.json` is missing (:47-59).
- Startup (`server.ts:119-145`): `Logins.load`, build `Sandboxes`, `init()` only when `mode === "sandboxes"`, then `loadAccount`, `SignInCodes`, `Lifecycle.start`.
- Request-to-sandbox association:
  - API calls identify the sandbox by `thread` in the body, validated `^[A-Za-z0-9_-]{1,100}$` for logging only (`server.ts:90-96`).
  - Per-thread ops are serialized by `serial(thread, ...)` (`sandboxes.ts:125-137`).
  - Proxy traffic uses the Host header: strip port, lowercase, drop trailing dot, must end in `.${sandboxDomain}`, label `^[a-f0-9]{20}$` resolves via `byId` (`proxy.ts:44-65`).
  - Unknown label under the domain returns 404 (`server.ts:159-161`).
- `origin(record)`: `https://<id>.<sandboxDomain>` when `publicOrigin` is https, else `http://127.0.0.1:<port>` (`sandboxes.ts:212-216`).
  Container name is `room-<id>` (:57-58).
- Tests: `startHost` builds a tmp `dataDir`, writes `config.json` from `DEFAULTS` plus `listen 127.0.0.1:0`, `email owner@example.invalid`, a hashed `PASSWORD`, calls `loadConfig` and `startServer` (`SH/test/helpers.ts:35-74`).
  The account is whatever `loadAccount` created in the temp dir (`test/signin.test.ts:72-76`).
  `desktopCall` sends `basic(host.account.id, token)` (`helpers.ts:80-94`).
  `FakeDriver` implements `Driver` with an in-memory sandbox and a loopback HTTP server standing in for Core (`test/fake-driver.ts`).
  `userId` in test payloads is a client-side field the server does not read.

## Q3: How do lifecycle and driver layers create and size a sandbox?

### Findings
- Create body (`SH/src/driver/docker.ts:316-340`):
  - `Image`, `Cmd ["sleep","infinity"]`, `Env []` (`sandboxes.ts:340`), labels `cloudroom.sandbox=true` and `cloudroom.port=<port>`, `ExposedPorts 9840/tcp`.
  - `HostConfig`: `Init true`, `PortBindings 9840 -> 127.0.0.1:<port>`, `ShmSize 1 GiB` (:25), `Memory opts.memoryBytes`, `OomScoreAdj 500` (:27), `PidsLimit 8192` (:29), `CgroupParent cloudroom.slice` only if Docker cgroup driver is systemd (:31,331), `Runtime` only when set (:332), `RestartPolicy no`.
  - Absent: `NanoCpus`, `CpuCount`, `CpuShares`, `Binds`, `Mounts`, `NetworkMode`, `CapAdd/Drop`, `SecurityOpt`, `ReadonlyRootfs`.
    A grep for `NanoCpus|CpuCount|CpuShares|NetworkMode` in sandbox-host finds nothing.
- No volumes: `/code` and home live in the container's writable layer.
  `drop` deletes with `force=1&v=1` (`docker.ts:437`).
- Sizing:
  - Memory is `config.memoryBytes`, default 4 GiB (`config.ts:37`), one value for all sandboxes.
  - No CPU limit under runc, a sandbox can use all VM CPUs (`SH/deploy/kata.md:91`).
  - Under Kata, `memoryBytes` is added to Kata `default_memory` (`kata.md:88-89`), vCPUs come from `default_vcpus`, default 1, doc recommends 2 (`kata.md:91-93`).
  - Image pull needs free disk of 1.25 x image size (9.4 GB assumed) plus 10% of disk (`docker.ts:19,261-279`).
- Runtime selection: `config.driver` runc or kata (`config.ts:20,31,108`); `doWake` passes `runtime: config.kataRuntime` only for kata (`sandboxes.ts:337-339`).
  `main.ts:32-36` checks Kata at startup (`/info` runtimes plus `/dev/kvm`, `config.ts:126-143`) and exits if missing.
  A sandbox keeps the runtime it was created with (`kata.md:82-84`).
- Port allocation: host `127.0.0.1` ports 20000-29999 (`docker.ts:21`).
  `freePort` skips avoided ports, ports in container labels (stopped included), and ports failing a listen probe (:361-372).
  Creates are serialized through a promise chain (:57-58,312,356).
  `start` retries 3 times on "port is already allocated" by dropping and re-creating (:374-417).
- Wake (`sandboxes.ts:260-393`):
  - Concurrent wakes for one thread share a promise (:260-268).
  - Image gate: pull in progress beyond 2 s gives 503 `sandbox_restarting`, failed pull gives 503 `sandbox_outage` (:285-303).
  - New record gets random `id` and `token`, saved before create (:304-320).
  - Fast path if awake, running and `/v1/ready` 200 (:322-330).
  - Slow path: create, start, `configure` (writes `core.env`, `storage.json`, `/etc/cloudroom/vps`, :396-430) if new or `core.env` missing, remove supervisor pidfile if not running, run `/usr/local/lib/cloudroom/sandbox-start.sh` as root detached, `waitReady` polling every 500 ms up to 90 s, apply stored logins, set `awake`, `generation+=1`.
  - Failures map to 503 `sandbox_outage` (:355-360,376-392).
  - `wake` is refused with 503 `sandbox_outage` "Sandboxes are off" when `mode !== "sandboxes"` (`SH/src/contract/sandboxes.ts:75-77`).
- Idle sleep (`SH/src/lifecycle.ts`):
  - `idleMs` default 10 min, min 60 s outside tests (`config.ts:36,114-119`).
  - Sweep every 60 s (:12), only started when `publicOrigin` is https (:33-37).
  - `sleep` POSTs `/v1/drain` with `{hold:true}` to Core (12 s timeout), then `docker stop` (`lifecycle.ts:85-144`, `docker.ts:419-425`).
    `drained:false` without `force` leaves it awake and retries after `idleMs` (:94-103,70).
    `force` applies after 2 h idle (:16,65).
  - Activity (`proxy.ts:31-37,69-83`): any non-GET/HEAD, any `Upgrade`, GETs not on the exclusion list.
    Not activity: HEAD, `/v1/health|ready|capabilities`, `/v1/sessions/<id>/workspace` GETs, anything under `/v1/previews*` and `/v1/mac/helper*`.
  - `lastActive` is in memory only; `init` resets awake records to start time (`sandboxes.ts:147-152`).
- Archive stops with force and `state=archived`; restore moves archived to asleep; remove force-deletes container and record (`lifecycle.ts:147-184`).
  Unknown threads reply `archived` / `deleted` without error.
- Capacity: sandbox-host emits only `sandbox_restarting` and `sandbox_outage`.
  `sandbox_full` is not emitted anywhere in sandbox-host; the app recognizes it as transient (`S:195-196`).
  `mode` reports `limited:false, queue:null, capacity:null`; `usage` returns fixed placeholders such as `threads_left:1000` (`contract/sandboxes.ts:21-51`).
  No limit on simultaneously awake sandboxes exists in code or config; `awakeRecords()` is only a filter (`sandboxes.ts:241-245`).
  Bounds are the 10,000 ports, host memory and disk.

## Q4: What does the app send for `/api/desktop/config`, what does sandbox-host answer, and how does Core consume such files?

### Findings
- Collected by the app (`S`):
  - `SKILL_ROOTS` under `$HOME`: `.agents/skills`, `.claude/skills`, `.codex/skills`, `.pi/agent/skills`, `.cloudroom/skills` (:201).
  - `SYNCED_SKILLS` `.claude/skills/synced` for org skills (:204).
  - `INSTRUCTION_FILES`: `.claude/CLAUDE.md`, `.codex/AGENTS.md`, `.pi/agent/AGENTS.md`, `.config/opencode/AGENTS.md` (:205).
  - A skill is a folder with `SKILL.md`; `macSkills` merges same-named skills across roots (:917-958).
  - `configFiles` walks with `realpath`, drops symlinks leaving the root, skips `.git`, `node_modules`, `.DS_Store`, venv and cache dirs, and non-ustar paths (:211-212,966-984,1027-1071).
  - `packConfigTar` runs `tar -c -h --no-recursion --format ustar -C $HOME --null -T -`, `--hard-dereference` only on linux, 60 s timeout (:1109-1123).
    `flattenSyncedSkills` rewrites ustar headers so `synced/<acct>/<skill>` becomes `.claude/skills/<skill>` (:988-1025).
- Flow `uploadConfig` (`S:2746-2890`):
  - Rate limit 60 s (`RECHECK_MS`, :87) unless forced or claimed.
  - Ownership: `configOwner` set and different from the current account means silent return unless `claim` (:2750-2753).
  - Limits: 45 MiB gzipped (:206), 179 MiB raw (:208); largest skills dropped first, fallback to instructions only.
  - Empty set and not forced: no upload (:2812-2817).
  - Digest `contentDigest` skips mtime and checksum fields; unchanged digest means nothing is sent (:459-467,2852-2857).
- Requests (`call`, `S:1267-1312`): `POST ${website}/api/desktop/config`, Basic `userId:token`, `redirect:"error"`, 120 s timeout.
  - upload body `{"action":"upload","computer"?:{id,name},"claim"?:true}` (:2858).
    A 400 with `me && !claim` retries once with `{"action":"upload"}` (:2859-2865).
  - Reply schema `configUploadReplySchema` (:799-802): `{skipped:true, owner:{id,name}}` or `{url, owner?}`.
  - `skipped` sets `configOwner`, no PUT (:2867-2871).
  - PUT to `reply.url`: `Content-Type: application/gzip`, `x-upsert: true`, no Authorization header, `redirect:"error"` (:2872).
    Non-OK throws "Your skills could not be copied to cloud sandboxes (HTTP n)".
  - push body `{"action":"push"}`, reply not schema-checked (:2886).
    Failure throws "Your skills were saved, but awake sandboxes could not get them yet".
    The code comment says awake sandboxes get it now and sleeping ones apply it on wake (:2885).
    The hosted handler is not in this repo, so which sandboxes it reaches and through which Core route is not visible.
- Triggers: `AccountAuth.uploadMacConfig` (`account-auth.ts:193-203`) runs at delivery start, every 1500 ms timer (`delivery.ts:114-125`, cheap due to the 60 s limit and digest), `beforeWake` (`account-auth.ts:71-75`), `status-previews.ts:68`, `commands.ts:94`.
  Forced: `syncSkillNow` 2 s debounce (`account-auth.ts:207-232`), settings routes (`routes.ts:716-742`), `setup-bundle.ts:543`.
  Failures are logged with `warn`.
- 404 handling: none specific.
  `call` turns non-OK into `CloudroomError` (status null for 5xx), message from `value.error` (`S:1289-1309`).
  Only a 400 on upload has the legacy retry.
- Tests: `gui/apps/server/test/services/cloudroom-sandboxes.test.ts:2043-2272` cover ownership skip, legacy 400 fallback, and org skill flattening, with the PUT body validated by `tar -tzf`.
- sandbox-host today: `server.ts:110` falls through to `HttpError(404, "Not supported by sandbox-host", "not_supported")`.
  `contract/stubs.ts:15-105` has no `config` key, so `upload` and `push` both get that 404 after auth.
- Core side:
  - No Core HTTP route writes skills, CLAUDE.md or AGENTS.md or imports a config tarball (`core/src/api/mod.rs:28-126`).
  - `/v1/sync` is a device-paired per-file scan/apply protocol (`core/src/sync/mod.rs`, routes `api/mod.rs:63-68`).
    `tree()` maps ids to roots under `account_home`: `skills-shared`, `skills-codex`, `skills-pi`, `extensions-pi`, `skills-claude`, `skills-cursor`, `rules-cursor`, `settings-*`, `mcp-*` (`sync/mod.rs:139-190`).
    No root exists for CLAUDE.md or AGENTS.md.
    `check_in` pins one `device`, another gets 409; a non-empty `repositories` returns 410.
  - `core/src/runtime/claude_skills.rs` only reads: user origin `<profile home>/skills`, project origin `.claude/skills` up to the first `.git` (:29-47,129-203).
  - `core/src/workspace/files.rs:217-270` `late_instructions` and `claude_instructions` read project-folder `AGENTS.md` / `CLAUDE.md` for a hint; they do not read `~/.claude/CLAUDE.md`.
- Precedent for host-to-sandbox writes:
  - `driver.writeFiles` (base64 chunks via `docker exec` as root, then `chown`, `chmod`, `mv`) and `exec` as `root` or `cloudroom-agent` (`docker.ts:466-554`).
    Only current user is `configure()` (`sandboxes.ts:396-430`).
  - Logins use Core HTTP at `127.0.0.1:<port>` with the sandbox Bearer token (`SH/src/logins.ts:203-267`): Claude `/v1/accounts/claude/token|key` then `/switched`, Codex `/v1/accounts/codex/import` then `/switched`, Pi `/v1/accounts/pi/import`.
    Applied on wake (awaited), on `init` for awake records, and on an uploaded changed login.
    `APPLIED_LOGINS` is claude, codex, pi only (`logins.ts:176`).
  - `handleLogins` actions: `status`, `get`, `github`, `deepapi`, `remove`, default upload (`SH/src/contract/logins.ts:6-38`).

## Q5: How do `CLOUDROOM_WEBSITE_URL`, redeem, org actions and Windows paths behave?

### Findings
- `CLOUDROOM_WEBSITE_URL` (`gui/apps/server/src/services/cloudroom/protocol.ts`):
  - Default `HOSTED_WEBSITE = https://www.cloudroom.dev` (:24).
  - `configuredWebsite()` reads `process.env`, trims, strips one trailing `/`, must be https or `http://127.0.0.1:<port>`, else 503 `cloudroom_website_invalid` (:81-91).
  - `trustedWebsite` is hosted, loopback, or equal to the configured value (:93-96); `websiteSchema` guards the saved `websiteUrl` (:111,116).
  - Other readers: `gui/plugins/automations/src/templates-catalog.ts:37-51` (invalid falls back silently), `core/src/helper/mod.rs:509-513` and `core/src/preview/client.py:3125-3127` (https only; launchd starts the helper without the app's environment).
  - Other ways to set it: `signIn({websiteUrl})` (`account.ts:106-107`, CLI `--website-url` `gui/apps/cli/src/commands/cloudroom.ts:482-483`).
    The saved `websiteUrl` in `~/.gui-cloudroom/cloudroom.json` wins on later calls (`protocol.ts:252,257`), so the env var "applies only to a new sign-in" (`SH/deploy/README.md:163`).
    No settings UI field exists: `CloudroomAccountSettings.tsx:35,98` calls `signIn()` with no arguments, `SelfHostedCoreForm.tsx:17-18` takes a Core URL and token.
  - Whether `env.json` entries reach the `process.env` that `configuredWebsite()` reads was not traced.
- Sign-in (`account.ts:103-188`): validates origin, generates `state`/`verifier`/`challenge`, starts a loopback listener on `127.0.0.1:0`, opens `${origin}/desktop?callback&state&challenge`.
  Callback accepts GET only, URL up to 512 chars, `state` compared with `timingSafeEqual` (:123-129).
  Redeem `POST /api/desktop/redeem {code, verifier}`, 15 s timeout, body up to 16 KiB (:132-149).
  `handoffSchema` (:19-23): `account {id: uuid, email}`, `connection? {url, token min 32, gateToken?}`, `sandboxes? {token: 64 hex}`, at least one of the two.
- One saved account: `accountSchema` is `{id, email}` only, no name, org or role (`protocol.ts:104`, `savedConnectionSchema` :112-123).
  Display is the email only (`CloudroomAccountSettings.tsx:81,92`, `SettingsAccountMenu.tsx:92`).
  `configure` replaces the account and stamps bindings for the previous one (`account-auth.ts:101-140`); a new core is refused while bindings from another account exist (:102-105).
  `account-switches.ts` is unrelated, it tracks agent login switches.
  `disconnect` calls `revokeDesktopToken` -> `POST /api/desktop/sign-out` (`S:1203-1208`, `account-auth.ts:154-178`).
- Org (`S`):
  - `orgMember()` (:2387-2401): `call({action:"member"}, "org")` parsed as `{member:boolean}`; cached 15 min if true, 60 min if false; on error returns the cached value or null.
  - `snippets team` returns `{org:null, items:[]}` locally when not a member (:2290-2295).
  - `org-plugin.ts` checks every 60 s and enables the built-in `organization` plugin for members (`org-plugin.ts:6-27`, started `start-server.ts:415`).
  - Organization plugin actions: `state, list, view, takeover, release, check, share, accept, decline, settings` (`gui/plugins/organization/server.ts`).
    `stateSchema` has `org {name, role admin|member, repos, instructions, repo_rules, ...}`, `settingsSchema` has `members[{email, role, joined, payer}]`, `inviteLink`, `seats` (`organization/contract.ts:7-46`).
  - Shared-projects plugin is on by default and polls `project-shares` every 30 s or more (`gui/plugins/shared-projects/server.ts:5-8,66`).
- sandbox-host stubs (`SH/src/contract/stubs.ts`):
  - `org {member:false}` (:34), `snippets {snippets:[]}` (:35), `invites {invites:[]}` (:36), `project-shares` empty with `recheck_ms 1800000` (:69-77), `thread-access {level:"full"}` (:94).
  - `onboarding` echoes milestones, authenticated with the VM token (:52-56,11).
  - Full list also covers environment, automations, vps, auto-delete, events, setup-events, active, bug-reports, popups, projects, leaderboard, referrals, gitlab, antigravity, codex-accounts, thread-title, skill-rank, uncensored, previews, mac-reviews.
- Windows:
  - Desktop is Electron; the server is spawned with `env: {...process.env, ...}` (`gui/apps/desktop/src/main.ts:2669-2680`, `app-process.ts:218-228,444`).
    A Windows user or system variable set before launch reaches it.
    No Windows-specific env reader exists; `ensurePackagedUserShellPath` skips Windows (`desktop-shell-path.ts:202-210`).
  - `ghHostsPath` Windows branch `%APPDATA%\GitHub CLI\hosts.yml` (`S:776-781`).
  - `readMacVariables` on win32 uses `process.env` filtered to names matching `KEY|TOKEN|SECRET`, excluding `BB_`, `ROOM_`, `CLOUDROOM_`, `ELECTRON_` (`S:875-912`).
  - `windowsCommand` unwraps `cmd /c` and drops servers with drive paths, UNC, `~\`, `%VAR%` (`S:1143-1159`).
  - `deepapiFiles` writes `env.ps1`; `syncDeepapiCli` installs `deepapi.ps1` and `deepapi.cmd` (`S:94-132`).
  - Config sync paths are forward-slash `join` under `homedir()` with no per-OS variation (`S:201,917-950`); `tarCommand()` from `@cloudroom/process-utils` is used (`S:1109`), its Windows resolution was not opened (`apps/desktop/scripts/prepare-runtimes.mjs:85` references `System32\tar.exe`).
  - Docs: `gui/docs/configuration.md:67-73` gives precedence (flags, saved `config.json`/`env.json`/`client.json`, ambient env, defaults) and no per-OS env instructions or mention of `CLOUDROOM_WEBSITE_URL`.
    The only per-OS instruction for the variable is `launchctl setenv` for macOS (`SH/deploy/README.md:147-183`).

## Q6: What networking and egress assumptions do sandboxes make today?

### Findings
- Docker network: no `NetworkMode` or `NetworkingConfig`, and no calls to Docker `/networks` (`docker.ts:316-335`).
  Every sandbox joins the default `bridge`.
  No `icc` setting, custom network, or network policy exists anywhere in the repo.
  Container-to-container, container-to-host and container-to-LAN reachability is whatever Docker defaults give; no doc or code states a policy.
- Port publishing is the only network config: `127.0.0.1:<20000-29999>:9840` (`docker.ts:325`).
  Core listens on `0.0.0.0:9840` in the container with `CLOUDROOM_ALLOW_NON_LOOPBACK_HTTP=1` (`sandboxes.ts:69-70`, `SH/docs/image.md:40`).
  sandbox-host reaches Core only through loopback ports (`lifecycle.ts:119`, `sandboxes.ts:445`, `proxy.ts:134,173`).
- Kata: same create body with `Runtime`; `kata.md` gives no networking configuration (`kata.md:86-96`).
- No iptables, nftables or egress configuration in sandbox-host or its deploy files.
  The only iptables use in the repo is `core/install/update.py:173-181`, a temporary REJECT on Core's API port during Core replacement.
  The only firewall line in deploy docs: `ufw allow from <CADDY_IP> to any port 8790 proto tcp` (`deploy/README.md:86`).
- sandbox-host serves plain HTTP on `config.listen` (default `127.0.0.1:8790`, README uses `0.0.0.0:8790`, `README.md:46`); Caddy on another host terminates TLS (`README.md:4`).
  - `deploy/Caddyfile.snippet:2-15`: one site for `sandbox.example.com, *.sandbox.example.com`, DNS-challenge TLS, `@outside not remote_ip <LAN_CIDR> <VPN_CIDR>` answered 403, `reverse_proxy <VM_IP>:8790` with Host preserved, `flush_interval -1`, `read_timeout 0`.
  - DNS: apex and wildcard point to the Caddy host's LAN address in LAN/VPN DNS only, no public A record (`README.md:5,133-145`).
  - The README says "VPN", not Tailscale.
  - `core/docs/setup.md:161,172-179` covers Tailscale for a single-VM Core only (`tailscale serve --bg 9840`, never `funnel`).
  - `sandbox-host.service:7-21`: user `sandbox-host`, `docker` group, `NoNewPrivileges`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/sandbox-host`, no network directives.
- Proxy routing (`proxy.ts`, `server.ts:188-204`):
  - Plain requests stream unbuffered, socket timeouts 0, Host rewritten to `127.0.0.1:<port>`, 502 on upstream error, 410 "The sandbox is asleep." for non-awake (`proxy.ts:122-153`).
  - Upgrades replay the raw headers over a TCP pipe (`proxy.ts:163-212`); non-sandbox upgrades are destroyed.
  - `server.requestTimeout=0`, `headersTimeout=60000`.
- Mac helper and previews:
  - Helper keeps `CLOUDROOM_WEBSITE_URL` only if it starts with `https://` (`core/src/helper/mod.rs:509-513`); `client.py:663-668` accepts the default, `config.website`, or loopback.
  - The helper POSTs `<website>/api/desktop/sandboxes {"action":"awake"}` with Basic auth and uses the returned `origin` and `token` as-is (`client.py:807-834`); it builds no hostnames.
  - `Core` requires https (or loopback http), sends `Authorization: Bearer` and `X-Cloudroom-Token` (`client.py:671-692`).
  - Tunnel: raw TCP + TLS to the origin hostname on 443, `GET /v1/previews/<port>/tunnel?device=<id>` with `Upgrade: websocket` (`client.py:1104-1111`).
    The name is resolved by the Mac's own DNS.
  - Mac setup (`README.md:147-177`): `launchctl setenv CLOUDROOM_WEBSITE_URL ...`, quit and reopen; an already signed-in app keeps the saved `websiteUrl` until sign-out and sign-in; check `~/.gui-cloudroom/cloudroom-preview/config.json`.

## Q7: What storage and mount facilities exist for giving a sandbox access to host directories?

### Findings
- No host-directory mount facility exists.
  `docker.ts` sets no `Binds`, `Mounts`, `Volumes` or `Tmpfs`; `sandbox-start.sh` has no extra-mount handling; `core/src/runtime/linux.rs` has no namespace, mount or chroot code.
  The only mount operation is the `/tmp` bind inside `unshare` (`core/install/sandbox-start.sh:15-20`).
- `/code` rules in Core:
  - Root is `/code` when a storage policy exists, else `<state_dir>/code` (`core/src/workspace/mod.rs:38-48`).
  - `check_filesystem` walks ancestors and requires the nearest existing one to be a non-symlink with the same `st_dev` as `config.repository` (`mod.rs:66-86`).
    A nested mount on another device fails it.
    No filesystem-type or read-only check exists in `mod.rs`.
  - One top-level `/code/<a>` symlink to a same-device directory directly under the root is tolerated (`mod.rs:92-106`).
  - `Policy::check_filesystems` compares `dev()` of `repository`, `state_dir`, `account_home`, `cache_dir`, `/tmp`, `/code`, each harness home, and `/var/tmp` outside container mode (`core/src/workspace/storage.rs:78-104`).
    Mismatch gives "agent paths must share the monitored filesystem".
  - Docs: `core/docs/storage.md:16,40,72`; thresholds warn at 5 GB, pause below 2 GB, resume above 2.5 GB (`storage.md:5-10`); no quota (`storage.md:3`).
  - Free space uses `statvfs` `f_bavail` (`storage.rs:535-557`); history reserve 32 MiB via `fallocate` (`storage.rs:217-218,564-573`).
  - Policy file and ancestors must not be symlinks, not owned by the agent uid, and not group/world writable (`storage.rs:61-68`).
- Container mode:
  - Detected by `grep -q '"cgroup_root":null' storage.json` on compact JSON (`sandbox-start.sh:34`).
  - Parses only `^CLOUDROOM_[A-Z0-9_]+=` lines from `image.env` then `core.env`, appends `CLOUDROOM_STORAGE_POLICY`, runs Core under `env -i` (`sandbox-start.sh:22-32,63`).
  - Runs Core with `setpriv --reuid=cloudroom --regid=cloudroom --init-groups`; capabilities only outside container mode (`sandbox-start.sh:46-53`).
  - Container mode tags processes with `CLOUDROOM_WORKLOAD` and controls them by signals; processes that clear env or switch user escape (`core/docs/storage.md:44-52`, `linux.rs:181,222-242`).
  - Agents run via `as_agent`: setgroups/setgid/setuid, clears ambient caps and `capset`, refuses uid or gid 0 (`linux.rs:780-825`).
- Image layout (`SH/docs/image.md`): `cloudroom-agent` is 1000:1000, home `/home/cloudroom-agent`; `cloudroom` is an alias with the same ids (:19-23).
  `/etc/cloudroom` is `root:cloudroom-agent` 0750 (changing to `root:root` broke Core with EACCES, :79-82); `core.env` is `root:root` 0600; `storage.json` is `root:root` 0644 with `agent_uid/gid 1000`, `cache_dir /var/lib/cloudroom-cache`, `cgroup_root null`, `agent_sudo true` (:62-71); `/var/lib/cloudroom` and `/code` are `cloudroom-agent` 0700 (:27-34).
  `/`, `/tmp` and `/code` share one overlay device (:95).
- Kata (`SH/deploy/kata.md`): Kata 4.4.0, Rust shim `runtime-rs`, QEMU (:44); install under `/opt/kata` (:45-50); Docker runtime `io.containerd.kata.v2` (:58); override config `/etc/kata-containers/runtime-rs/configuration.toml` with `default_vcpus = 2` (:93).
  `shared_fs` (virtio-fs or 9p) is not mentioned in `kata.md` or any sandbox-host or qrspi doc, and no Kata annotations are used.
  Numeric `default_memory` is not recorded.
  Docker Sandboxes (a different product) use virtiofs passthrough for mounts (`thoughts/qrspi/2026-12-06-docker-sandbox-backend/research.md:247`).
- Host sizing in prior docs:
  - Measured on a 4-core VM: resume about 7 s under Kata vs about 1 s runc; first wake about 10 s vs 2.5 s; 1 vCPU gave 13-16 s (`kata.md:94-96`, `plan.md:1213-1225`).
  - 52 of 52 tests pass under both drivers (`plan.md:1213`).
  - The hosted free-plan sandbox is 4 vCPU, 8 GB RAM, no swap, 32 GB disk (`research.md:477`).
  - No "15.6 GB" figure appears in the prior qrspi directory, no per-sandbox memory measurements, and no concurrent-sandbox recommendation.
  - Image is about 9.5 GB on disk, 2.4 GB download (`image.md:12,110`); runc ready time about 2 s first start, 0.6 s on `docker start` (`image.md:108-109`).

## Q8: What outbound destinations does a sandbox depend on, are proxy variables honored, and what egress-restriction mechanisms exist?

### Findings (codebase)
- HTTP client: reqwest 0.12 with `rustls-tls`, `json`, `system-proxy` (`core/Cargo.toml:19`).
  Only explicit proxy code is `.no_proxy()` in the Mac helper's direct client (`core/src/helper/net.rs:204`).
- Core's own client for a sandbox is the history/store client (`core/src/session/history.rs:46-51`), targeting `CLOUDROOM_API_URL` (https or loopback, no default host, `core/src/config.rs:246-267`).
  Core's environment is `env -i PATH=... CLOUDROOM_*` (`sandbox-start.sh:63`), so proxy variables are normally absent.
  Under systemd, `EnvironmentFile=/etc/cloudroom/core.env` would pass them (`core/install/cloudroom.service:11`); the sandbox-start parser would drop non-`CLOUDROOM_` names (inferred from the regex, not tested).
- Agent children: `env_clear()` (`core/src/runtime/mod.rs:1465`), rebuilt from the user's environment file `state_dir/environment` (:1468-1476) plus `PATH`, `HOME`, `LANG` (:1501-1503) and `linux::agent_env()` extras `BASH_ENV`, `NODE_OPTIONS`, `PYTHONPATH`, `OMP_NUM_THREADS` (`linux.rs:106-127`).
  Proxy variables reach agents only if saved in that file; no code names them.
- Git in RepoSync uses `env_clear` with fixed `PATH`, `HOME`, `LANG`, `GIT_TERMINAL_PROMPT`, `GIT_OPTIONAL_LOCKS` (`core/src/workspace/repo_sync.rs:430-435`); host comes from the repo's `origin` URL.
- No hardcoded inference, telemetry or update-check hosts in `core/src/*.rs`; harness CLIs contact their own vendors.
  Login-URL matching only: `claude.ai`, `claude.com`, `platform.claude.com` (`runtime/claude_login.rs:289-291`), `auth.openai.com` (`runtime/auth.rs:455`), `cursor.com` (`runtime/cursor_auth.rs:318-324`).
- Install and update (`core/install/`): `install.sh` uses apt mirrors (:33-34), `api.github.com` releases (:43), release asset download (:58), `nodejs.org/dist/latest-v24.x` (:67-69).
  `update.py` runs `npm install @anthropic-ai/claude-code-linux-<arch>` or `claude install <ver>` (:205-228).
  None has proxy code; they rely on tool defaults.
  `sandbox-start.sh` downloads nothing.
- Antigravity CLI is downloaded on first use by `/usr/local/lib/cloudroom/antigravity.sh` (`core/src/runtime/antigravity.rs:21-23,384-390`), host not visible in code.
- Sandbox image pull is `ghcr.io/cloudroom-dev/sandbox@sha256:...` by the Docker daemon (`SH/docs/image.md:9`).
  The sandbox image Dockerfile is not in this repo; `SH/Dockerfile` is the sandbox-host service on `node:24-slim`.
- Mac helper: website calls are proxy-aware with periodic client rebuild (`helper/net.rs:116,148-168,228-232`); sandbox tunnel uses a direct client with `.no_proxy()` (`net.rs:194-205`) and raw sockets in Python (`client.py`).
  Sync client reads `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS` and has no proxy handling (`core/src/sync/client.py:64-67,436-437`).
  Core on Linux has no CA-variable handling.
- Not read: `core/docs/harnesses.md:134`, `runtime/claude.rs`, `codex.rs`, `opencode.rs`, `cursor.rs` install commands.

### Findings (external, per web research)
- Docker packet filtering: iptables backend is default.
  DOCKER-USER is processed before Docker's rules and is post-DNAT (https://docs.docker.com/engine/network/firewall-iptables/); its examples are ingress only.
  No rules are created for ipvlan, macvlan or host networking (https://docs.docker.com/engine/network/packet-filtering-firewalls/).
- Docker nftables backend: introduced in 29.0.0, experimental, no DOCKER-USER chain; users add their own table with priority and `--bridge-accept-fwmark` (https://docs.docker.com/engine/network/firewall-nftables/).
- Bridge options: `enable_icc` (default true), `enable_ip_masquerade`, `inhibit_ipv4`; user-defined bridges are isolated from each other (https://docs.docker.com/engine/network/drivers/bridge/).
  Gateway modes `nat`, `routed`, `nat-unprotected`, `isolated` (`isolated` needs `--internal`).
  Containers on an internal network can reach host services bound to the bridge address (https://docs.docker.com/engine/network/port-publishing/).
- Domain allowlisting is not built into Docker or Kata.
  Observed approaches:
  - Anthropic `init-firewall.sh`: iptables + ipset, domains resolved once to IPs, default-DROP (https://raw.githubusercontent.com/anthropics/claude-code/main/.devcontainer/init-firewall.sh).
  - Proxy with SNI peek/splice (Squid, https://wiki.squid-cache.org/Features/SslPeekAndSplice).
  - dnsmasq `--nftset`, filled only on query, with a reported reply-before-update race (https://lists.thekelleys.org.uk/pipermail/dnsmasq-discuss/2022q1/016095.html).
  - Anthropic sandbox-runtime: no network namespace, host-side HTTP and SOCKS5 proxies, `allowedDomains`, `deniedDomains`, resolved-address filtering (https://github.com/anthropic-experimental/sandbox-runtime).
  - Docker sbx: `sbx policy allow|deny network`, presets, global or per sandbox (https://docs.docker.com/ai/sandboxes/network-policies).
  - E2B `allowOut` / `denyOut`, matches Host header on 80 and SNI on 443, runtime update via PUT, whole-set replace (https://docs.e2b.dev/network/internet-access).
  - Daytona `domainAllowList`, `networkAllowList`, `networkBlockAll` (https://www.daytona.io/docs/en/network-limits).
  - Codex cloud presets and Codex CLI `network_proxy` domains (https://learn.chatgpt.com/docs/agent-approvals-security).
  - Copilot coding agent firewall, Bash-tool processes only (GitHub docs).
- Kata networking (https://kata-containers.github.io/kata-containers/design/architecture/networking): default TC-filter between the container veth and a tap; the container netns lives on the host.
  `--net=host`, netns sharing and `--link` are unsupported (https://github.com/kata-containers/kata-containers/blob/main/docs/Limitations.md).
  Whether host FORWARD or DOCKER-USER rules see Kata VM traffic like runc traffic is unsettled in sources found; the only claims are a vendor blog (yes) and a general veth/tc discussion (tc redirect may bypass netfilter).
  No Kata-specific source on Docker `internal` networks, and none on guest-side iptables.
- Claude Code proxy support (https://code.claude.com/docs/en/network-config): `HTTPS_PROXY`, `HTTP_PROXY` and lowercase forms, `NO_PROXY`, no SOCKS, `NODE_EXTRA_CA_CERTS` for CAs.
  Required hosts listed: `api.anthropic.com`, `claude.ai`, `claude.com`, `platform.claude.com`, `sso.claude.com`, `downloads.claude.ai`, `storage.googleapis.com`, `registry.npmjs.org`, `github.com`, `api.github.com`, `raw.githubusercontent.com`, plus optional telemetry (Datadog) and feature-specific hosts.
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` and `DISABLE_TELEMETRY` shrink the list.
- Node: proxy variables are honored only with `NODE_USE_ENV_PROXY=1` or `--use-env-proxy` (`fetch` from v22.21.0 or v24.0.0, `http/https` from v22.21.0 or v24.5.0) (https://nodejs.org/en/learn/http/enterprise-network-configuration).
- Not verified: npm, pip, git and curl proxy variable behavior, Codex CLI required-domain list, Codespaces egress, Squid/Envoy reload semantics, Docker `--internal` primary wording.

## Cross-Cutting Observations
- Single-account assumption is concentrated: `Host.account`, one `account.json`, one Basic credential check, one password hash.
  Sandbox records, logins and the proxy carry no owner or account field.
- Logins are global to the host: one `logins.json` keyed by login name, applied to every awake sandbox on wake, init and upload.
- The only host-to-sandbox write mechanisms are `driver.writeFiles` / `exec` (Docker exec as root or agent) and Core HTTP routes with the sandbox Bearer token.
  Core has no route for CLAUDE.md or AGENTS.md or a config tarball; `/v1/sync` has no root for instruction files.
- Capacity is not bounded in code: no awake limit, a single global `memoryBytes`, no CPU limit under runc, and `sandbox_full` is never emitted.
- Network posture is Docker defaults: default bridge, no egress or inter-container configuration, only loopback publishing.
  Access control sits at Caddy (`remote_ip`) and DNS scoping, not in sandbox-host.
- Core's same-device rule for `/code` and the agent paths, and its container-mode process control, are written for a single overlay filesystem.
- Core strips its environment twice (`sandbox-start.sh:63`, `runtime/mod.rs:1465`), so proxy variables reach agents only through the user environment file.
- The app's `/api/desktop/config` PUT uses a returned URL with no Authorization header; the website-side handler that distributes the tar is not in this repo.
- Windows is handled in the app server (paths, env, PowerShell shims) but nothing documents setting `CLOUDROOM_WEBSITE_URL` on Windows, and the saved `websiteUrl` takes precedence over the env var after the first sign-in.

## Open Areas
- Hosted website behavior for `config push` (which sandboxes, which Core route) is not in this repo.
- Kata `shared_fs` mode, `default_memory`, per-sandbox memory use, total VM RAM, and concurrent sandbox counts are not recorded anywhere read.
- The sandbox image contents and Dockerfile are not in this repo; which hosts it contacts at start is unknown.
- Whether host iptables rules apply to Kata VM traffic needs a test; no primary source found.
- Proxy variable behavior of npm, pip, git, curl and the non-Claude harnesses is unverified.
- Whether `env.json` can feed `CLOUDROOM_WEBSITE_URL` to the server process was not traced; `tarCommand()` on Windows was not opened.
- No Codespaces egress or Codex CLI required-domain information found.
