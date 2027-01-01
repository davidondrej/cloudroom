import { DEFAULTS } from "@cloudroom/config/defaults";
import {
  defaultAppSettings,
  defaultAppTheme,
  defaultExperiments,
  defaultFeatureFlags,
} from "@cloudroom/domain";
import type { SystemConfigResponse } from "@cloudroom/server-contract";

export function makeSystemConfig(
  overrides: Partial<SystemConfigResponse> = {},
): SystemConfigResponse {
  return {
    serverAccess: {
      providers: [],
      defaultProviderId: "direct",
      effectiveUrl: null,
      urlSource: null,
    },
    generalSettings: defaultAppSettings,
    keybindings: [],
    defaultKeybindings: [],
    keybindingOverrides: [],
    experiments: defaultExperiments,
    appearance: defaultAppTheme,
    customThemes: [],
    pluginThemes: [],
    featureFlags: defaultFeatureFlags,
    hostDaemonPort: null,
    localHelperPorts: [],
    serverUrl: "http://localhost:38886",
    primaryHostId: null,
    primaryHostPlatform: null,
    timeZone: "UTC",
    voiceTranscriptionEnabled: false,
    aiServices: {
      inference: DEFAULTS.inferenceModel,
      inferenceFallback: DEFAULTS.inferenceFallbackModel,
      transcription: DEFAULTS.transcriptionModel,
      services: [],
    },
    dataDir: "/tmp/bb-test",
    ...overrides,
  };
}
