import type {
  AppKeybindingOverrides,
  AppSettings,
  AppThemeSelection,
  Experiments,
} from "@cloudroom/domain";
import type { SystemInstallCliSkillsRequest } from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import {
  invalidateGeneralSettingsDependencies,
  invalidateSystemConfig,
  invalidateSystemProviders,
} from "../cache-owners/system-cache-effects";
import {
  beginKeyboardSettingsCacheTransaction,
  readCachedDefaultProviderId,
  rollbackKeyboardSettingsCacheTransaction,
} from "../cache-owners/system-config-cache-owner";
import { useScopedMutation } from "./mutation-helpers";

function useConfigInvalidatingMutation<TData, TVariables>(
  errorMessage: string,
  mutationFn: (variables: TVariables) => Promise<TData>,
) {
  return useScopedMutation<TData, TVariables>({
    meta: { errorMessage },
    mutationFn: (variables) => mutationFn(variables),
    onSuccess: (_data, _variables, _context, queryClient) => {
      invalidateSystemConfig({ queryClient });
    },
  });
}

export function useUpdateExperiments() {
  return useConfigInvalidatingMutation(
    "Failed to update experiments.",
    (experiments: Partial<Experiments>) =>
      sdk.system.updateExperiments(experiments),
  );
}

export function useUpdateGeneralSettings({ showErrorToast = true } = {}) {
  return useScopedMutation({
    meta: {
      errorMessage: "Failed to update general settings.",
      showErrorToast,
    },
    mutationFn: (settings: AppSettings) =>
      sdk.system.updateGeneralSettings(settings),
    onSuccess: (_saved, submitted, _context, queryClient) => {
      const priorDefaultProvider = readCachedDefaultProviderId(queryClient);
      invalidateGeneralSettingsDependencies({ queryClient });
      // Default provider leads the ordered provider list, so changing it refreshes providers.
      if (priorDefaultProvider !== submitted.defaultProviderId) {
        return invalidateSystemProviders({ queryClient });
      }
    },
  });
}

export function useUpdateKeyboardSettings() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to update keyboard shortcuts." },
    mutationFn: (overrides: AppKeybindingOverrides) =>
      sdk.system.updateKeyboardSettings(overrides),
    onMutate: (overrides, queryClient) =>
      beginKeyboardSettingsCacheTransaction({ overrides, queryClient }),
    onError: (_error, _overrides, transaction, queryClient) => {
      rollbackKeyboardSettingsCacheTransaction({ queryClient, transaction });
    },
    onSuccess: (_data, _variables, _context, queryClient) => {
      invalidateSystemConfig({ queryClient });
    },
  });
}

export function useInstallCliSkills() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to install the Cloudroom CLI skills." },
    mutationFn: (args: SystemInstallCliSkillsRequest) =>
      sdk.system.installCliSkills(args),
  });
}

export function useUpdateAppearance() {
  return useConfigInvalidatingMutation(
    "Failed to update appearance.",
    (selection: AppThemeSelection) => sdk.theme.set(selection),
  );
}
