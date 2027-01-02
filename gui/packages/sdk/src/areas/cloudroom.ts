import type { CreateSdkAreaArgs } from "./common.js";
import type { ReasoningLevel, ServiceTier, TeleportProgress, ThreadListEntry } from "@cloudroom/domain";

export interface CloudroomStorage {
  enabled: boolean;
  level: "normal" | "low_space" | "blocked";
  reason: "disk_capacity" | "measurement_unavailable" | "unprotected_test_mode";
  workspace_available_bytes: number | null;
  history_available_bytes: number | null;
  workspace_total_bytes: number | null;
  history_total_bytes: number | null;
  sampled_at: number | null;
}

/** Mac access levels (ADR 0186). */
export type MacAccessLevel = "off" | "read-only" | "ask" | "full";

/** `undelivered`: messages an idle thread is still sending, while its sandbox wakes; its queue doesn't list them (#4202). */
export type CloudroomThreadStatus = { model: string; reasoning: string; serviceTier?: ServiceTier; error?: string | null; reconnecting?: boolean; reconnectReason?: string; waiting?: string | null; undelivered?: number };
/** A thread's Cloud Credits from the last 7 days, split by what used them (docs/scopes/thread-purpose.md). `credits` is
 *  null when they can't be known yet; `pending`: billed, but the split isn't ready; `partial`: the thread is older than 7 days. */
export type CloudroomThreadCredits = { credits: number | null; pending: boolean; awakeMinutes: number; partial: boolean; rows: { name: string; credits: number; ms: number | null; rest?: true }[] };
/** `room-cli usage`'s website answer (web/lib/data.ts usageAnswer). Null plan: billing is off; null credits: still counting. */
export type CloudroomUsage = { plan: string | null; credits?: number | null; credits_limit?: number; extra_credits?: number; text?: string; history?: unknown };

export interface CloudroomStatus {
  storage?: CloudroomStorage | null;
  ready: boolean;
  account: { id: string; email: string } | null;
  /** True only when the saved connection confirms no signed-in Cloudroom account (#872). */
  signedOut?: boolean;
  /** The website, not the user, ended that sign-in (say, a password reset). */
  signedOutByWebsite?: boolean;
  /** Connected to a core the user hosts, by URL and token, without a Cloudroom account. */
  selfHosted?: boolean;
  projectId: string | null;
  repository: string | null;
  model: string | null;
  error: string | null;
  sync?: { state: "synced" | "syncing" | "offline" | "conflict"; conflicts: number; issue: string | null } | null;
  previews?: { state: "connected" | "offline"; count: number; message: string | null; issue: string | null; explained?: boolean } | null;
  /** Cloud agents may run commands on this computer (ADR 0113); null until first-run setup asks. */
  macAccess?: boolean | null;
  /** How much cloud agents may do on this computer (ADR 0186); null until first-run setup asks. */
  macAccessLevel?: MacAccessLevel | null;
  /** Only older Windows servers send it, as false: hide Mac access for them. Newer servers support every system (#958). */
  macAccessSupported?: boolean;
  /** The levels this computer supports: macOS and Windows have all four, Linux only Off and Full. Missing from older servers. */
  macAccessLevels?: readonly MacAccessLevel[];
  /** The system of the computer whose access this is: the server's, not the viewer's. Missing from older servers. */
  computerOs?: "macos" | "linux" | "windows";
  /** Copy this computer's logins, API keys, and model providers to the VM (ADR 0130); null until first-run setup asks. */
  copyLogins?: boolean | null;
  /** Agent and GitHub CLI logins found on this computer. Claude's is checked through its provider plugin. */
  localLogins?: { codex: boolean; github?: boolean; githubUser?: string | null };
  signingIn: boolean;
  /** The pending desktop sign-in link while waiting for the browser (contains only callback/state/challenge, never verifier). */
  signInUrl?: string | null;
  signInError: string | null;
  /** The account's place in the cloud queue, or a blocked region: new Cloud threads wait. Null when it may start them. */
  cloudQueue?: { position: number; total: number; regionBlocked: boolean } | null;
  /** When the website last answered the check behind `cloudQueue` (ms). Missing from older servers. */
  cloudQueueAt?: number | null;
  /** Non-null when Metal capacity is temporarily reserved for higher plans and this account's tier waits. */
  cloudCapacity?: "paid" | "priority" | null;
  /** Free's Cloud is used up (credits or its 10 threads a month) until `resetsAt`. Missing from older servers. */
  cloudLimit?: { kind: "credits" | "threads"; resetsAt: string | null } | null;
  /** The website's database can't answer (an outage or planned work): Cloud waits and Local works. Missing from older servers. */
  cloudPaused?: boolean;
  /** The account's plan (free, pro, super, ultra) from the website's mode check; null while billing is off or unknown. */
  plan?: string | null;
  /** The plan whose renewal payment failed. Older servers omit this. */
  failedRenewal?: "pro" | "super" | "ultra" | "business" | "subscription" | null;
  /** That plan stays on until then. Null once the account is temporarily on Free. Older servers omit this. */
  graceUntil?: string | null;
  /** The account's Cloud Credits this credit period and when they refill (`resetsAt`, ADR 20261108-142517): Free's sidebar
   *  card, paid plans' meter from 75%. Null while billing is off or in the cloud queue; null credits while metering is stale. */
  planUsage?: { plan: string; credits: number | null; creditsLimit: number; resetsAt?: string | null; extraCredits?: number; extraCreditsTotal?: number; callEligible?: boolean; threadsLeft?: number | null; threadsHourLeft?: number | null } | null;
  /** The built-in agent's models this account can't use without a plan or extra credits, such as `gpt-6.3-astra`. Older servers omit this. */
  lockedModels?: string[];
  /** Thread families burning Cloud Credits fast, by top thread: credits in the last hour, and how many subagents used most
   *  of them (0: the thread itself). The sidebar shows a red line under each while it works (docs/scopes/credit-burn.md). */
  burning?: Record<string, { credits: number; subagents: number }>;
  /** The switch and the daily cap in Settings → General → DeepAPI. Null hides them. `capPercent`: how much of the plan's
   *  monthly credits DeepAPI may use a day, 0 for no cap. Older websites omit it. */
  deepapi?: { enabled: boolean; capPercent?: number } | null;
  /** Set when another computer owns this account's Cloud skills, so this computer can show a one-time notice. */
  skillsOwnedBy?: CloudSkillsSource | null;
}

export interface CloudroomCodexAuth {
  state: "missing" | "waiting" | "connected" | "limited" | "unavailable" | "error" | "expired";
  email: string | null;
  plan: string | null;
  message: string | null;
  login_id: string | null;
  verification_url: string | null;
  user_code: string | null;
  /** Claude and Codex: when Cloudroom started installing the missing CLI for this sign-in, in ms since 1970. */
  installing_since?: number | null;
  /** Claude on Windows: how much of that install is downloaded. */
  install_download?: { done_mb: number; total_mb: number } | null;
}

export interface CloudroomGithubAuth extends CloudroomCodexAuth {
  /** Local `gh` login found on this computer while Cloud has no GitHub login. Nothing is uploaded until `copyMacGithub()`. */
  local_github?: { login: string | null } | null;
}

/** This Mac's Cloudroom Connect address and tunnel credential (ADR 0184). */
export interface CloudroomConnectRegistration {
  handle: string;
  credential: string;
  serverUrl: string;
  accountId: string;
}

/** The GitHub account cloud sandboxes clone and push as. */
export interface CloudroomGithubAccount {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  /** Set when the login reaches only the repos its owner picked: GitHub's page for changing them. */
  reposUrl?: string;
  /** A classic `gh` login without the `workflow` scope: it can't push GitHub Actions workflow changes (#623). */
  missingWorkflowScope?: boolean;
}

/** The single computer whose skills and global instructions sync to Cloud. */
export interface CloudSkillsSource {
  id: string;
  name: string;
}

/** Summary of one named Cloud environment (ADR 20261201-163000). */
export interface CloudEnvironmentSummary {
  id: string;
  name: string;
  githubAccountId: string | null;
  matchOrgs: string[];
  matchRepos: string[];
  inheritSkills: boolean;
  skills: string[];
  variableCount: number;
  repoCount: number;
  mcpCount: number;
  hasSetup: boolean;
}

/** `to`: the teammates who get the key, by email. `add` and `drop`: who gets it now, and who no longer does. */
export type TeamKeyRequest = { op: "save"; name: string; value: string; to: string[] } | { op: "share"; id: string; add: string[]; drop: string[] } | { op: "remove" | "copy"; id: string };

/** One connected GitHub account stored for Cloud environments (tokens never returned). */
export interface CloudGithubAccountSummary {
  id: string;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  mode: "app" | "token";
  reposUrl?: string;
}

/** Every new cloud thread starts with these (synced with the website). Values are never returned; `hint` is the
 *  last 4 characters of long values. */
export interface CloudEnvironment {
  variables: { name: string; hint: string }[];
  setup: string;
  /** `owner/name` GitHub repos every sandbox clones into /repos/<owner>/<name>. */
  repos: string[];
  /** MCP servers copied from this Mac into every sandbox, by name. */
  mcp: string[];
  /** Repos RepoSync commits and pushes to `branch`, `every` seconds after edits stop (docs/scopes/repo-sync.md). */
  repoSync: CloudRepoSync[];
  /** A repo's branches, default first; only answered to `githubBranches`. */
  branches?: string[];
  /** The account's GitHub repos, newest first; only answered to `githubRepos`. */
  available?: string[];
  /** Last push time of each `available` repo, in ms. */
  pushed?: Record<string, number>;
  /** GitHub's ID of each `available` repo, which survives renames and transfers. */
  ids?: Record<string, number>;
  /** The GitHub account the repos belong to; only answered to `githubRepos`. */
  login?: string;
  /** How many Cloud loops picked each API key (ADR 0342); keys no loop picked are missing. */
  loops?: Record<string, number>;
  /** The email cloud agents commit with; empty means the GitHub account's private noreply address. */
  commitEmail: string;
  /** Opt-in server-side SSH commit signing for Cloud sandboxes. */
  commitSigning?: { enabled: boolean; publicKey?: string };
  /** The computer whose skills sync to Cloud; missing until an upgraded app uploads or claims skills. */
  skillsSource?: CloudSkillsSource;
  /** Selected named environment ID, or null/missing for Default. */
  envId?: string | null;
  envName?: string;
  githubAccountId?: string | null;
  matchOrgs?: string[];
  matchRepos?: string[];
  inheritSkills?: boolean;
  skills?: string[];
  environments?: CloudEnvironmentSummary[];
  githubAccounts?: CloudGithubAccountSummary[];
}

