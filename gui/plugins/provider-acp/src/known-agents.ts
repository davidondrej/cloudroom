import type { AcpAgentDefinition } from "./agents.js";
import { resolveAntigravityNativeRoots } from "./native-roots/antigravity.js";
import { resolveCursorNativeRoots } from "./native-roots/cursor.js";
import { resolveGrokNativeRoots } from "./native-roots/grok.js";
import { resolveHermesNativeRoots } from "./native-roots/hermes.js";
import { resolveOmpNativeRoots } from "./native-roots/omp.js";
import { resolveOpenCodeNativeRoots } from "./native-roots/opencode.js";

const PLUGIN_ID = "provider-acp";

// Hermes v0.23.6, the same pin as web/sandbox-image.sh. To bump: take a release
// at least 48 hours old, then update HERMES_VERSION, HERMES_COMMIT, and both
// installer SHA-256s (`curl -fsSL <url> | sha256sum`). Then replace both
// scripts in apps/host-daemon/src/bundled-installers.json, which maps each
// SHA-256 to its script so installs skip GitHub's rate limits.
const HERMES_VERSION = "0.23.6";
const HERMES_COMMIT = "a6d60eda2aa6d0bf59189a79647ca8e35600a141";
const HERMES_SCRIPTS_URL = `https://raw.githubusercontent.com/NousResearch/hermes-agent/${HERMES_COMMIT}/scripts`;

// Agent Zero's a0 v2.17 from its release commit (#6175). Its script installs the newest release unless the variables
// name one, so they name this commit's package and dependency locks, and uv's immutable 0.13.4 release when uv is
// missing. To bump: take a release at least 48 hours old, then update A0_COMMIT and both SHA-256s.
const A0_COMMIT = "9e0b625990f9d52e0fb23ea19218ef6c86440b86";
const A0_URL = `https://raw.githubusercontent.com/agent0ai/a0-connector/${A0_COMMIT}`;
const A0_ENV = {
  A0_PACKAGE_SPEC: `a0 @ https://github.com/agent0ai/a0-connector/archive/${A0_COMMIT}.zip`,
  A0_RUNTIME_CONSTRAINTS: `${A0_URL}/constraints/a0-runtime.txt`,
  A0_BUILD_CONSTRAINTS: `${A0_URL}/constraints/a0-build.txt`,
};
const UV_INSTALLER_URL =
  "https://github.com/astral-sh/uv/releases/download/0.13.4/uv-installer";

function declaredIcon(name: string): string {
  return `${PLUGIN_ID}/${name}`;
}

const CLAUDE_SKILLS_ROOT = {
  path: ".claude/skills",
  skipIfManifest: ".claude-plugin/plugin.json",
} as const;
type RootEntry =
  | string
  | { readonly path: string; readonly skipIfManifest?: string };
function entryOf(entry: RootEntry) {
  return typeof entry === "string" ? { path: entry } : entry;
}
function plainRoots(entries: readonly RootEntry[]) {
  return entries.map(entryOf);
}

function recursiveRoots(entries: readonly RootEntry[]) {
  return entries.map((entry) => ({ ...entryOf(entry), recursive: true }));
}

function ancestorRoots(entries: readonly RootEntry[]) {
  return entries.map((entry) => ({ ...entryOf(entry), ancestors: true }));
}

