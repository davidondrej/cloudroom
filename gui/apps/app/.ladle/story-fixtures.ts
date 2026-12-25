import { useState } from "react";
import { EMPTY_ORDERED_MENTION_SUGGESTIONS } from "@cloudroom/client-core";
import {
  reconcileReasoningLevel,
  type Host,
  type ProjectSource,
  type ProviderInfo,
  type ReasoningLevel,
  type Thread,
  type WorkspaceStatus,
} from "@cloudroom/domain";
import type {
  ProviderCliKey,
  ProviderCliStatus,
} from "@cloudroom/host-daemon-contract";
import type {
  ProjectResponse,
  SystemEnvironmentProvider,
} from "@cloudroom/server-contract";
import {
  makeEnvironment as makeDomainEnvironment,
  makeHost as makeDomainHost,
  makeProviderInfo,
  makeThread as makeDomainThread,
  makeThreadListEntry as makeDomainThreadListEntry,
} from "@cloudroom/test-helpers/domain-fixtures";
import type { PickerOption } from "../src/components/pickers/OptionPicker";
import type { ProjectSelectorOption } from "../src/components/pickers/ProjectSelector";
import type { ReuseThreadOption } from "../src/components/pickers/ReuseEnvironmentPicker";
import type { ModelPickerOption } from "../src/components/pickers/model-picker-option";
import type { ExecutionControlsProps } from "../src/components/promptbox/ExecutionControls";
import {
  INERT_TYPEAHEAD_COMMAND_CONFIG,
  type AttachmentsConfig,
  type TypeaheadCommandConfig,
  type TypeaheadConfig,
  type TypeaheadMentionConfig,
} from "../src/components/promptbox/PromptBoxInternal";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import { makeProjectResponse } from "../src/test/fixtures/projects";

const noop = () => {};

export const HOST_IDS = { local: "host_local", remote: "host_remote" } as const;
export const HOST_NAMES = {
  local: "MacBook Pro",
  remote: "dev-build-box",
} as const;
export const PROJECT_IDS = {
  bb: "proj_cloudroom",
  pierre: "proj_pierre",
  ingest: "proj_ingest_pipeline",
} as const;
export const PROJECT_NAMES = {
  bb: "cloudroom",
  pierre: "pierre",
  ingest: "ingest-pipeline",
} as const;
export const BRANCH_NAMES = {
  default: "main",
  feature: "feat/sidebar-rail",
} as const;

export function makeTypeaheadConfig(
  mention: Partial<TypeaheadMentionConfig> = {},
  command: Partial<TypeaheadCommandConfig> = {},
): TypeaheadConfig {
  return {
    mention: {
      results: EMPTY_ORDERED_MENTION_SUGGESTIONS,
      isLoading: false,
      isError: false,
      onQueryChange: noop,
      ...mention,
    },
    command: { ...INERT_TYPEAHEAD_COMMAND_CONFIG, ...command },
  };
}

export function makeAttachmentsConfig(
  overrides: Partial<AttachmentsConfig> = {},
): AttachmentsConfig {
  return {
    items: [],
    projectId: PROJECT_IDS.bb,
    onAttachFiles: noop,
    onRemove: noop,
    isAttaching: false,
    error: null,
    ...overrides,
  };
}

const iconFor = (id: string, glyph: string) =>
  getProviderIconInfo("agent", id, { logoUrl: null, icon: { glyph } })?.icon;

const providerFixture = (
  id: string,
  displayName: string,
  glyph: string,
): ProviderInfo =>
  makeProviderInfo({ id, displayName, logoUrl: null, icon: { glyph } });

const PROVIDERS_LIST: ProviderInfo[] = [
  providerFixture("codex", "Codex", "Code"),
  providerFixture("claude-code", "Claude Code", "Brain"),
  providerFixture("acp-cursor", "Cursor", "Zap"),
];

export const STORY_CLAUDE_CODE_PROVIDER_ID = "claude-code";
export const STORY_CURSOR_PROVIDER_ID = "acp-cursor";
export const STORY_PROVIDERS_BY_ID: ReadonlyMap<string, ProviderInfo> = new Map(
  PROVIDERS_LIST.map((p) => [p.id, p]),
);

export const STORY_PROVIDER_OPTIONS: readonly PickerOption<string>[] = [
  { value: "codex", label: "Codex", icon: iconFor("codex", "Code") },
  {
    value: "claude-code",
    label: "Claude Code",
    icon: iconFor("claude-code", "Sparkles"),
  },
  { value: "pi", label: "Pi", icon: iconFor("pi", "Zap") },
];