/** A repo that is not a Cloudroom project yet: a Git folder on this Mac, or a GitHub repo. */
export type GitlabConnection = { available: boolean; login: string | null; expired: boolean; waiting: boolean; url?: string };
export type RepoSuggestion =
  | { source: "mac"; name: string; path: string; updatedAt: number; repo?: string }
  | { source: "github" | "gitlab"; name: string; repo: string; updatedAt: number | null };
export type CloudRepoSync = { repo: string; branch: string; every: number; on: boolean };
export type CloudEnvironmentChange =
  | { action: "repoSync"; envId?: string | null; repo: string; on?: boolean; branch?: string; every?: number; remove?: boolean }
  | { action: "githubBranches"; envId?: string | null; repo: string }
  | { action: "set"; envId?: string | null; variables: Record<string, string>; thread?: string }
  | { action: "remove"; envId?: string | null; name: string }
  | { action: "setup"; envId?: string | null; setup: string }
  | { action: "commitEmail"; envId?: string | null; email: string }
  | { action: "commitSigning"; envId?: string | null; mode: "enable" | "disable" | "rotate" }
  | { action: "addRepo"; envId?: string | null; repo: string }
  | { action: "removeRepo"; envId?: string | null; repo: string }
  | { action: "githubRepos"; envId?: string | null }
  | { action: "createEnv"; name: string; githubAccountId?: string | null; matchOrgs?: string[]; matchRepos?: string[]; inheritSkills?: boolean; skills?: string[] }
  | { action: "updateEnv"; envId: string; name?: string; githubAccountId?: string | null; matchOrgs?: string[]; matchRepos?: string[]; inheritSkills?: boolean; skills?: string[] }
  | { action: "deleteEnv"; envId: string }
  | { action: "removeGithubAccount"; accountId: string; envId?: string | null };
export type AutoDeleteDays = 30 | 90 | 180 | 365 | null;
/** A plan's name and how long it keeps unused cloud threads, in days and in words. */
export type AutoDeleteLimit = { name: string; days: number; label: string };
/** The setting, the days unused threads really stay, the plan limit that caps them, and the plan that allows longer. Null from older websites. */
export type AutoDeleteSetting = { days: AutoDeleteDays; kept: number | null; plan: AutoDeleteLimit | null; upgrade: AutoDeleteLimit | null };
/** What Cloud agents may do with the user's other threads, outside their own thread tree (ADR 0286). */
export type ThreadAccessLevel = "off" | "read" | "full";

/** The user's own VPS for Cloud threads (ADR 0319). `health` is live, null while the VPS is offline; `busy` names what
 *  is over its limit, when new threads would go to Cloud instead. `critical`: memory or disk so full that its threads
 *  may break, so the app offers to move them to Cloud. */
export type CloudroomUncensoredStatus = {
  eligible: boolean;
  accepted: boolean;
  acceptedAt: string | null;
  minPaidCredits: number;
  creditsPerUsd: number;
  token?: string;
  expiresAt?: number;
  baseUrl?: string;
  models?: ({ id: string; name?: string } & Record<string, unknown>)[];
  parameterCounts?: Record<string, string>;
  modelInfo?: Record<string, Record<string, unknown>>;
  /** A sale on Pro for this account, for the pop-up's button. Only after `refresh`, and never from older websites. */
  sale?: { name: string; usd: number; endsAt: string };
};

export type LocalEngineId = "ollama" | "lmstudio" | "llamacpp" | "vllm" | "mlx";
export type DownloadableLocalEngineId = "ollama" | "lmstudio" | "llamacpp";

export interface LocalEngineStatus {
  id: LocalEngineId;
  name: string;
  baseUrl: string;
  running: boolean;
  installed: boolean;
  modelCount: number;
}

export interface DetectedLocalModel {
  id: string;
  name: string;
  engine: LocalEngineId;
  baseUrl: string;
  apiKey: string;
  contextWindow: number;
  /** contextWindow is fixed when the server starts (llama.cpp -c, vLLM --max-model-len), not a guess or the trained size. */
  runtimeContext?: boolean;
  maxTokens: number;
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
}

export interface StarterLocalModel {
  id: string;
  displayName: string;
  description: string;
  minRamGb: number;
  sizeGb: number;
  contextWindow: number;
  reasoning?: boolean;
  vision?: boolean;
  uncensored?: boolean;
  ollamaTag: string;
  lmstudioId?: string;
  hfRepo: string;
  ggufFile: string;
  /** Hugging Face commit the model's files are pinned to. */
  revision: string;
  /** SHA-256 of `ggufFile` at `revision`. */
  sha256: string;
  /** SHA-256 of the other blobs Hugging Face serves to Ollama with the model (template, projector, params, config). */
  ollamaSha256?: string[];
  recommended?: boolean;
}

export interface LocalModelDownloadSnapshot {
  status: "queued" | "starting_engine" | "downloading" | "done" | "error";
  modelId: string;
  modelName: string;
  engine: LocalEngineId | null;
  percent: number | null;
  detail: string | null;
  error: string | null;
  completedModelId: string | null;
  /** Download speed over the last few seconds. Null when the engine reports no byte counts. */
  bytesPerSecond: number | null;
  secondsLeft: number | null;
}

export type LocalModelUseResult =
  | { ready: true; engine: LocalEngineId; modelId: string }
  | { ready: false; downloads: LocalModelDownloadSnapshot[] };

export interface LocalModelsSnapshot {
  totalRamGb: number;
  engines: LocalEngineStatus[];
  models: DetectedLocalModel[];
  preferredDownloadEngine: DownloadableLocalEngineId;
  starterModels: StarterLocalModel[];
  /** One entry per starter model the user asked for. One runs at a time; the rest wait as "queued". */
  downloads: LocalModelDownloadSnapshot[];
}

export type CloudVps = {
  connected: boolean; name: string | null; useForCloud: boolean; fallback: boolean; busy: string | null;
  /** The live health check's answer; `connected` only means paired. Null when not paired, absent from older websites (#2025). */
  state?: "online" | "busy" | "unreachable" | null;
  critical?: { kind: "memory" | "disk"; used: number; total: number } | null;
  health: { cpu: number; memory: { used: number; total: number }; disk: { used: number; total: number }; running: number; os?: string | null } | null;
};
export type CloudVpsAction = { action: "code" } | { action: "disconnect" } | { action: "settings"; useForCloud?: boolean; fallback?: boolean };

/** An automation that runs in the cloud (ADR 0212): the website re-prompts a Cloud thread on a schedule. */
export interface CloudAutomation {
  id: string;
  thread_id: string;
  session_id: string | null;
  /** The thread `session_id` belongs to on this Mac: a shared-sandbox child, whose `thread_id` is the sandbox's root. */
  session_thread_id?: string;
  name: string;
  prompt: string;
  cron: string | null;
  timezone: string;
  /** Moves with the user's time zone. Only the Loops plugin knows, on the computer that set it (`timezone: "mine"`). */
  my_time?: true;
  run_at: string | null;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_error: string | null;
  failures: number;
  runs: number;
  origin: "app" | "agent";
  created_at: string;
  /** Its last change, edits and runs alike. */
  updated_at?: string;
  /** The loop's project: its home for a project loop, else its thread's project. Null when the thread is gone. */
  project_id?: string | null;
  /** A wake event fires once and continues its own thread; every other one is a loop. Missing from older websites. */
  kind?: "wake" | "loop";
  /** A wake event that was sent; it turns off once its turn ends. */
  fired?: boolean;
  /** Each run starts a fresh Cloud thread in its own sandbox (ADR 0239). Missing until the website's 0069 update. */
  new_thread?: boolean;
  /** Runs first in the thread's sandbox: no output skips the run, output goes to the agent (ADR 0246). */
  script?: string | null;
  /** A webhook loop's secret URL (ADR 0262), only in the answer that creates it: the website keeps just its hash. */
  url?: string;
  /** A fresh-thread loop's own agent (app provider ID; null model is the agent's default). Null for same-thread loops,
   *  which use their thread's, or until its settings are saved. Missing from older websites. */
  agent?: CloudLoopAgent | null;
  /** A loop's agents when it has two or more, in turn order: each run takes the next (docs/scopes/loops.md). `agent` is
   *  the first. Missing from older websites. */
  agents?: CloudLoopAgent[];
  /** P1-P4 (docs/scopes/loops.md). Missing until the website's 0094 update. */
  priority?: number;
  /** The API keys a fresh-thread loop's runs get, and `.env` for the project's .env files (ADR 0342); null for all of
   *  them. Missing until the website's 0103 update. */
  secrets?: string[] | null;
  /** Whether a fresh-thread Cloud loop's runs and script sandbox may use `room-cli mac`, decoupled from `secrets`. */
  allow_mac?: boolean | null;
  /** The one computer its runs use for Mac commands, and whether it is this one (null: this one can't be). `name` is null
   *  until it has one. */
  computer?: { name: string | null; here?: boolean | null };
  /** Keeps its exact model instead of its family's newest (--pin-model, ADR 20261214-222358). */
  pin_model?: boolean;
  /** Keeps at most one pinned thread for this loop (--single-pin): pinning a run unpins earlier pinned runs. */
  single_pin?: boolean;
  /** A Jev loop's action script (docs/scopes/loops.md, Jev loops): it runs no agent, its `prompt` holds Jev's questions
   *  as JSON, and its `agent` is the provider `jev`. Missing from ordinary loops and older websites. */
  jev_action?: string | null;
  /** Optional named Cloud environment override for this loop's runs (ADR 20261201-163000). */
  environment_id?: string | null;
  /** Opt-in git change gate (--if-changed, ADR 20261203-111112): true (default branch) or branch name. */
  if_changed?: string | true | null;
  /** Opt-in quiet-streak backoff (--backoff, ADR 20261203-111112). */
  backoff?: { max_ms: number; streak: number } | null;
  /** `off`: this loop waits at its agent's plan limit instead of falling back (docs/scopes/loop-fallback.md). */
  fallback?: { off?: boolean } | null;
}
/** A Cloud loop's agent: the app's provider ID; a null model is the agent's default. */
export type CloudLoopAgent = { provider: string; model: string | null; reasoning: string | null };
/** One Cloud loop run's record (ADR 0298): what its agent reported, or null fields while it runs or never reported. */
export interface CloudLoopRun {
  /** Null for a Jev loop's run: no agent, so no thread. */
  thread_id: string | null;
  started_at: string;
  ended_at: string | null;
  outcome: string | null;
  confidence: string | null;
  reason: string | null;
  actions: string[] | null;
}
/** `harness` is Core's harness name or the app's provider ID; only fresh-thread loops pick an agent. */
export type CloudAutomationFields = { experimental_template?: true; name?: string; prompt?: string; cron?: string | null; timezone?: string; run_at?: string | null; enabled?: boolean; script?: string | null; new_thread?: boolean; webhook?: true; harness?: string; model?: string; reasoning?: string; agents?: { harness: string; model: string; reasoning?: string }[]; priority?: number; secrets?: string[] | null; allow_mac?: boolean; computer?: "this"; jev_action?: string; environment_id?: string | null; if_changed?: string | boolean | null; backoff?: boolean | number | null; max_interval?: string | number | null; pin_model?: boolean; single_pin?: boolean; fallback?: boolean };
/** Webhook events the website holds for one Local webhook loop on this Mac (ADR 0262). Ack the batch once its run starts. */
export interface CloudHookBatch {
  local: string;
  batch: string;
  events: { id: number; kind: string | null; body: string; received_at: string }[];
}
export type CloudAutomationRequest =
  | { action: "experimental_agents" }
  | { action: "list"; thread?: string; cached?: boolean }
  // A fresh-thread loop is made from its project; a loop that re-prompts a thread, from that thread.
  | ({ action: "create"; thread?: string; project?: string } & CloudAutomationFields)
  | ({ action: "update"; id: string } & CloudAutomationFields)
  // `kind` is for a delete: refuse to delete a loop (`room-cli wake cancel`).
  | { action: "run" | "delete" | "hook"; id: string; kind?: "wake" }
  // A cloud loop's run threads from the last 7 days, for its usage estimate (docs/scopes/loops.md).
  | { action: "runs"; id: string }
  // The API key names a loop's runs get, in the Cloud environment they start in, for its Secrets picker (#5425). Older websites refuse it.
  | { action: "loop_keys"; id: string }
  // What a completed run of each template usually uses, across accounts (docs/scopes/loops.md). A template with too few
  // accounts is left out. Older websites refuse it.
  | { action: "averages" }
  // A cloud loop's newest run records (ADR 0298), for `room-cli loop runs ID`.
  | { action: "history"; id: string; limit?: number }
  // Loops → Review (ADR 0298): the reports of these Local runs and of the Cloud runs that started these threads (this
  // app sends their requests). Older websites refuse it.
  | { action: "reports"; runs: string[]; threads: string[] }
  // Webhook loops (ADR 0262): a Local loop's URL, its removal, the events waiting for this Mac's loops, and their ack.
  | { action: "hook" | "unhook"; local: string }
  | { action: "events"; local: string[] }
  | { action: "ack"; batches: string[] }
  // Loops at plan limits (ADR 0292, 0345) and opt-in soft-refusal fallback (ADR 20261217-090337).
  | { action: "settings"; cached?: boolean; stop_at_limit?: boolean; fallback?: boolean; agents?: CloudAutomationFields["agents"]; refusal_fallback?: "off" | "uncensored" | "gemini" }
  // A Cloud loop run's `room-cli loop report` from its thread that Teleport to Local moved here (#3566); `next` is --next in ms.
  | {
      action: "report";
      thread: string;
      outcome: string;
      confidence: string;
      reason: string;
      actions: string[];
      next?: number;
    }
  // Loop run records (ADR 0298): a Local loop run's `room-cli loop report`, saved with Cloud runs.
  | { action: "report"; local: string; run: string; thread: string; name: string; started_at: string; outcome: string; confidence: string; reason: string; actions: string[] };