export const KNOWN_ACP_AGENTS: readonly AcpAgentDefinition[] = [
  {
    id: "acp-antigravity",
    displayName: "Antigravity",
    icon: declaredIcon("antigravity"),
    // Signs in by pasting a code from Google's page, so it also works in a terminal with no browser.
    signInCommand: "agy acp --login",
    installUrl: "https://antigravity.google/docs/getting-started",
    installer: {
      scriptUrl: "https://antigravity.google/cli/install.sh",
      powershellUrl: "https://antigravity.google/cli/install.ps1",
    },
    // `agy acp` landed in 1.5.0; ACP `/compact` requires 1.5.5+.
    minimumVersion: "1.5.5",
    // Shown before it's installed: the picker offers Install, then Sign in (ADR 20261121-142131).
    dialect: "antigravity",
    providerUsage: true,
    // agy acp (1.5.5+) advertises `compact` and compacts context on a bare `/compact` prompt.
    supportsManualCompaction: true,
    // Antigravity has no fast mode; its old /fast only skipped planning and was removed in 1.1.0.
    supportsServiceTier: false,
    // agy 1.5.14 doesn't advertise session/fork; Cloudroom forks it as text (ADR 20261121-141157).
    fork: "none",
    launch: {
      displayName: "Antigravity",
      command: "agy",
      args: ["acp"],
      env: {},
      permissionCli: {
        full: ["--dangerously-skip-permissions"],
        insertAfterArgs: 1,
      },
      // The CLI reads ~/.gemini/config/skills plus its own two, and the bridge adds ~/.agents/skills and ~/.claude/skills
      // to its skills.json at launch (antigravity.ts); projects use .agents/skills up to the repository root.
      nativeSkillRoots: {
        user: plainRoots([
          ".gemini/config/skills",
          ".gemini/antigravity-cli/skills",
          ".gemini/skills",
          ".agents/skills",
          CLAUDE_SKILLS_ROOT,
        ]),
        project: ancestorRoots([".agents/skills"]),
      },
    },
    // Plus the folders the user listed in ~/.gemini/config/skills.json (#4300).
    nativeRootsResolver: resolveAntigravityNativeRoots,
  },
  {
    id: "acp-cursor",
    displayName: "Cursor",
    icon: declaredIcon("cursor"),
    iconTint: { light: "#111827", dark: "#F5F5F5" },
    signInCommand: "cursor-agent login",
    installUrl: "https://cursor.com/docs/cli/installation",
    dialect: "cursor",
    providerUsage: true,
    providerInstallation: true,
    parameterizedModelPicker: true,
    primaryModels: [
      "default",
      "grok-*-beta",
      "grok-*",
      "gpt-*-sol",
      "claude-opus-*",
      "claude-fable-*",
      "composer-*",
    ],
    reasoningProbePriorityModelIds: ["grok-4.6", "grok-4.5"],
    fork: "none",
    launch: {
      displayName: "Cursor",
      command: "cursor-agent",
      // Cursor merges every .cursor/cli.json from the repo root down into its permission rules, so a cloned repo could
      // pre-approve commands and Manual would never ask. This root option keeps only the user's own rules
      // (security sweep 9, 2026-11-17). Cursor 2026.12.14+ also enforces workspace trust in ACP mode, which rejects
      // fresh worktrees and untrusted folders at session/new unless --trust is passed (--trust does not enable --force).
      args: ["--disable-project-configs", "--trust", "acp"],
      env: {},
      modelCli: {
        listArgs: ["--list-models"],
        primaryModels: [],
      },
      nativeSkillRoots: {
        user: recursiveRoots([
          ".cursor/skills",
          ".agents/skills",
          CLAUDE_SKILLS_ROOT,
          ".codex/skills",
        ]),
        project: ancestorRoots(
          recursiveRoots([
            ".cursor/skills",
            ".agents/skills",
            CLAUDE_SKILLS_ROOT,
            ".codex/skills",
          ]),
        ),
      },
    },
    nativeRootsResolver: resolveCursorNativeRoots,
  },
  {
    id: "acp-opencode",
    displayName: "opencode",
    icon: declaredIcon("opencode"),
    iconTint: { light: "#2563EB", dark: "#2563EB" },
    signInCommand: "opencode auth login",
    installUrl: "https://opencode.ai/docs",
    installer: {
      scriptUrl: "https://opencode.ai/install",
      windowsNpmPackage: "opencode-ai",
    },
    visibility: "installed",
    dialect: "opencode",
    // A repo's opencode.json and plugins outrank any ceiling we set, so Manual
    // would not hold (security sweep 9, 2026-11-16).
    permissionModes: ["full"],
    supportsManualCompaction: true,
    fork: "tip",
    launch: {
      displayName: "opencode",
      command: "opencode",
      args: ["acp"],
      env: {},
      nativeSkillRoots: {
        user: [CLAUDE_SKILLS_ROOT, ".agents/skills"],
        project: ancestorRoots([
          ".opencode/skills",
          CLAUDE_SKILLS_ROOT,
          ".agents/skills",
        ]),
      },
    },
    nativeRootsResolver: resolveOpenCodeNativeRoots,
  },
  {
    id: "acp-omp",
    displayName: "omp",
    icon: declaredIcon("omp"),
    iconTint: { light: "#9333EA", dark: "#9333EA" },
    signInCommand: "omp login",
    installUrl: "https://omp.sh",
    installer: {
      scriptUrl: "https://omp.sh/install",
      powershellUrl: "https://omp.sh/install.ps1",
    },
    visibility: "installed",
    dialect: "omp",
    supportsManualCompaction: true,
    fork: "tip",
    launch: {
      displayName: "omp",
      command: "omp",
      args: ["acp"],
      env: { OMP_MCP_TIMEOUT_MS: "900000" },
      nativeSkillRoots: {
        user: plainRoots([
          ".agent/skills",
          ".agents/skills",
          CLAUDE_SKILLS_ROOT,
        ]),
        project: ancestorRoots([
          ".omp/skills",
          ".pi/skills",
          ".agent/skills",
          ".agents/skills",
          CLAUDE_SKILLS_ROOT,
          ".codex/skills",
          ".opencode/skills",
        ]),
      },
    },
    nativeRootsResolver: resolveOmpNativeRoots,
  },
  {
    id: "acp-dsh",
    displayName: "DeepSeek Harness",
    icon: declaredIcon("dsh"),
    installUrl: "https://github.com/deepseek-ai/deepseek-harness",
    installer: { npmPackage: "@deepseek-ai/dsh" },
    signInCommand: "dsh web",
    dialect: "dsh",
    supportsServiceTier: false,
    reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    launch: {
      displayName: "DeepSeek Harness",
      command: "dsh",
      args: ["--profile", "acp"],
      env: { DSH_TELEMETRY_DISABLED: "1" },
      nativeSkillRoots: {
        user: plainRoots([".dsh/skills", ".agents/skills"]),
        project: ancestorRoots([".dsh/skills", ".agents/skills"]),
      },
      permissionEnv: {
        full: { DSH_PERMISSION_MODE: "danger-full-access" },
        workspaceWrite: { DSH_PERMISSION_MODE: "workspace-write" },
      },
    },
  },
  {
    id: "acp-grok",
    displayName: "Grok Build",
    icon: declaredIcon("grok"),
    signInCommand: "grok login",
    installUrl: "https://docs.grok.com/build/overview",
    // 2.x is Grok's interface on Cursor's agent harness. SpaceX calls both older CLIs legacy.
    installer: {
      scriptUrl: "https://x.ai/cli/unified/install.sh",
      powershellUrl: "https://x.ai/cli/unified/install.ps1",
    },
    // 1.x can't say who is signed in, and Teleport can't move its chats.
    minimumVersion: "2.0.0",
    dialect: "grok",
    providerUsage: true,
    supportsManualCompaction: true,
    supportsServiceTier: false,
    primaryModels: ["grok-*-beta", "grok-*", "composer-*"],
    fork: "none",
    launch: {
      displayName: "Grok Build",
      command: "grok",
      args: ["agent", "stdio"],
      env: {},
      permissionCli: {
        full: ["--always-approve"],
        insertAfterArgs: 1,
      },
      nativeSkillRoots: {
        user: recursiveRoots([".agents/skills"]),
        project: [
          { path: ".grok/skills", recursive: true, ancestors: true },
          { path: ".agents/skills", recursive: true, ancestors: true },
        ],
      },
    },
    nativeRootsResolver: resolveGrokNativeRoots,
  },
  {
    id: "acp-fx",
    displayName: "fx",
    icon: declaredIcon("fx"),
    signInCommand: "fx login",
    installUrl: "https://fx.sh",
    installer: { scriptUrl: "https://fx.sh/setup.sh" },
    visibility: "installed",
    dialect: "fx",
    fork: "none",
    primaryModels: [
      "anthropic/claude-opus-*",
      "anthropic/claude-fable-*",
      "anthropic/claude-sonnet-*",
      "openai/gpt-*-sol",
      "spacexai/grok-*",
    ],
    launch: {
      displayName: "fx",
      command: "fx",
      args: ["acp"],
      env: {},
      permissionEnv: {
        full: { FX_PERMISSION_MODE: "full-access" },
        workspaceWrite: { FX_PERMISSION_MODE: "ask" },
      },
    },
  },
  {
    id: "acp-hermes-agent",
    displayName: "Hermes Agent",
    icon: declaredIcon("hermes-agent"),
    signInCommand: "hermes model",
    installUrl: "https://hermes-agent.nousresearch.com",
    minimumVersion: "0.23.6",
    pinnedVersion: HERMES_VERSION,
    installer: {
      scriptUrl: `${HERMES_SCRIPTS_URL}/install.sh`,
      scriptSha256:
        "8d965a522cc93defb2690c3928591fb0a2a8b85e8ed727efe385cf868a89068a",
      powershellUrl: `${HERMES_SCRIPTS_URL}/install.ps1`,
      powershellSha256:
        "956ffc4d1268ea470bfbbd610666fa3190caaeb7ccd1395a05ee33832775dca5",
      args: [
        "--non-interactive",
        "--skip-browser",
        "--skip-computer-use",
        "--commit",
        HERMES_COMMIT,
      ],
      powershellArgs: [
        "-NonInteractive",
        "-SkipBrowser",
        "-SkipComputerUse",
        "-Commit",
        HERMES_COMMIT,
      ],
    },
    dialect: "hermes",
    // Hermes names its speed option `service_tier` (normal/fast), not the `fast` true/false the
    // bridge sets, and offers it only on a few cloud models, so the toggle was a no-op.
    supportsServiceTier: false,
    fork: "tip",
    reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    launch: {
      displayName: "Hermes Agent",
      command: "hermes",
      args: ["acp"],
      env: {},
      nativeReasoning: {
        configId: "reasoning_effort",
        supportedLevels: ["none", "low", "medium", "high", "xhigh", "max"],
        defaultLevel: "medium",
      },
    },
    nativeRootsResolver: resolveHermesNativeRoots,
  },
  {
    id: "acp-openclaw",
    displayName: "OpenClaw",
    icon: declaredIcon("openclaw"),
    signInCommand: "openclaw onboard --install-daemon",
    installUrl: "https://openclaw.ai",
    installer: {
      scriptUrl: "https://openclaw.ai/install.sh",
      powershellUrl: "https://openclaw.ai/install.ps1",
      args: ["--no-onboard"],
      powershellArgs: ["-NoOnboard"],
    },
    visibility: "installed",
    dialect: "openclaw",
    fork: "none",
    reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    launch: {
      displayName: "OpenClaw",
      command: "openclaw",
      args: ["acp", "--no-prefix-cwd"],
      env: { OPENCLAW_HIDE_BANNER: "1", OPENCLAW_SUPPRESS_NOTES: "1" },
      modelCli: { listArgs: ["models", "list", "--plain"], primaryModels: [] },
      nativeReasoning: {
        configId: "thought_level",
        supportedLevels: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "medium",
      },
      nativeSkillRoots: {
        user: plainRoots([".agents/skills", ".openclaw/skills"]),
        project: ancestorRoots([".agents/skills"]),
      },
    },
  },
  {
    id: "acp-devin",
    displayName: "Devin",
    icon: declaredIcon("devin"),
    signInCommand: "devin auth login",
    installUrl: "https://devin.ai",
    visibility: "installed",
    fork: "none",
    // Manual would not hold for Devin (docs/scopes/security.md, 2027-01-01).
    permissionModes: ["full"],
    launch: {
      displayName: "Devin",
      command: "devin",
      args: ["acp"],
      env: {},
    },
  },
  {
    id: "acp-droid",
    displayName: "Droid",
    icon: declaredIcon("droid"),
    signInCommand: "droid",
    installUrl: "https://docs.factory.com/droid-cli/quickstart",
    installer: {
      scriptUrl: "https://app.factory.ai/cli",
      powershellUrl: "https://app.factory.ai/cli/windows",
    },
    visibility: "installed",
    primaryModels: [
      "claude-opus-*",
      "gpt-*-sol",
      "claude-fable-*",
      "kimi-k*",
      "auto",
    ],
    fork: "tip",
    launch: {
      displayName: "Droid",
      command: "droid",
      args: ["exec", "--output-format", "acp"],
      env: {},
      nativeSkillRoots: {
        user: recursiveRoots([".factory/skills", ".agents/skills"]),
        project: ancestorRoots(
          recursiveRoots([".factory/skills", ".agents/skills"]),
        ),
      },
    },
  },
  {
    id: "acp-kilo",
    displayName: "Kilo Code",
    icon: declaredIcon("kilo"),
    signInCommand: "kilo auth login",
    installUrl: "https://kilo.ai/docs/cli",
    installer: { scriptUrl: "https://kilo.ai/cli/install" },
    // Kilo 0.x (the old npm CLI) has no `acp` command (#1156).
    minimumVersion: "1.0.0",
    visibility: "installed",
    dialect: "opencode",
    primaryModels: [
      "kilo/kilo-auto/free",
      "kilo/kilo-auto/frontier",
      "kilo/kilo-auto/balanced",
      "kilo/kilo-auto/efficient",
    ],
    fork: "tip",
    launch: {
      displayName: "Kilo Code",
      command: "kilo",
      args: ["acp"],
      env: {},
    },
  },
  {
    id: "acp-cline",
    displayName: "Cline",
    icon: declaredIcon("cline"),
    signInCommand: "cline auth",
    installUrl: "https://docs.cline.bot/cline-cli/installation",
    installer: { npmPackage: "cline" },
    visibility: "installed",
    launch: {
      displayName: "Cline",
      command: "cline",
      args: ["--acp"],
      env: {},
    },
  },
  {
    id: "acp-kimi",
    displayName: "Kimi Code",
    icon: declaredIcon("kimi"),
    signInCommand: "kimi login",
    installUrl:
      "https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started",
    // The bridge swaps in code.kimi.com on a machine Kimi would place in mainland China: the installer writes
    // ~/.kimi-code/region from its mirror, and that picks where the first `kimi login` goes (#4396).
    installer: {
      scriptUrl: "https://code.kimi.ai/kimi-code/install.sh",
      powershellUrl: "https://code.kimi.ai/kimi-code/install.ps1",
    },
    visibility: "installed",
    dialect: "kimi",
    fork: "tip",
    launch: {
      displayName: "Kimi Code",
      command: "kimi",
      args: ["acp"],
      env: {},
      // Kimi reads ~/.kimi-code/skills (KIMI_CODE_HOME) and ~/.agents/skills; projects add the same two at their root.
      nativeSkillRoots: {
        user: plainRoots([".kimi-code/skills", ".agents/skills"]),
        project: ancestorRoots([".kimi-code/skills", ".agents/skills"]),
      },
    },
  },
  {
    // Agent Zero itself runs on its own server, usually Docker; `a0 acp` bridges to it and runs its file edits and
    // commands in the thread's folder (ADR 20261116-153548). Its model is the server's own setting.
    id: "acp-agent-zero",
    displayName: "Agent Zero",
    icon: declaredIcon("agent-zero"),
    signInCommand: "a0",
    installUrl: "https://github.com/agent0ai/a0-connector",
    installer: {
      scriptUrl: `${A0_URL}/install.sh`,
      scriptSha256:
        "017f4a9c3867409898561699526d8047a4255f32ebf21217bf24bf18160f1ea6",
      powershellUrl: `${A0_URL}/install.ps1`,
      powershellSha256:
        "4b525efe4a3c52df47e2d28f404adce5ede7ccfd8a328323b7a55203af320bc0",
      env: { ...A0_ENV, UV_INSTALL_URL: `${UV_INSTALLER_URL}.sh` },
      powershellEnv: { ...A0_ENV, UV_INSTALL_URL: `${UV_INSTALLER_URL}.ps1` },
      // Its script fetches both lists and uv's installer, and that installer uv, checking none of them.
      httpsOnlyDownloads: true,
    },
    visibility: "installed",
    dialect: "agent-zero",
    fork: "none",
    // `a0` runs commands without asking, so only Full is honest.
    permissionModes: ["full"],
    launch: {
      displayName: "Agent Zero",
      command: "a0",
      args: ["acp"],
      env: {},
    },
  },
];

// Users could already replace Grok before it was always shown, so they still can.
export const RESERVED_ACP_PROVIDER_IDS: ReadonlySet<string> = new Set(
  KNOWN_ACP_AGENTS.filter(
    (agent) =>
      (agent.visibility ?? "always") === "always" && agent.id !== "acp-grok",
  ).map((agent) => agent.id),
);
