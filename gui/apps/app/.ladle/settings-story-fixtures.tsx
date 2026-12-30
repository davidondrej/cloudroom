import { useState, type ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { PERSONAL_PROJECT_ID, type ProviderInfo } from "@cloudroom/domain";
import type { ProviderCliStatusResponse } from "@cloudroom/host-daemon-contract";
import type {
  SidebarBootstrapResponse,
  SystemVersionResponse,
} from "@cloudroom/server-contract";
import { makeProviderInfo } from "@cloudroom/test-helpers/domain-fixtures";
import claudeCodeLogoUrl from "../../../plugins/provider-claude-code/icons/claude-code.svg";
import codexLogoUrl from "../../../plugins/provider-codex/icons/codex.svg";
import cursorLogoUrl from "../../../plugins/provider-acp/icons/cursor.svg";
import {
  hostProviderCliStatusQueryKey,
  hostsQueryKey,
  pluginListQueryKey,
  pluginMarketplacesQueryKey,
  sidebarNavigationQueryKey,
  systemConfigQueryKey,
  systemMachineProvidersQueryKey,
  systemProvidersQueryKey,
  systemVersionQueryKey,
} from "../src/hooks/queries/query-keys";
import { createAppQueryClient } from "@/lib/net/query";
import { makeSystemConfig } from "../src/test/fixtures/system-config";
import {
  MANUAL_MACHINE_PROVIDER,
  MODAL_MACHINE_PROVIDER,
} from "./machine-story-fixtures";
import {
  HOST_IDS,
  HOST_NAMES,
  PROJECT_IDS,
  PROJECT_NAMES,
  STORY_PROJECT_SOURCES,
  makeHost,
  makeProject,
  makeProviderCliStatus,
  makeThreadListEntry,
} from "./story-fixtures";

const NOW = Date.parse("2026-08-19T08:00:00.000Z");
const DAY_MS = 86_400_000;

const HOSTS = [
  makeHost({ createdAt: NOW - 45 * DAY_MS, lastSeenAt: NOW }),
  makeHost({
    id: HOST_IDS.remote,
    name: HOST_NAMES.remote,
    maxPermissionMode: "auto",
    createdAt: NOW - 18 * DAY_MS,
    lastSeenAt: NOW - 180_000,
  }),
];

const CODEX_UPDATE = makeProviderCliStatus("codex", {
  currentVersion: "0.145.0",
  latestVersion: "0.146.0",
  needsUpdate: true,
  installAction: { kind: "update", label: "Update", command: "codex update" },
});
const CLAUDE_OK = makeProviderCliStatus("claude-code", {
  currentVersion: "2.1.0",
  latestVersion: "2.1.0",
});

const LOCAL_CLI_STATUS: ProviderCliStatusResponse = {
  codex: CODEX_UPDATE,
  "claude-code": CLAUDE_OK,
  "acp-cursor": makeProviderCliStatus("acp-cursor", {
    currentVersion: "0.49.0",
    latestVersion: "0.49.0",
  }),
};

const REMOTE_CLI_STATUS: ProviderCliStatusResponse = {
  codex: CODEX_UPDATE,
  "claude-code": CLAUDE_OK,
  "acp-cursor": makeProviderCliStatus("acp-cursor", {
    installed: false,
    executablePath: null,
    currentVersion: null,
    latestVersion: "0.49.0",
    installSource: undefined,
  }),
};

const PRIMARY_PROJECT = makeProject({
  id: PROJECT_IDS.bb,
  gitRemoteUrl: "git@github.com:cloudroom-dev/cloudroom.git",
  sources: [...STORY_PROJECT_SOURCES],
});

const SECONDARY_PROJECT = makeProject({
  id: PROJECT_IDS.pierre,
  name: PROJECT_NAMES.pierre,
  gitRemoteUrl: "https://github.com/cloudroom-dev/pierre.git",
  sources: [
    {
      id: "src_pierre_remote",
      projectId: PROJECT_IDS.pierre,
      type: "local_path",
      hostId: HOST_IDS.remote,
      path: "/home/dev/pierre",
      isDefault: true,
      createdAt: 0,
      updatedAt: 0,
    },
  ],
});

const INGEST_PROJECT = makeProject({
  id: PROJECT_IDS.ingest,
  name: PROJECT_NAMES.ingest,
  gitRemoteUrl: null,
  sources: [],
});

const SIDEBAR_SEED: SidebarBootstrapResponse = {
  sections: [],
  projects: [
    {
      ...PRIMARY_PROJECT,
      defaultExecutionOptions: null,
      threads: [
        makeThreadListEntry({ id: "thr_bb_1", projectId: PROJECT_IDS.bb }),
        makeThreadListEntry({ id: "thr_bb_2", projectId: PROJECT_IDS.bb }),
        makeThreadListEntry({ id: "thr_bb_3", projectId: PROJECT_IDS.bb }),
      ],
    },
    {
      ...SECONDARY_PROJECT,
      defaultExecutionOptions: null,
      threads: [
        makeThreadListEntry({
          id: "thr_pierre_1",
          projectId: PROJECT_IDS.pierre,
        }),
      ],
    },
    { ...INGEST_PROJECT, defaultExecutionOptions: null, threads: [] },
  ],
  personalProject: {
    ...makeProject({
      id: PERSONAL_PROJECT_ID,
      kind: "personal",
      name: "Personal",
      sources: [],
    }),
    defaultExecutionOptions: null,
    threads: [],
  },
};

const SYSTEM_VERSION: SystemVersionResponse = {
  currentVersion: "1.0.0",
  latestVersion: "1.0.0",
  source: "npm",
  updateAvailable: false,
  isDevelopment: false,
  upgradeCommand: "npx room-runtime@latest",
};

const SYSTEM_PROVIDERS: ProviderInfo[] = [
  makeProviderInfo({
    id: "codex",
    displayName: "Codex",
    logoUrl: codexLogoUrl,
  }),
  makeProviderInfo({
    id: "claude-code",
    displayName: "Claude Code",
    logoUrl: claudeCodeLogoUrl,
  }),
  makeProviderInfo({
    id: "acp-cursor",
    displayName: "Cursor",
    logoUrl: cursorLogoUrl,
  }),
];

function buildSettingsClient() {
  const client = createAppQueryClient({
    showMutationErrorToasts: false,
    defaultOptions: {
      mutations: { retry: false },
      queries: { gcTime: Infinity, retry: false, staleTime: Infinity },
    },
  });

  client.setQueryData(hostsQueryKey(), HOSTS);
  client.setQueryData(hostsQueryKey(true), HOSTS);
  client.setQueryData(
    systemConfigQueryKey(),
    makeSystemConfig({
      primaryHostId: HOST_IDS.local,
      primaryHostPlatform: "darwin",
      timeZone: "Europe/Warsaw",
      voiceTranscriptionEnabled: true,
      dataDir: "/Users/dev/.gui-cloudroom",
    }),
  );
  client.setQueryData(systemProvidersQueryKey(), SYSTEM_PROVIDERS);
  client.setQueryData(systemVersionQueryKey(), SYSTEM_VERSION);
  client.setQueryData(sidebarNavigationQueryKey(), SIDEBAR_SEED);
  client.setQueryData(pluginMarketplacesQueryKey(), []);
  client.setQueryData(
    hostProviderCliStatusQueryKey(HOST_IDS.local),
    LOCAL_CLI_STATUS,
  );
  client.setQueryData(
    hostProviderCliStatusQueryKey(HOST_IDS.remote),
    REMOTE_CLI_STATUS,
  );
  client.setQueryData(pluginListQueryKey(true), []);
  client.setQueryData(systemMachineProvidersQueryKey(), [
    MANUAL_MACHINE_PROVIDER,
    MODAL_MACHINE_PROVIDER,
  ]);
  client.setQueryData(["cloudroom-account"], {
    ready: true,
    account: { id: "account", email: "you@example.com" },
    plan: "pro",
    planUsage: { plan: "pro", credits: 17_680, creditsLimit: 50_000 },
    projectId: null,
    repository: null,
    model: null,
    error: null,
    sync: { state: "synced", conflicts: 0, issue: null },
    previews: { state: "connected", count: 1, message: null, issue: null },
    macAccessLevel: "full",
    signingIn: false,
    signInError: null,
  });
  return client;
}

export function SettingsStoryFixtures({ children }: { children: ReactNode }) {
  const [client] = useState(buildSettingsClient);
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