export type CloudAutomationResponse = { names?: string[]; connected?: string[]; automations?: CloudAutomation[]; automation?: CloudAutomation; ok?: boolean; url?: string; batches?: CloudHookBatch[]; recheck_ms?: number; stop_at_limit?: boolean; fallback?: boolean; agents?: CloudLoopAgent[]; refusal_fallback?: "off" | "uncensored" | "gemini"; runs?: string[]; history?: CloudLoopRun[]; reported?: boolean; next_run_at?: string; reports?: { request: string; thread_id: string; outcome: string; reason: string | null }[]; averages?: { name: string; harness: string; runs: number; accounts: number; tokens: number }[] };
/** Weighted tokens the listed threads used since `threadsSince`, and all of the provider's threads since `totalSince`. */
export type TokenUsageRequest = { providerId: string; threadIds: string[]; threadsSince: number; totalSince: number };
export type TokenUsageResponse = { total: number; threads: Record<string, number> };

/** A skill on this Mac. `cloud` means every new cloud thread gets it. */
export interface CloudSkill {
  name: string;
  description: string;
  cloud: boolean;
}
/** `auto`: skills added to this Mac later go to the cloud too. `issue`: why the last upload failed.
 *  `leftOut`: dependency and cache folders the last good upload left out, as `skill/folder`. `copiedAt`: when it happened (ms). */
export interface CloudSkills {
  auto: boolean;
  skills: CloudSkill[];
  issue: string | null;
  /** Missing from older servers' answers. */
  leftOut?: string[];
  copiedAt?: number | null;
  /** The computer that currently owns Cloud skills for this account, or null when not yet known. */
  owner?: CloudSkillsSource | null;
  /** This computer's ID, compared with `owner.id` to tell whether this computer syncs Cloud skills. */
  computerId?: string | null;
  /** True in dev builds signed into production cloudroom.dev, where skill sync is turned off. */
  devBlocked?: boolean;
}
export type CloudSkillsChange = { names: string[]; cloud: boolean } | { auto: boolean } | { claim: true };
/** An MCP server on this Mac (Claude Code or Codex). `macOnly`: it runs a program or uses a path only this Mac has.
 *  `signIn`: a cloud server that uses OAuth, "needed" until the user signs in once for the cloud. */
export interface MacMcpServer {
  name: string;
  macOnly: boolean;
  signIn?: "needed" | "done";
}

/** A CLI on this Mac with the setup-script lines that install it in a cloud sandbox. `key`: the API key it signs in with. */
export interface MacCli { name: string; title: string; key?: string; install: string }

/** Codex accounts the website keeps and renews (ADR 0195). Responses never hold tokens. */
export type CodexAccountsInput =
  | { action: "list" | "start" }
  | { action: "poll"; sessionId: string }
  | { action: "use"; id: string | null }
  | { action: "remove" | "check"; id: string }
  | { action: "rename"; id: string; name: string }
  | { action: "move"; id: string; direction: "up" | "down" };
export interface CodexAccountView { id: string; name: string | null; email: string | null; plan: string | null; inUse: boolean; error: string | null; credits?: { detail: string | null } | null; windows: { label: string; usedPercent: number; resetsAt: number | null }[] }
export type CodexAccountsResult =
  | { signedIn: boolean; accounts: CodexAccountView[] }
  | { sessionId: string; verificationUri: string; userCode: string; expiresAt: number }
  | { status: "pending" | "complete" | "error"; message: string | null };

/** The accounts a Cloud login switch moves between, by name, for the line it leaves in limited threads. */
export interface CloudAccountSwitch { from: string; to: string }

export interface ClaudeAccountInput { action?: "login" | "cancel" | "complete" | "setup-token" | "key" | "token"; requestId?: string; code?: string; state?: string; apiKey?: string; token?: string; plan?: string; follow?: boolean; switched?: CloudAccountSwitch }

export type AntigravityAuthInput =
  | { action: "status" }
  | { action: "refresh" }
  | { action: "disconnect" }
  | { action: "begin"; requestId: string }
  | { action: "complete"; ticket: string; code: string }
  | { action: "cancel"; ticket: string }
  | { action: "key"; requestId: string; apiKey: string };

export interface AntigravityAuthResult {
  connected?: boolean;
  email?: string | null;
  catalog?: string | null;
  refreshDue?: boolean;
  url?: string;
  ticket?: string;
  cancelled?: boolean;
  restart?: boolean;
}