export const STORY_CODEX_MODELS: readonly PickerOption<string>[] = [
  { value: "gpt-5.5", label: "GPT-5.5" },
  { value: "gpt-5.4", label: "GPT-5.4" },
  { value: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
  { value: "gpt-5.3-codex", label: "GPT-5.3 Codex" },
  { value: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex Spark" },
  { value: "gpt-5.2", label: "GPT-5.2" },
];

export const STORY_CLAUDE_CODE_MODELS: readonly PickerOption<string>[] = [
  { value: "claude-fable-5", label: "Claude Fable 5" },
  { value: "claude-opus-4-8[1m]", label: "Claude Opus 4.8 (1M)" },
  { value: "claude-sonnet-5", label: "Claude Sonnet 5" },
];

export const STORY_CLAUDE_CODE_MORE_MODELS: readonly PickerOption<string>[] = [
  { value: "claude-sonnet-4-6[1m]", label: "Claude Sonnet 4.6 (1M)" },
  { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
  { value: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
];

export const STORY_PI_REASONING: readonly PickerOption<ReasoningLevel>[] = [
  { value: "none", label: "None" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
];

const PI_EXTENDED_REASONING: readonly PickerOption<ReasoningLevel>[] = [
  ...STORY_PI_REASONING,
  { value: "max", label: "Max" },
];

export const STORY_PI_MODELS: readonly (ModelPickerOption & {
  reasoningOptions: readonly PickerOption<ReasoningLevel>[];
})[] = [
  {
    value: "openai-codex/gpt-5.5",
    label: "GPT-5.5",
    routeProviderId: "openai-codex",
    reasoningOptions: STORY_PI_REASONING,
  },
  {
    value: "openai-codex/gpt-5.4",
    label: "GPT-5.4",
    routeProviderId: "openai-codex",
    reasoningOptions: STORY_PI_REASONING,
  },
  {
    value: "openai-codex/gpt-5.4-mini",
    label: "GPT-5.4 Mini",
    routeProviderId: "openai-codex",
    reasoningOptions: STORY_PI_REASONING,
  },
  {
    value: "openai/gpt-5.3-codex",
    label: "GPT-5.3 Codex",
    routeProviderId: "openai",
    reasoningOptions: STORY_PI_REASONING,
  },
  {
    value: "openai/gpt-5.3-codex-spark",
    label: "GPT-5.3 Codex Spark",
    routeProviderId: "openai",
    reasoningOptions: STORY_PI_REASONING.filter((o) => o.value !== "none"),
  },
  {
    value: "openai-codex/gpt-5.3-codex-spark",
    label: "GPT-5.3 Codex Spark",
    routeProviderId: "openai-codex",
    reasoningOptions: STORY_PI_REASONING,
  },
  {
    value: "anthropic/claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    routeProviderId: "anthropic",
    reasoningOptions: STORY_PI_REASONING.filter((o) => o.value !== "xhigh"),
  },
  {
    value: "anthropic/claude-opus-4-8",
    label: "Claude Opus 4.8",
    routeProviderId: "anthropic",
    reasoningOptions: PI_EXTENDED_REASONING,
  },
  {
    value: "anthropic/claude-opus-4-7",
    label: "Claude Opus 4.7",
    routeProviderId: "anthropic",
    reasoningOptions: PI_EXTENDED_REASONING,
  },
];

export const STORY_CODEX_REASONING: readonly PickerOption<ReasoningLevel>[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "max", label: "Max" },
  { value: "ultra", label: "Ultra" },
];

export const STORY_CLAUDE_REASONING: readonly PickerOption<ReasoningLevel>[] = [
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra High" },
  { value: "ultracode", label: "Ultracode" },
  { value: "max", label: "Max" },
];

export const STORY_SERVICE_TIER_SUPPORT: Record<string, boolean> = {
  codex: true,
  "claude-code": false,
  pi: false,
};

export const STORY_PROJECT_SOURCES: readonly ProjectSource[] = [
  {
    id: "src_local",
    projectId: PROJECT_IDS.bb,
    type: "local_path",
    hostId: HOST_IDS.local,
    path: "/Users/dev/code/cloudroom",
    isDefault: true,
    createdAt: 0,
    updatedAt: 0,
  },
  {
    id: "src_remote",
    projectId: PROJECT_IDS.bb,
    type: "local_path",
    hostId: HOST_IDS.remote,
    path: "/home/dev/cloudroom",
    isDefault: false,
    createdAt: 0,
    updatedAt: 0,
  },
];

export const STORY_BRANCH_OPTIONS: readonly string[] = [
  "main",
  "release/1.2",
  "feat/sidebar-rail",
  "fix/timeline-pagination",
  "room/refactor-project-creation-thr_jj65bdsiwa",
];

export const STORY_WORKTREE_OPTIONS: readonly ReuseThreadOption[] = [
  {
    environmentId: "env_review_flow",
    branchName: "room/review-flow-thr_4hge9xn14m",
    name: null,
    path: null,
    environmentProviderId: "git-worktree",
    threads: [
      { id: "thr_review", title: "Review flow cleanup" },
      { id: "thr_tests", title: "Backfill promptbox tests" },
    ],
  },
  {
    environmentId: "env_timeline",
    branchName: "room/timeline-pagination-thr_qfk8ksbxkk",
    name: "Timeline workspace",
    path: null,
    environmentProviderId: "git-worktree",
    threads: [{ id: "thr_timeline", title: "Timeline pagination" }],
  },
];

const envProvider = (
  id: string,
  displayName: string,
  description: string,
  icon: string,
  pluginId: string,
  requires: SystemEnvironmentProvider["requires"],
): SystemEnvironmentProvider => ({
  machineProviderId: null,
  id,
  displayName,
  description,
  icon,
  logoUrl: null,
  pluginId,
  acceptsEmptyInputs: true,
  machineAvailability: {},
  availability: null,
  requires,
  inputs: null,
});

export const STORY_ENVIRONMENT_PROVIDERS: readonly SystemEnvironmentProvider[] =
  [
    envProvider(
      "project-checkout",
      "Project checkout",
      "Work in this project checkout.",
      "Laptop",
      "environment-project-checkout",
      {
        projectCheckout: true,
        gitCheckout: false,
        gitRemote: false,
        projectless: false,
      },
    ),
    envProvider(
      "git-worktree",
      "Worktree",
      "Create an isolated Git worktree.",
      "FolderGit",
      "environment-git-worktree",
      {
        projectCheckout: true,
        gitCheckout: true,
        gitRemote: false,
        projectless: false,
      },
    ),
    envProvider(
      "personal-workspace",
      "Personal workspace",
      "Create a personal directory without a project.",
      "Folder",
      "environment-personal-workspace",
      {
        projectCheckout: false,
        gitCheckout: false,
        gitRemote: false,
        projectless: true,
      },
    ),
  ];

export const STORY_PROJECTS: readonly ProjectSelectorOption[] = [
  { id: PROJECT_IDS.bb, name: PROJECT_NAMES.bb },
  { id: PROJECT_IDS.pierre, name: PROJECT_NAMES.pierre },
];

export function makeExecutionControlsProps(
  overrides: Partial<ExecutionControlsProps> = {},
): ExecutionControlsProps {
  return {
    provider: {
      options: STORY_PROVIDER_OPTIONS,
      selectedId: "codex",
      onChange: noop,
      hasMultiple: true,
    },
    model: {
      active: { model: "gpt-5.5" },
      selected: "gpt-5.5",
      options: STORY_CODEX_MODELS,
      moreOptions: [],
      isLoading: false,
      loadFailed: false,
      onChange: noop,
    },
    serviceTier: {
      value: undefined,
      onChange: noop,
      supported: true,
      supportByProvider: STORY_SERVICE_TIER_SUPPORT,
    },
    reasoning: {
      value: "medium",
      options: STORY_CODEX_REASONING,
      onChange: noop,
    },
    ...overrides,
  };
}

export function useInteractiveExecutionControls(
  base: ExecutionControlsProps,
): ExecutionControlsProps {
  const [providerId, setProviderId] = useState(
    base.provider.selectedId ?? "codex",
  );
  const [model, setModel] = useState(base.model.selected);
  const [reasoning, setReasoning] = useState(base.reasoning.value);
  const [serviceTier, setServiceTier] = useState(base.serviceTier?.value);

  const catalogOf = (id: string, activeModel = model) => {
    if (id === base.provider.selectedId) {
      return {
        models: base.model.options,
        more: base.model.moreOptions,
        reasoning: base.reasoning.options,
      };
    }
    if (id === "claude-code") {
      return {
        models: STORY_CLAUDE_CODE_MODELS,
        more: STORY_CLAUDE_CODE_MORE_MODELS,
        reasoning: STORY_CLAUDE_REASONING,
      };
    }
    if (id === "pi") {
      const piModel = STORY_PI_MODELS.find((o) => o.value === activeModel);
      return {
        models: STORY_PI_MODELS,
        more: [] as readonly ModelPickerOption[],
        reasoning: piModel?.reasoningOptions ?? STORY_PI_REASONING,
      };
    }
    return {
      models: STORY_CODEX_MODELS,
      more: [] as readonly ModelPickerOption[],
      reasoning: STORY_CODEX_REASONING,
    };
  };

  const syncReasoning = (levels: readonly PickerOption<ReasoningLevel>[]) => {
    if (levels.length === 0) return;
    setReasoning((prev) =>
      reconcileReasoningLevel(
        prev,
        levels.map((o) => o.value),
      ),
    );
  };

  const cat = catalogOf(providerId);
  return {
    ...base,
    provider: {
      ...base.provider,
      selectedId: providerId,
      onChange(nextId) {
        const next = catalogOf(nextId, "");
        setProviderId(nextId);
        setModel(next.models[0]?.value ?? "");
        syncReasoning(next.reasoning);
        setServiceTier(undefined);
      },
    },
    model: {
      ...base.model,
      active: { model },
      selected: model,
      options: cat.models,
      moreOptions: cat.more,
      onChange(nextModel) {
        setModel(nextModel);
        syncReasoning(catalogOf(providerId, nextModel).reasoning);
      },
    },
    reasoning: {
      value: reasoning,
      options: cat.reasoning,
      onChange: setReasoning,
    },
    ...(base.serviceTier
      ? {
          serviceTier: {
            ...base.serviceTier,
            value: serviceTier,
            onChange: setServiceTier,
            supported: STORY_SERVICE_TIER_SUPPORT[providerId] ?? false,
          },
        }
      : {}),
  };
}

export const makeThread = (overrides: Partial<Thread> = {}): Thread =>
  makeDomainThread({
    id: "thr_demo",
    projectId: PROJECT_IDS.bb,
    environmentId: "env_demo",
    title: "Audit recurring permission failures",
    titleFallback: "Audit recurring permission failures",
    ...overrides,
  });

export const makeThreadListEntry = (
  overrides: Parameters<typeof makeDomainThreadListEntry>[0] = {},
) =>
  makeDomainThreadListEntry({
    id: "thr_demo",
    projectId: PROJECT_IDS.bb,
    title: "Audit recurring permission failures",
    titleFallback: "Audit recurring permission failures",
    ...overrides,
  });

export const makeProject = (
  overrides: Partial<ProjectResponse> = {},
): ProjectResponse =>
  makeProjectResponse({
    id: PROJECT_IDS.bb,
    name: PROJECT_NAMES.bb,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  });

export const makeHost = (overrides: Partial<Host> = {}): Host =>
  makeDomainHost({
    id: HOST_IDS.local,
    name: HOST_NAMES.local,
    lastSeenAt: 100,
    updatedAt: 100,
    ...overrides,
  });

const CLI_META: Record<
  string,
  { displayName: string; executableName: string; npmPackageName: string | null }
> = {
  codex: {
    displayName: "Codex",
    executableName: "codex",
    npmPackageName: "@openai/codex",
  },
  "claude-code": {
    displayName: "Claude Code",
    executableName: "claude",
    npmPackageName: "@anthropic-ai/claude-code",
  },
};

export function makeProviderCliStatus(
  provider: ProviderCliKey,
  overrides: Partial<ProviderCliStatus> = {},
): ProviderCliStatus {
  const meta = CLI_META[provider] ?? {
    displayName: "Cursor",
    executableName: "agent",
    npmPackageName: null,
  };
  return {
    displayName: meta.displayName,
    executableName: meta.executableName,
    executablePath: `/usr/local/bin/${meta.executableName}`,
    installed: true,
    installSource: "npmGlobal",
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
    minimumSupportedVersion: null,
    npmPackageName: meta.npmPackageName,
    npmGlobalPackageVersion: null,
    installAction: null,
    needsUpdate: false,
    versionUnsupported: false,
    ...overrides,
  };
}

export const makeEnvironment = (
  overrides: Parameters<typeof makeDomainEnvironment>[0] = {},
) =>
  makeDomainEnvironment({
    id: "env_demo",
    projectId: PROJECT_IDS.bb,
    hostId: HOST_IDS.local,
    path: "/Users/dev/code/cloudroom",
    branchName: BRANCH_NAMES.feature,
    baseBranch: BRANCH_NAMES.default,
    defaultBranch: BRANCH_NAMES.default,
    updatedAt: 100,
    ...overrides,
  });

export function makeWorkspaceStatus(
  overrides: Partial<WorkspaceStatus> = {},
): WorkspaceStatus {
  return {
    workingTree: {
      hasUncommittedChanges: false,
      state: "clean",
      insertions: 0,
      deletions: 0,
      lineStatsComplete: true,
      files: [],
    },
    branch: {
      currentBranch: BRANCH_NAMES.feature,
      defaultBranch: BRANCH_NAMES.default,
    },
    checkout: {
      kind: "branch",
      branchName: BRANCH_NAMES.feature,
      headSha: null,
    },
    mergeBase: {
      mergeBaseBranch: BRANCH_NAMES.default,
      baseRef: null,
      aheadCount: 0,
      behindCount: 0,
      hasCommittedUnmergedChanges: false,
      commits: [],
      insertions: 0,
      deletions: 0,
      lineStatsComplete: true,
      files: [],
    },
    ...overrides,
  };
}