export interface CloudroomArea {
  claudeAuth(input?: ClaudeAccountInput, signal?: AbortSignal): Promise<CloudroomCodexAuth>;
  /** Lists, signs in, selects, renames, orders, or removes Codex accounts. `list` answers `{ signedIn, accounts }`,
   *  `start` the device code, and `poll` the sign-in's status. Other actions answer the new list. */
  codexAccounts(input: CodexAccountsInput, signal?: AbortSignal): Promise<CodexAccountsResult>;
  cursorAuth(signal?: AbortSignal): Promise<CloudroomCodexAuth>;
  cursorLogin(requestId: string): Promise<CloudroomCodexAuth>;
  cancelCursorLogin(requestId: string): Promise<CloudroomCodexAuth>;
  cursorApiKey(requestId: string, apiKey: string): Promise<CloudroomCodexAuth>;
  /** The Accounts plugin's Cursor account in use becomes the Cloud login: its API key, or with `null` this computer's own
   *  Cursor login again. */
  cursorAccount(input: { requestId: string; apiKey: string | null; follow?: boolean; switched?: CloudAccountSwitch }): Promise<CloudroomCodexAuth>;
  /** The Accounts plugin's Antigravity account in use becomes the Cloud login. */
  antigravityAccount(input: { oauth: Record<string, unknown>; switched?: CloudAccountSwitch }): Promise<{ connected?: boolean; email?: string | null; catalog?: string | null }>;
  /** Cloud Antigravity login status and sign-in actions (Google OAuth, Gemini API key, disconnect). */
  antigravityAuth(input: AntigravityAuthInput, signal?: AbortSignal): Promise<AntigravityAuthResult>;
  /** Current Cloud Antigravity login state (non-secret). */
  antigravityStatus(signal?: AbortSignal): Promise<{ connected?: boolean; email?: string | null }>;
  piApiKey(provider: string, apiKey: string): Promise<{ providers: string[] }>;
  codexAuth(signal?: AbortSignal): Promise<CloudroomCodexAuth>;
  codexLogin(requestId: string): Promise<CloudroomCodexAuth>;
  cancelCodexLogin(requestId: string): Promise<CloudroomCodexAuth>;
  /** GitHub for cloud sandboxes: connected when the website holds a login; when missing, includes any local `gh` account detected on this computer. */
  githubAuth(signal?: AbortSignal): Promise<CloudroomGithubAuth>;
  /** Copies this computer's local `gh` login to Cloud once after explicit user confirmation (ADR 20261124-215124). */
  copyMacGithub(expectedLogin?: string | null): Promise<CloudroomGithubAuth>;
  /** Runs the GitHub App device flow, then waits for the user to pick repos on GitHub (all or selected) unless already installed. */
  githubLogin(requestId: string, options?: { mode?: "default" | "add"; envId?: string | null }): Promise<CloudroomCodexAuth>;
  cancelGithubLogin(requestId: string): Promise<CloudroomCodexAuth>;
  /** Null when GitHub can't tell right now. */
  githubAccount(signal?: AbortSignal): Promise<CloudroomGithubAccount | null>;
  /** Removes the cloud GitHub login and stops copying this Mac's `gh` login. */
  disconnectGithub(): Promise<void>;
  /** Disconnect: signs the agent's login out on this Mac and removes it from Cloud. `remove` also hides the agent (ADR 0327). */
  disconnectAgent(providerId: string, input?: { remove?: boolean; macOnly?: boolean }): Promise<void>;
  /** Shows a removed agent again and lets its login copy again. */
  restoreAgent(providerId: string): Promise<void>;
  checkPreviews(): Promise<void>;
  /** Recently updated repos on this Mac and GitHub that no project uses yet. */
  repoSuggestions(signal?: AbortSignal): Promise<{ githubConnected: boolean; repos: RepoSuggestion[] }>;
  /** Only this Mac's repos. Fast: no GitHub calls, so the picker shows them while `repoSuggestions` loads. */
  macRepoSuggestions(signal?: AbortSignal): Promise<{ repos: RepoSuggestion[] }>;
  /** Makes an `owner/name` GitHub repo a project right away. Machines and sandboxes clone it when first needed. */
  gitlabConnection(action: "status" | "start" | "cancel" | "disconnect", signal?: AbortSignal): Promise<GitlabConnection>;
  gitlabCheck(repo: string, signal?: AbortSignal): Promise<{accessible:boolean}>;
  addGitlabRepo(input: {repo:string}): Promise<{projectId:string}>;
  addGithubRepo(input: { repo: string; verify?: boolean }): Promise<{ projectId: string }>;
  /** Another project a new thread's prompt looks like it belongs in, or null. */
  projectSuggestion(input: { prompt: string; projectId: string }, signal?: AbortSignal): Promise<{ projectId: string | null }>;
  /** What to show next to a command that has run 30 seconds, when a GPU would really speed it up. `early`: before that, only for a job that took minutes before (docs/scopes/gpus.md). */
  gpuOffer(input: { threadId: string; itemId: string; early: boolean }, signal?: AbortSignal): Promise<{ offer: { label: string; title: string; note: string } | null }>;
  /** The click on it: shows the GPU approval card in the thread. */
  acceptGpuOffer(input: { threadId: string; itemId: string }): Promise<{ ok: boolean }>;
  /** The question under a finished Cloud thread that did a job worth repeating, like "Do this every day at 9:00", or the user's answer to it (docs/scopes/loops.md). */
  loopOffer(input: { threadId: string; action?: "accepted" | "dismissed" }, signal?: AbortSignal): Promise<{ offer: { say: string } | null }>;
  /** The user's click on "Out of memory | Click to double", or on its ✕ (docs/scopes/sandboxes.md). Refused for an agent. */
  answerMemoryOffer(input: { threadId: string; action: "accepted" | "dismissed" }): Promise<{ ok: boolean }>;
  /** Whether the command a Cloud thread runs waits on a full CPU: `cpus` a click gives, or when to ask again. Neither: not for this command. */
  cpuOffer(input: { threadId: string }, signal?: AbortSignal): Promise<{ cpus?: number; againMs?: number }>;
  /** The user's click on "CPU maxed out | Click to double", or on its ✕. Refused for an agent. */
  answerCpuOffer(input: { threadId: string; action: "accepted" | "dismissed" }): Promise<{ ok: boolean }>;
  /** What "Add 32 GB" on a low Cloud disk may offer, or null. With `accept`, the user's click on it (docs/scopes/sandboxes.md). Refused for an agent. */
  moreDisk(input: { threadId: string; accept?: MoreDisk }, signal?: AbortSignal): Promise<{ offer: MoreDisk | null }>;
  refusalCheck(input: { userMessage: string; agentReply: string }, signal?: AbortSignal): Promise<{ refused: boolean }>;
  promptSuggestion(input: { threadId: string }, signal?: AbortSignal): Promise<{ suggestion: string | null }>;
  promptSuggestionModel(signal?: AbortSignal): Promise<{ model: string | null }>;
  /** Names for a shared port's link, from what runs there (docs/scopes/mobile.md#link-names). `named`: the names this host has, with the port each opens now. Without `pick`, only which app it is. */
  linkName(input: { hostId: string; port: number; named: { name: string; port: number | null; app: LinkedApp }[]; pick: boolean }): Promise<LinkName>;
  promptSuggestionEvent(input: { threadId: string; action: "shown" | "accepted" }): Promise<{ ok: boolean }>;
  /** A skill to save, when this thread just finished a job the user keeps repeating (docs/scopes/skill-suggestions.md). */
  skillSuggestion(input: { threadId: string }, signal?: AbortSignal): Promise<{ suggestion: { name: string; what: string; count: number; prompt: string } | null }>;
  skillSuggestionEvent(input: { threadId: string; action: "shown" | "accepted" | "dismissed" }): Promise<{ ok: boolean }>;
  /** Whether the open thread's agent did enough work for the review buttons above the chat input (docs/scopes/review-offers.md).
   *  `onScreen`: they are up now. */
  reviewOffer(input: { threadId: string; onScreen: boolean }, signal?: AbortSignal): Promise<{ offer: boolean }>;
  /** `off`: this was the third ✕, which turned the buttons off in Settings. */
  reviewOfferEvent(input: { threadId: string; action: "shown" | "dismissed" }): Promise<{ off: boolean }>;
  /** Asks the thread's own agent for a review by another agent's model, now or once it's done. */
  startReview(input: { threadId: string; reviewer: { providerId: string; model: string; reasoningLevel: ReasoningLevel; name: string } }): Promise<{ ok: boolean }>;
  searchRank(input: { query: string; items: { id: string; title: string; text: string }[] }, signal?: AbortSignal): Promise<{ probabilities: Record<string, number> | null; ranked: string[] }>;
  /** Cmd+K "Search deeper": a Claude Code agent reads threads and returns its best 5, best first. */
  deepSearch(input: { query: string }, signal?: AbortSignal): Promise<{ threads: ThreadListEntry[] }>;
  /** A project's branches on GitHub, for a project with no folder on this Mac. */
  projectBranches(projectId: string, signal?: AbortSignal): Promise<{ defaultBranch: string | null; branches: string[] }>;
  githubBranches(projectId: string, signal?: AbortSignal): Promise<{ defaultBranch: string | null; branches: string[] }>;
  status(signal?: AbortSignal): Promise<CloudroomStatus>;
  /** `provider` opens that provider's sign-in directly instead of the website's sign-in page. */
  signIn(input?: { projectId?: string; websiteUrl?: string; provider?: "github" | "google" }): Promise<{ url: string }>;
  submitSignInCode(code: string): Promise<void>;
  /** Connects a self-hosted core by its HTTPS URL and API token. The backend checks it before saving. */
  connect(input: { url: string; token: string }): Promise<void>;
  /** `true` means Full access. */
  setMacAccess(access: boolean | MacAccessLevel): Promise<void>;
  setCopyLogins(enabled: boolean): Promise<void>;
  /** Copies this computer's enabled logins to cloud sandboxes right away. */
  copyLoginsNow(): Promise<void>;
  /** Signs Hermes in on this computer: the provider's sign-in in the browser, or a pasted API key. Resolves once saved. */
  hermesSignIn(provider: string, apiKey?: string): Promise<void>;
  /** Whether DeepAPI is paid from the account's Cloud Credits (Settings → General → DeepAPI). */
  requestDeepapiConsent(thread: string, id: string, signal?: AbortSignal): Promise<{ approved: boolean }>;
  setDeepapi(change: { enabled?: boolean; capPercent?: number; replace?: true }): Promise<void>;
  environment(signal?: AbortSignal, envId?: string | null): Promise<CloudEnvironment>;
  updateEnvironment(change: CloudEnvironmentChange): Promise<CloudEnvironment>;
  autoDelete(signal?: AbortSignal): Promise<AutoDeleteSetting>;
  vps(signal?: AbortSignal): Promise<CloudVps>;
  /** `code` returns the one-time install command; `settings` and `disconnect` return the new state. */
  vpsAction(input: CloudVpsAction): Promise<CloudVps | { code: string; expiresAt: number; command: string } | { ok: true }>;
  /** Lists, creates, changes, runs, or deletes cloud automations. */
  automations(input: CloudAutomationRequest): Promise<CloudAutomationResponse>;
  /** Loop usage estimates (docs/scopes/loops.md): tokens a loop's runs used, and all of the provider's. */
  tokenUsage(input: TokenUsageRequest): Promise<TokenUsageResponse>;
  /** The Snippets plugin reads this device’s identity and exchanges libraries with the account API. */
  snippets(input: { action: string } & Record<string, unknown>): Promise<unknown>;
  /** Organizations (docs/scopes/organizations.md): passes one request to the website's `/api/desktop/org`, signed in as this account. */
  org(input: { action: string } & Record<string, unknown>): Promise<unknown>;
  /** Needs the user's own click in the app. */
  answerTeamScript(input: { id: string; approve: boolean }): Promise<unknown>;
  /** An admin's edit of the team's setup script. Needs the user's own click in the app. Answers the Settings view. */
  setTeamSetup(input: { setup: string }): Promise<unknown>;
  /** Team API keys (docs/scopes/organizations.md#api-keys). Needs the user's own click in the app. `copy` answers the key. */
  teamKey(input: TeamKeyRequest): Promise<unknown>;
  /** Connectors (docs/scopes/connectors.md): cloud-native MCP auth & tool gateway. */
  connectors(input: { action: string } & Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Shared projects (docs/scopes/shared-projects.md): passes one request to the website's `/api/desktop/project-shares`, signed in as this account. */
  projectShares(input: { action: string } & Record<string, unknown>): Promise<unknown>;
  /** Phone push (ADR 20261119-190200): a Local thread's notification for the account's phones. Title and text only when
   *  the user turned them on. `phones` says whether the account has any; `forget` drops them
   *  all (Sign out all phones). */
  phonePush(input: { request_id: string; thread: string; kind: "finished" | "error" | "question"; title?: string; text?: string } | { action: "forget" | "phones" }): Promise<unknown>;
  /** The one notification a paying customer gets after a quiet weekday, with their next step, or null
   *  (docs/scopes/emails.md#quiet-customers). `opened` saves its click. */
  quietNudge(input?: { opened?: true }): Promise<{ nudge: { title: string; body: string; threadId: string; say: string | null } | null }>;
  /** The Director's lessons, settings, and Cloud state (docs/scopes/director.md): passes one request to the website's `/api/desktop/director`, signed in as this account. */
  director(input: { action: "read" | "teach" | "sync" | "claim_ping" | "save_scan" | "match" } & Record<string, unknown>): Promise<unknown>;
  /** GPUs (docs/scopes/gpus.md): one `room-cli gpu` step for `/api/desktop/gpu`, signed in as this account. */
  gpu(input: { argv: string[]; thread?: string }): Promise<unknown>;
  /** Hosted sites (docs/scopes/hosting-offering.md): one `room-cli deploy` step for `/api/desktop/hosting`, signed in as this account. */
  hosting(input: { action: string } & Record<string, unknown>): Promise<unknown>;
  /** Stored files (docs/scopes/storage-offering.md): one `room-cli storage` step for `/api/desktop/storage`, signed in as this account. */
  storage(input: { action: string } & Record<string, unknown>): Promise<unknown>;
  /** Cloudroom Agent (docs/scopes/cloudroom-agent.md): a token from `/api/desktop/inference` that can only buy inference. */
  inference(): Promise<unknown>;
  /** Uncensored harness (docs/scopes/uncensored.md): eligibility, one-time confirmation, and scoped token from `/api/desktop/uncensored`. */
  uncensored(input?: { action?: "status" | "accept" | "refresh" | "poll" }): Promise<CloudroomUncensoredStatus>;
  /** Local inference engines, installed models, starter catalog, and the download queue. */
  localModels(signal?: AbortSignal): Promise<LocalModelsSnapshot>;
  /** The download queue alone, without probing engines. For showing progress outside the picker. */
  localModelDownloads(signal?: AbortSignal): Promise<LocalModelDownloadSnapshot[]>;
  /** Queues a starter model download (via Ollama, LM Studio, or managed llama.cpp). One runs at a time. Returns all downloads. */
  downloadLocalModel(input: { modelId: string; engine?: DownloadableLocalEngineId }): Promise<LocalModelDownloadSnapshot[]>;
  /** Cancels one model's download, or all of them. Returns the downloads left. */
  cancelLocalModelDownload(modelId?: string): Promise<LocalModelDownloadSnapshot[]>;
  /** Forgets one model's finished or failed download, or all of them. Returns the downloads left. */
  ackLocalModelDownload(modelId?: string): Promise<LocalModelDownloadSnapshot[]>;
  /** Verifies a detected starter model can load; falls back to downloading on built-in llama.cpp if not. */
  useLocalModel(input: { modelId: string; detectedModelId: string; engine: LocalEngineId }): Promise<LocalModelUseResult>;
  setAutoDelete(days: AutoDeleteDays): Promise<AutoDeleteSetting>;
  threadAccess(signal?: AbortSignal): Promise<{ level: ThreadAccessLevel }>;
  setThreadAccess(level: ThreadAccessLevel): Promise<{ level: ThreadAccessLevel }>;
  /** Names of API keys and tokens set in this Mac's login shell, never their values. */
  macVariables(signal?: AbortSignal): Promise<{ names: string[] }>;
  /** Copies the named variables from this Mac's login shell into the Cloud environment. */
  importMacVariables(names: string[], envId?: string | null): Promise<CloudEnvironment>;
  /** This Mac's skills and which of them new cloud threads get. */
  cloudSkills(signal?: AbortSignal): Promise<CloudSkills>;
  /** Adds or removes skills, or sets whether new skills go to the cloud. Uploads in the background. */
  setCloudSkills(change: CloudSkillsChange): Promise<CloudSkills>;
  /** CLIs on this Mac that the setup script can install in every cloud sandbox. */
  macClis(signal?: AbortSignal): Promise<{ clis: MacCli[] }>;
  /** This computer's MCP servers, with sign-in status for the selected Cloud environment. */
  macMcpServers(signal?: AbortSignal, envId?: string | null): Promise<{ servers: MacMcpServer[] }>;
  /** Copies MCP servers from this Mac to the Cloud environment, or removes them. */
  setCloudMcp(change: { names: string[]; cloud: boolean; envId?: string | null }): Promise<CloudEnvironment>;
  /** Starts a one-time cloud sign-in to an MCP server; open `url` in the browser. */
  startMcpSignIn(name: string): Promise<{ url: string }>;
  /** Mac → cloud: runs a shell command as the agent account of the VM, or of `threadId`'s sandbox. Input and output bytes are hex. */
  runOnVm(input: { command: string; stdin?: string; cwd?: string; threadId?: string }): Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean }>;
  cancel(): Promise<void>;
  logout(): Promise<void>;
  threadWorkspace(threadId: string, signal?: AbortSignal): Promise<CloudroomThreadWorkspace | null>;
  /** A Cloud thread's model and current effort, or null when it has no cloud session. `error` and `reconnecting`
   *  say why its start or messages aren't going through yet (older apps send neither); `waiting` is the website's
   *  words while its sandbox's server restarts or is full. */
  threadStatus(threadId: string, signal?: AbortSignal): Promise<CloudroomThreadStatus | null>;
  /** `room-cli usage`: the account's Cloud Credits and, with a view (days, threads, or a thread ID), the last 7 days' `text`. */
  usage(view?: string): Promise<CloudroomUsage>;
  /** One website read per thread a minute at most (the app server caches it). */
  threadCredits(threadId: string, signal?: AbortSignal): Promise<CloudroomThreadCredits>;
  retryStart(threadId: string): Promise<void>;
  /** The Hermes login row's retry: this computer's Hermes login reaches the thread's sandbox, then the failed message is sent again. */
  retryHermes(threadId: string): Promise<void>;
  /** Clears package caches and Git-ignored dependency and build folders on a Cloud thread's sandbox, even while a full disk pauses its agent. */
  clearDisk(threadId: string): Promise<{ freedBytes: number }>;
  /** Merges a Cloud subagent's edits into its parent's folder on this computer. `message` says how it went. */
  takeEdits(threadId: string): Promise<{ message: string }>;
  /** The biggest folders on a Cloud thread's disk, and what `clearDisk` would free. Works while a full disk pauses its agent. */
  diskUse(threadId: string, signal?: AbortSignal): Promise<{ folders: { path: string; bytes: number; cache: boolean }[]; cacheBytes: number }>;
  /** Copies a Cloud thread's project into its folder again after the copy failed. */
  retryCopy(threadId: string): Promise<{ status?: "cloning" | "copied" | "folder_not_empty" }>;
  /** During an outage, continues a Cloud thread from its older copy instead of waiting; newer work is lost. */
  continueFromCopy(threadId: string): Promise<void>;
  /** `choice` runs the cloud thread on another model when the cloud cannot offer the local one. */
  teleport(
    threadId: string,
    action?: "start" | "cancel",
    choice?: ({ model: string; reasoning: string } | { model?: never; reasoning?: never }) & { defer?: boolean },
  ): Promise<TeleportProgress & { deferred?: boolean }>;
  teleportStatus(threadId: string, signal?: AbortSignal): Promise<TeleportProgress | null>;
  teleportCheck(threadId: string, choice?: { model: string; reasoning: string }): Promise<{ model: string; reasoning: string; warnings: string[] }>;
  /** Moves a Cloud thread back to this Mac. `conflicts` counts cloud files saved under `.cloudroom/teleport/` because the local copy also changed. */
  teleportLocal(threadId: string, options?: { defer?: boolean }): Promise<{ conflicts: number; deferred?: boolean }>;
  /** Copies a cloud thread's branch into the Mac project without stopping its agent. */
  copyToMac(threadId: string): Promise<{ branch: string }>;
  /** Downloads a file from a cloud thread's machine into ~/Downloads and opens it. */
  openCloudFile(threadId: string, path: string): Promise<{ path: string }>;
  /** Moves a thread from the cloud VM into its own sandbox (moving off the VM). Returns Teleport progress. */
  moveToSandbox(threadId: string): Promise<TeleportProgress>;
  /** Copies open BB threads into idle Local threads by forking their native sessions. Sends no prompts. */
  importBb(hostId: string): Promise<RoomImportResult>;
  /** Claude Code and Codex chats on this Mac that are not in Cloudroom yet, newest first. `claudeConfigDir` reads Claude Code chats from another config folder. */
  nativeSessions(signal?: AbortSignal, claudeConfigDir?: string): Promise<NativeSessionList>;
  /** One batch per app, followed by a completion marker. */
  scanNativeSessions(signal?: AbortSignal): AsyncIterable<NativeSessionBatch>;
  /** Copies chosen chats into idle Local threads by forking their native sessions. Sends no prompts. */
  importSessions(hostId: string, sessions: { harness: NativeSession["harness"]; id: string }[], claudeConfigDir?: string, allOrNothing?: boolean): Promise<SessionImportResult>;
  /** Lists the chats in a Conductor Cloud export (its unzipped folder, or the .zip). */
  conductorExport(path: string): Promise<{ sessions: NativeSession[] }>;
  importConductorExport(hostId: string, path: string): Promise<SessionImportResult>;
  /** Every Local and Cloud thread that can be exported, with when it last changed. */
  exportableChats(signal?: AbortSignal): Promise<{ threads: { target: "local" | "cloud"; updatedAt: number }[] }>;
  /** Writes chats as Markdown or JSON files into a new folder in ~/Downloads and opens it. */
  exportChats(input: { scope: "all" | "local" | "cloud"; days: number | null; format: "markdown" | "json" }): Promise<{ folder: string; count: number }>;
  /** Sends a Local agent's Cloudroom bug report. `sent` is false while bug reports are off in Settings. */
  reportBug(input: { message: string; threadId?: string }): Promise<{ sent: boolean }>;
  /** The thread's read-only share link, or null when it is not shared. */
  /** `fresh`: read a Cloud thread's share from the website (when the share menu opens); otherwise the local copy. */
  threadShare(threadId: string, signal?: AbortSignal, fresh?: boolean): Promise<ThreadShare | null>;
  /** Shares the thread's messages (no tool output or files, secrets removed), or updates its shared copy. */
  shareThread(threadId: string): Promise<ThreadShare>;
  /** Turns automatic after-reply updates on or off for an already-shared thread. */
  setShareAutoUpdate(threadId: string, enabled: boolean): Promise<ThreadShare>;
  /** Turns the thread's share link off and deletes its shared copy. */
  stopSharingThread(threadId: string): Promise<void>;
  /** The website in the thread's folder. Never wakes a sandbox or calls the website. */
  threadSite(threadId: string, signal?: AbortSignal): Promise<ThreadSite>;
  /** Puts it on cloudroom.page as `name`, replacing a site of the account's with that name. A new one is for anyone with the link; `update` keeps who can open it. */
  publishThreadSite(threadId: string, input: { name: string; update: boolean }): Promise<HostedSite>;
  /** What the thread has online, and what its localhost page's publish is doing. Never calls the website. */
  threadPublish(threadId: string, signal?: AbortSignal): Promise<ThreadPublish>;
  /** The first of the thread's pages (`urls`, up to 10) that can go online, now or after a build: localhost ones, or an HTML file made in this chat as a `file:` address, which gets its own `slug`. False: none can. Null: that can't be told now. */
  publishable(threadId: string, urls: string[]): Promise<{ url: string; needsBuild: boolean; slug?: string } | false | null>;
  /** Builds the thread's localhost page (`url`), or takes its HTML file, and puts it on cloudroom.page as `slug`. `threadPublish` tells how it goes. Without `public`, the address keeps who can open it. */
  publishPage(threadId: string, input: { url: string; slug: string; public?: boolean }): Promise<ThreadPublish>;
  /** How saving a thread's file to cloud storage goes, and its size for the price. Never calls the website or wakes a sandbox. */
  threadFileSave(threadId: string, path: string, signal?: AbortSignal): Promise<ThreadFileSave>;
  /** Saves a thread's file to the account's cloud storage. `threadFileSave` tells how it goes. `move` then takes it out of its Cloud sandbox, to free the disk. */
  saveThreadFile(threadId: string, path: string, move?: boolean): Promise<ThreadFileSave>;
  /** Saves one or more uploaded project attachments to the account's cloud storage. `attachmentSaveState` tells how it goes. */
  saveAttachments(projectId: string, paths: readonly string[]): Promise<AttachmentBatchSave>;
  /** Current progress of an attachment batch upload started with `saveAttachments`. */
  attachmentSaveState(id: string, signal?: AbortSignal): Promise<AttachmentBatchSave>;
  /** The file to offer to move off a Cloud thread's low disk: a big one the agent named in the chat. Null when there is none. */
  movableFile(threadId: string, signal?: AbortSignal): Promise<{ path: string; size: number } | null>;
  /** Puts a file in the account's cloud storage, in parts, for one too big to attach. A message carries it as a `localFile` with the path `cloud-storage:/` and its key. */
  storeFile(input: { projectId: string; name: string; file: Blob; changedAt: number; onPercent?: (percent: number) => void; signal?: AbortSignal }): Promise<{ key: string }>;
  /** A link that opens a stored file for 1 hour. */
  storedFileLink(key: string): Promise<{ url: string }>;
  /** Deletes a stored file for good. */
  deleteStoredFile(key: string): Promise<void>;
  /** Copies a shared thread into a new Local thread that starts by reading it. */
  continueShare(link: string): Promise<{ threadId: string; projectId: string }>;
  /** The signed-in Cloudroom account, for Cloudroom Connect. `blocked` says why this Mac can't use Connect. */
  connectAccount(): Promise<{ accountId: string | null; blocked?: string }>;
  /** Registers this Mac with Cloudroom Connect on cloudroom.run and returns its tunnel credential. */
  connectRegister(): Promise<CloudroomConnectRegistration>;
  /** Exports a secret-free JSON snapshot of this Cloudroom setup. */
  setupExport(): Promise<Record<string, unknown>>;
  /** Creates, updates, checks, or revokes this account's hosted setup share link. */
  setupShare(input: { action: "save" | "get" | "stop"; rotate?: boolean }): Promise<{ share: SetupShareLink | null }>;
  /** Summarizes what applying a setup bundle would change, without modifying anything. */
  setupPreview(input: { bundle: Record<string, unknown>; author?: string | null; source?: string }): Promise<SetupApplySummary>;
  /** Applies a setup bundle after one human-click approval in the Cloudroom app. */
  setupApply(input: { bundle: Record<string, unknown>; author?: string | null; source?: string }): Promise<SetupApplyResult>;
}

export interface SetupShareLink {
  url: string;
  token: string;
  updatedAt: string;
  expiresAt: string;
}

export interface ConnectorCatalogItem {
  slug: string;
  label: string;
  description: string;
  url: string;
  transport: "http" | "sse";
  authKind: "oauth" | "headers" | "none";
}

export interface ConnectorSummary {
  id: string;
  name: string;
  kind: "mcp";
  transport: "http" | "sse";
  url: string;
  authKind: "oauth" | "headers" | "none";
  status: "pending" | "connected" | "error";
  lastError: string | null;
  toolCount: number;
  headerKeys: string[];
  oauthExpiresAt: string | null;
  toolsUpdatedAt: string | null;
  updatedAt: string;
}

export interface ConnectorTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface SetupApplySummary {
  author: string | null;
  source: string | null;
  settingsCount: number;
  uiPreferencesCount: number;
  keybindingsCount: number;
  theme: string | null;
  hasInstructions: boolean;
  snippetsCount: number;
  marketplaces: string[];
  bundledPlugins: string[];
  thirdPartyPlugins: { id: string; detail: string }[];
  registrySkills: string[];
  customSkills: string[];
  cloudSetupLines: number;
  cloudRepos: string[];
  cloudMcp: string[];
  threadAccess: string | null;
  requiredEnvVars: string[];
  providers: string[];
}

export interface SetupApplyResult {
  applied: string[];
  skipped: string[];
  errors: string[];
  checklist: {
    providers: string[];
    envVars: string[];
    mcp: string[];
    notes: string[];
  };
}

export interface ThreadShare {
  url: string;
  updatedAt: string;
  autoUpdate?: boolean;
  canUpdate?: boolean;
}

/** The website a thread built. `ready`: it can go online as it is; otherwise it needs a build first. */
export interface ThreadSite {
  folder: string | null;
  builtAt: number | null;
  ready: boolean;
  /** Names for it on cloudroom.page when it's new, best first. */
  names: string[];
  /** Names it may already be online under, likeliest first. */
  online: string[];
}

export interface HostedSite {
  slug: string;
  url: string;
  target?: "r2" | "metal";
  tier?: string;
  sleepMinutes?: number;
  runtime?: string;
  visibility: "public" | "private";
  status: "active" | "grace" | "paused" | "killed";
  /** 0 until its first upload finishes. */
  deployBytes: number;
  updatedAt: string;
}

/** What tells a shared port's app from others: the folder its server runs in, null when unknown, and its page's title. */
export interface LinkedApp { folder: string | null; title: string }
/** What a shared port's link may be called, best first, or the name its app already has. `app` is null while no server runs there. */
export interface LinkName { app: LinkedApp | null; keep: string | null; names: string[] }

/** A thread's site, for the built-in browser's Publish button. */
export interface ThreadPublish {
  /** Set while the page is being published. */
  step: "building" | "uploading" | null;
  /** Why the last publish failed. `output` is the end of a failed build's log, `folder` the app that needs a build. */
  error: { code: string; message: string; output?: string; folder?: string } | null;
  /** `local`: it calls a server on the user's computer, which its visitors can't reach. `folder`: where it comes from, the `file:` address of one HTML file. */
  site: Pick<HostedSite, "slug" | "url" | "visibility" | "status"> & { updatedAt: number; local: boolean; folder?: string | null } | null;
  /** How many sites this computer's threads have online. */
  sites: number;
  /** A message was sent since the site's code, so an update may be due. */
  behind: boolean;
  /** What the card's form starts with: what the running or failed publish was asked for, else an address to offer. */
  form: { slug: string; public?: boolean };
}

/** `add_gb` more disk for a Cloud thread, the size that makes, and what that part costs, awake or asleep. */
export type MoreDisk = { add_gb: number; disk_gb: number; credits_per_day: number };

/** A thread's file and its copy in cloud storage, for the file preview's Save card. */
export interface ThreadFileSave {
  /** In bytes. Null while the file can't be read, like in a sleeping sandbox. */
  size: number | null;
  /** 0 to 100 while it uploads. */
  percent: number | null;
  /** Its name in storage once saved, until the file changes. */
  key: string | null;
  /** Why the last try failed. */
  error: string | null;
}

/** Where a file goes in cloud storage. `upload` takes its bytes. Null when the same file is there already. A dropped upload
 *  goes on from the last whole `partBytes`. */
export interface StoredFileStart {
  key: string;
  upload: string | null;
  partBytes?: number;
}

/** Progress of saving uploaded chat attachments to cloud storage. */
export interface AttachmentBatchSave {
  id: string;
  /** 0 to 99 while uploading, null once finished or failed. */
  percent: number | null;
  total: number;
  saved: number;
  keys: string[];
  error: string | null;
}

export interface RoomImportResult {
  imported: { bbThreadId: string; threadId: string; title: string }[];
  skipped: { bbThreadId: string; title: string; reason: string }[];
}

export interface NativeSession {
  harness: "claude-code" | "codex" | "pi" | "acp-hermes-agent" | "acp-antigravity" | "acp-opencode" | "acp-cursor" | "acp-grok" | "t3code" | "conductor";
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
}

export type NativeSessionBatch =
  | { harness: NativeSession["harness"]; sessions: Pick<NativeSession, "id" | "updatedAt">[]; error?: string }
  | { conductorApp: boolean };

export interface SessionImportResult {
  imported: { harness: NativeSession["harness"]; id: string; threadId: string; projectId: string; title: string }[];
  skipped: { harness: NativeSession["harness"]; id: string; title: string; reason: string }[];
}

/** `skipped` and `leftOut`: chats the listing left out, one by one when a person may expect them, else a count per reason. */
export interface NativeSessionList {
  sessions: NativeSession[];
  t3Error?: string;
  skipped?: (SessionImportResult["skipped"][number] & { updatedAt: number })[];
  leftOut?: { harness: NativeSession["harness"]; reason: string; count: number }[];
  conductorApp?: boolean;
}

export interface CloudroomThreadWorkspace {
  path: string;
  branch: string | null;
  head: string | null;
}

/** What one request of `storeFile` carries: small enough for a slow connection's five minutes, and for Connect. */
const STORED_FILE_PART_BYTES = 4 * 1024 * 1024;

export function createCloudroomArea({ transport }: CreateSdkAreaArgs): CloudroomArea {
  const request = (path: string, body?: object, signal?: AbortSignal) => transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/account${path}`, {
    method: body === undefined ? "GET" : "POST", signal,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  return {
    claudeAuth: (input, signal) => transport.readJson(request(`/claude${input?.action ? `/${input.action}` : ""}`, input?.action ? { requestId: input.requestId, ...(input.action === "complete" ? { code: input.code, state: input.state } : {}), ...(input.action === "key" ? { apiKey: input.apiKey } : {}), ...(input.action === "token" ? { token: input.token, plan: input.plan, ...(input.follow ? { follow: true } : {}), ...(input.switched ? { switched: input.switched } : {}) } : {}) } : undefined, signal)) as Promise<CloudroomCodexAuth>,
    codexAccounts: (input, signal) => transport.readJson(request("/codex-accounts", input, signal)) as Promise<CodexAccountsResult>,
    cursorAuth: (signal) => transport.readJson(request("/cursor", undefined, signal)) as Promise<CloudroomCodexAuth>,
    cursorLogin: (requestId) => transport.readJson(request("/cursor/login", { requestId })) as Promise<CloudroomCodexAuth>,
    cancelCursorLogin: (requestId) => transport.readJson(request("/cursor/cancel", { requestId })) as Promise<CloudroomCodexAuth>,
    cursorApiKey: (requestId, apiKey) => transport.readJson(request("/cursor/key", { requestId, apiKey })) as Promise<CloudroomCodexAuth>,
    cursorAccount: (input) => transport.readJson(request("/cursor/account", input)) as Promise<CloudroomCodexAuth>,
    antigravityAccount: (input) => transport.readJson(request("/antigravity", { action: "sync", ...input })) as Promise<{ connected?: boolean; email?: string | null; catalog?: string | null }>,
    antigravityAuth: (input, signal) => transport.readJson(request("/antigravity", input, signal)) as Promise<AntigravityAuthResult>,
    antigravityStatus: (signal) => transport.readJson(request("/antigravity", { action: "status" }, signal)) as Promise<{ connected?: boolean; email?: string | null }>,
    piApiKey: (provider, apiKey) => transport.readJson(request("/pi/key", { provider, apiKey })) as Promise<{ providers: string[] }>,
    codexAuth: (signal) => transport.readJson(request("/codex", undefined, signal)) as Promise<CloudroomCodexAuth>,
    codexLogin: (requestId) => transport.readJson(request("/codex/login", { requestId })) as Promise<CloudroomCodexAuth>,
    cancelCodexLogin: (requestId) => transport.readJson(request("/codex/cancel", { requestId })) as Promise<CloudroomCodexAuth>,
    githubAuth: (signal) => transport.readJson(request("/github", undefined, signal)) as Promise<CloudroomGithubAuth>,
    copyMacGithub: (expectedLogin) => transport.readJson(request("/github/mac", expectedLogin ? { expectedLogin } : {})) as Promise<CloudroomGithubAuth>,
    repoSuggestions: (signal) => transport.readJson(request("/repo-suggestions", undefined, signal)) as Promise<{ githubConnected: boolean; repos: RepoSuggestion[] }>,
    macRepoSuggestions: (signal) => transport.readJson(request("/repo-suggestions/mac", undefined, signal)) as Promise<{ repos: RepoSuggestion[] }>,
    gitlabConnection: (action,signal) => transport.readJson(request("/gitlab",{action},signal)) as Promise<GitlabConnection>,
    gitlabCheck: (repo,signal) => transport.readJson(request("/gitlab/check",{repo},signal)) as Promise<{accessible:boolean}>,
    addGitlabRepo: (input) => transport.readJson(request("/repo-suggestions/gitlab",input)) as Promise<{projectId:string}>,
    addGithubRepo: (input) => transport.readJson(request("/repo-suggestions/github", input)) as Promise<{ projectId: string }>,
    projectSuggestion: (input, signal) => transport.readJson(request("/project-suggestion", input, signal)) as Promise<{ projectId: string | null }>,
    gpuOffer: (input, signal) => transport.readJson(request("/gpu-offer", input, signal)) as Promise<{ offer: { label: string; title: string; note: string } | null }>,
    acceptGpuOffer: (input) => transport.readJson(request("/gpu-offer/accept", input)) as Promise<{ ok: boolean }>,
    loopOffer: (input, signal) => transport.readJson(request("/loop-offer", input, signal)) as Promise<{ offer: { say: string } | null }>,
    answerMemoryOffer: (input) => transport.readJson(request("/memory-offer", input)) as Promise<{ ok: boolean }>,
    cpuOffer: (input, signal) => transport.readJson(request("/cpu-offer", input, signal)) as Promise<{ cpus?: number; againMs?: number }>,
    answerCpuOffer: (input) => transport.readJson(request("/cpu-offer/answer", input)) as Promise<{ ok: boolean }>,
    moreDisk: (input, signal) => transport.readJson(request("/more-disk", input, signal)) as Promise<{ offer: MoreDisk | null }>,
    refusalCheck: (input, signal) => transport.readJson(request("/refusal-check", input, signal)) as Promise<{ refused: boolean }>,
    promptSuggestion: (input, signal) => transport.readJson(request("/prompt-suggestion", input, signal)) as Promise<{ suggestion: string | null }>,
    promptSuggestionModel: (signal) => transport.readJson(request("/prompt-suggestion/model", undefined, signal)) as Promise<{ model: string | null }>,
    linkName: (input) => transport.readJson(request("/link-name", input)) as Promise<LinkName>,
    promptSuggestionEvent: (input) => transport.readJson(request("/prompt-suggestion/event", input)) as Promise<{ ok: boolean }>,
    skillSuggestion: (input, signal) => transport.readJson(request("/skill-suggestion", input, signal)) as Promise<{ suggestion: { name: string; what: string; count: number; prompt: string } | null }>,
    skillSuggestionEvent: (input) => transport.readJson(request("/skill-suggestion/event", input)) as Promise<{ ok: boolean }>,
    reviewOffer: (input, signal) => transport.readJson(request("/review-offer", input, signal)) as Promise<{ offer: boolean }>,
    reviewOfferEvent: (input) => transport.readJson(request("/review-offer/event", input)) as Promise<{ off: boolean }>,
    startReview: (input) => transport.readJson(request("/review-offer/start", input)) as Promise<{ ok: boolean }>,
    searchRank: (input, signal) => transport.readJson(request("/search-rank", input, signal)) as Promise<{ probabilities: Record<string, number> | null; ranked: string[] }>,
    deepSearch: (input, signal) => transport.readJson(request("/deep-search", input, signal)) as Promise<{ threads: ThreadListEntry[] }>,
    projectBranches: (projectId, signal) => transport.readJson(request(`/project-branches?project=${encodeURIComponent(projectId)}`, undefined, signal)) as Promise<{defaultBranch:string|null;branches:string[]}>,
    githubBranches: (projectId, signal) => transport.readJson(request(`/github-branches?project=${encodeURIComponent(projectId)}`, undefined, signal)) as Promise<{ defaultBranch: string | null; branches: string[] }>,
    githubLogin: (requestId, options) => transport.readJson(request("/github/login", { requestId, ...(options?.mode ? { mode: options.mode } : {}), ...(options?.envId ? { envId: options.envId } : {}) })) as Promise<CloudroomCodexAuth>,
    cancelGithubLogin: (requestId) => transport.readJson(request("/github/cancel", { requestId })) as Promise<CloudroomCodexAuth>,
    githubAccount: (signal) => transport.readJson(request("/github/account", undefined, signal)) as Promise<CloudroomGithubAccount | null>,
    disconnectGithub: () => transport.readVoid(request("/github/disconnect", {})),
    disconnectAgent: (providerId, input = {}) => transport.readVoid(request(`/agents/${encodeURIComponent(providerId)}/disconnect`, input)),
    restoreAgent: (providerId) => transport.readVoid(request(`/agents/${encodeURIComponent(providerId)}/restore`, {})),
    checkPreviews: () => transport.readVoid(request("/previews/check", {})),
    status: (signal) => transport.readJson(request("", undefined, signal)) as Promise<CloudroomStatus>,
    submitSignInCode: (code) => transport.readVoid(request("/sign-in-code", { code })),
    signIn: (input = {}) => transport.readJson(request("/sign-in", input)) as Promise<{ url: string }>,
    connect: (input) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })),
    cancel: () => transport.readVoid(request("/cancel", {})),
    setMacAccess: (access) => transport.readVoid(request("/mac-access", typeof access === "boolean" ? { enabled: access } : { level: access })),
    setCopyLogins: (enabled) => transport.readVoid(request("/copy-logins", { enabled })),
    hermesSignIn: (provider, apiKey) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/mac/hermes-login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider, apiKey }) })),
    copyLoginsNow: () => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/mac/logins`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })),
    requestDeepapiConsent: (thread, id, signal) => transport.readJson(request("/deepapi-consent", { thread, id }, signal)) as Promise<{ approved: boolean }>,
    setDeepapi: (change) => transport.readVoid(request("/deepapi", change)),
    environment: (signal, envId) => transport.readJson(request(envId ? `/environment?envId=${encodeURIComponent(envId)}` : "/environment", undefined, signal)) as Promise<CloudEnvironment>,
    updateEnvironment: (change) => transport.readJson(request("/environment", change)) as Promise<CloudEnvironment>,
    autoDelete: (signal) => transport.readJson(request("/auto-delete", undefined, signal)) as Promise<AutoDeleteSetting>,
    vps: (signal) => transport.readJson(request("/vps", undefined, signal)) as Promise<CloudVps>,
    vpsAction: (input) => transport.readJson(request("/vps", input)) as Promise<CloudVps | { code: string; expiresAt: number; command: string } | { ok: true }>,
    automations: (input) => transport.readJson(request("/automations", input)) as Promise<CloudAutomationResponse>,
    tokenUsage: (input) => transport.readJson(request("/token-usage", input)) as Promise<TokenUsageResponse>,
    snippets: (input) => transport.readJson(request("/snippets", input)),
    org: (input) => transport.readJson(request("/org", input)),
    answerTeamScript: (input) => transport.readJson(request("/team-script", input)),
    setTeamSetup: (input) => transport.readJson(request("/team-setup", input)),
    teamKey: (input) => transport.readJson(request("/team-key", input)),
    connectors: (input, signal) => transport.readJson(request("/connectors", input, signal)),
    projectShares: (input) => transport.readJson(request("/project-shares", input)),
    director: (input) => transport.readJson(request("/director", input)),
    gpu: (input) => transport.readJson(request("/gpu", input)),
    hosting: (input) => transport.readJson(request("/hosting", input)),
    storage: (input) => transport.readJson(request("/storage", input)),
    phonePush: (input) => transport.readJson(request("/push", input)),
    quietNudge: (input = {}) => transport.readJson(request("/quiet-nudge", input)) as Promise<{ nudge: { title: string; body: string; threadId: string; say: string | null } | null }>,
    inference: () => transport.readJson(request("/inference", {})),
    uncensored: (input = {}) => transport.readJson(request("/uncensored", input)) as Promise<CloudroomUncensoredStatus>,
    localModels: (signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models`, { signal })) as Promise<LocalModelsSnapshot>,
    localModelDownloads: (signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models/downloads`, { signal })) as Promise<LocalModelDownloadSnapshot[]>,
    downloadLocalModel: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "download", ...input }) })) as Promise<LocalModelDownloadSnapshot[]>,
    cancelLocalModelDownload: (modelId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel", ...(modelId ? { modelId } : {}) }) })) as Promise<LocalModelDownloadSnapshot[]>,
    ackLocalModelDownload: (modelId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "ack", ...(modelId ? { modelId } : {}) }) })) as Promise<LocalModelDownloadSnapshot[]>,
    useLocalModel: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/local-models/download`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "use", ...input }) })) as Promise<LocalModelUseResult>,
    setAutoDelete: (days) => transport.readJson(request("/auto-delete", { days })) as Promise<AutoDeleteSetting>,
    threadAccess: (signal) => transport.readJson(request("/thread-access", undefined, signal)) as Promise<{ level: ThreadAccessLevel }>,
    setThreadAccess: (level) => transport.readJson(request("/thread-access", { level })) as Promise<{ level: ThreadAccessLevel }>,
    macVariables: (signal) => transport.readJson(request("/environment/mac", undefined, signal)) as Promise<{ names: string[] }>,
    importMacVariables: (names, envId) => transport.readJson(request("/environment/mac", envId ? { names, envId } : { names })) as Promise<CloudEnvironment>,
    cloudSkills: (signal) => transport.readJson(request("/skills", undefined, signal)) as Promise<CloudSkills>,
    setCloudSkills: (change) => transport.readJson(request("/skills", change)) as Promise<CloudSkills>,
    macClis: (signal) => transport.readJson(request("/clis", undefined, signal)) as Promise<{ clis: MacCli[] }>,
    macMcpServers: (signal, envId) => transport.readJson(request(envId ? `/mcp?envId=${encodeURIComponent(envId)}` : "/mcp", undefined, signal)) as Promise<{ servers: MacMcpServer[] }>,
    setCloudMcp: (change) => transport.readJson(request("/mcp", change)) as Promise<CloudEnvironment>,
    startMcpSignIn: (name) => transport.readJson(request("/mcp/sign-in", { name })) as Promise<{ url: string }>,
    runOnVm: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/vm/run`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<{ code: number | null; stdout: string; stderr: string; truncated: boolean }>,
    logout: () => transport.readVoid(request("/logout", {})),
    threadStatus: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}`, { signal })) as Promise<CloudroomThreadStatus | null>,
    usage: (view) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/account/usage${view ? `?view=${encodeURIComponent(view)}` : ""}`)) as Promise<CloudroomUsage>,
    threadCredits: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/credits`, { signal })) as Promise<CloudroomThreadCredits>,
    threadWorkspace: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/workspace`, { signal })) as Promise<CloudroomThreadWorkspace | null>,
    teleport: (threadId, action = "start", choice) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action, ...choice }) })) as Promise<TeleportProgress & { deferred?: boolean }>,
    teleportCheck: (threadId, choice) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "check", ...choice }) })) as Promise<{ model: string; reasoning: string; warnings: string[] }>,
    teleportStatus: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { signal })) as Promise<TeleportProgress | null>,
    teleportLocal: (threadId, options) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "local", ...options }) })) as Promise<{ conflicts: number; deferred?: boolean }>,
    moveToSandbox: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "move" }) })) as Promise<TeleportProgress>,
    copyToMac: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/teleport`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "copy" }) })) as Promise<{ branch: string }>,
    openCloudFile: (threadId, path) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/open-file`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) })) as Promise<{ path: string }>,
    importBb: (hostId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/bb`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId }) })) as Promise<RoomImportResult>,
    async *scanNativeSessions(signal) {
      const response = await transport.resolve(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/sessions`, {
        headers: { Accept: "application/x-ndjson" }, signal,
      }));
      if (!response.headers.get("content-type")?.includes("application/x-ndjson")) {
        // An older server still returns one JSON list.
        const list: NativeSessionList = await response.json();
        for (const harness of new Set(list.sessions.map(s => s.harness))) {
          yield { harness, sessions: list.sessions.filter(s => s.harness === harness) };
        }
        if (list.t3Error) yield { harness: "t3code", sessions: [], error: list.t3Error };
        yield { conductorApp: !!list.conductorApp };
        return;
      }
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) throw new Error("Chat search stopped early. Try again.");
          const lines = (pending + value).split("\n");
          pending = lines.pop()!;
          for (const line of lines) {
            if (!line.trim()) continue;
            const batch: NativeSessionBatch = JSON.parse(line);
            yield batch;
            if ("conductorApp" in batch) return;
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
    nativeSessions: (signal, claudeConfigDir) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/sessions${claudeConfigDir ? `?claudeConfigDir=${encodeURIComponent(claudeConfigDir)}` : ""}`, { signal })) as Promise<NativeSessionList>,
    importSessions: (hostId, sessions, claudeConfigDir, allOrNothing) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/sessions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId, sessions, claudeConfigDir, allOrNothing }) })) as Promise<SessionImportResult>,
    conductorExport: (path) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/conductor-export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path }) })) as Promise<{ sessions: NativeSession[] }>,
    importConductorExport: (hostId, path) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/import/conductor-export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ hostId, path }) })) as Promise<SessionImportResult>,
    exportableChats: (signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/export`, { signal })) as Promise<{ threads: { target: "local" | "cloud"; updatedAt: number }[] }>,
    exportChats: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<{ folder: string; count: number }>,
    reportBug: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/bug-reports`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<{ sent: boolean }>,
    retryCopy: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/retry-copy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })) as Promise<{ status?: "cloning" | "copied" | "folder_not_empty" }>,
    continueFromCopy: (threadId) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/from-copy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })),
    threadShare: (threadId, signal, fresh) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share${fresh ? "?fresh=1" : ""}`, { signal })) as Promise<ThreadShare | null>,
    shareThread: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "save" }) })) as Promise<ThreadShare>,
    setShareAutoUpdate: (threadId, enabled) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "auto-update", enabled }) })) as Promise<ThreadShare>,
    stopSharingThread: (threadId) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "stop" }) })),
    threadSite: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/site`, { signal })) as Promise<ThreadSite>,
    publishThreadSite: (threadId, input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/site`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<HostedSite>,
    threadPublish: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/publish`, { signal })) as Promise<ThreadPublish>,
    publishable: (threadId, urls) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/publishable?${new URLSearchParams(urls.map((url) => ["url", url]))}`)) as Promise<{ url: string; needsBuild: boolean; slug?: string } | false | null>,
    publishPage: (threadId, input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/publish`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<ThreadPublish>,
    threadFileSave: (threadId, path, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/save-file?${new URLSearchParams({ path })}`, { signal })) as Promise<ThreadFileSave>,
    saveThreadFile: (threadId, path, move) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/save-file`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path, move }) })) as Promise<ThreadFileSave>,
    saveAttachments: (projectId, paths) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/save-attachments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId, paths }) })) as Promise<AttachmentBatchSave>,
    attachmentSaveState: (id, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/save-attachments/${encodeURIComponent(id)}`, { signal })) as Promise<AttachmentBatchSave>,
    movableFile: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/movable-file`, { signal })) as Promise<{ path: string; size: number } | null>,
    storeFile: async ({ file, onPercent, signal, ...input }) => {
      const call = (path: string, init: RequestInit) => transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/stored-files${path}`, { ...init, signal });
      const { key, upload, partBytes = file.size } = await transport.readJson(call("", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...input, size: file.size }) })) as StoredFileStart;
      for (let at = 0, drops = 0; upload !== null && at < file.size; onPercent?.(at / file.size * 100)) {
        try {
          await transport.readVoid(call(`/${upload}?at=${at}`, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: file.slice(at, at + STORED_FILE_PART_BYTES) }));
          at = Math.min(at + STORED_FILE_PART_BYTES, file.size);
          if (at % partBytes === 0) drops = 0;
        } catch (error) {
          drops += 1;
          if (signal?.aborted || drops > 2) throw error;
          await new Promise((resolve) => setTimeout(resolve, drops * 2_000));
          at -= at % partBytes;
        }
      }
      return { key };
    },
    storedFileLink: (key) => transport.readJson(request("/storage", { action: "storage-link", key })) as Promise<{ url: string }>,
    deleteStoredFile: (key) => transport.readVoid(request("/storage", { action: "storage-delete", key })),
    continueShare: (link) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/shares/continue`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ link }) })) as Promise<{ threadId: string; projectId: string }>,
    connectAccount: () => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/connect`)) as Promise<{ accountId: string | null; blocked?: string }>,
    connectRegister: () => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/connect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })) as Promise<CloudroomConnectRegistration>,
    retryStart: (threadId) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/retry-start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })),
    retryHermes: (threadId) => transport.readVoid(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/retry-hermes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })),
    takeEdits: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/take`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })) as Promise<{ message: string }>,
    clearDisk: (threadId) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/clear-disk`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })) as Promise<{ freedBytes: number }>,
    diskUse: (threadId, signal) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/disk-use`, { signal })) as Promise<{ folders: { path: string; bytes: number; cache: boolean }[]; cacheBytes: number }>,
    setupExport: () => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/setup/export`)) as Promise<Record<string, unknown>>,
    setupShare: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/setup/share`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<{ share: SetupShareLink | null }>,
    setupPreview: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/setup/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<SetupApplySummary>,
    setupApply: (input) => transport.readJson(transport.fetch(`${transport.baseUrl}/api/v1/cloudroom/setup/apply`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) })) as Promise<SetupApplyResult>,
  };
}
