import { useEffect, useMemo } from "react";
import type { ExperimentalPermissionModePickerProps } from "@cloudroom/plugin-sdk";
import { PermissionModePicker } from "@/components/pickers/PermissionModePicker";
import { useThreadCreationOptions } from "@/hooks/useThreadCreationOptions";
import { resolvePluginExecutionRouting } from "./plugin-execution-routing";

export function PluginPermissionModePicker({
  providerId,
  value,
  onChange,
  routing,
  align = "end",
  disabled,
  className,
}: ExperimentalPermissionModePickerProps) {
  const executionRouting = useMemo(
    () => resolvePluginExecutionRouting(routing),
    [routing],
  );
  const resetKey = `${executionRouting.key}\0${providerId}\0${value}`;

  const optionsState = useThreadCreationOptions({
    scope: "component-local",
    initialProviderId: providerId,
    initialPermissionMode: value,
    resetKey,
    resolveProviderRouting: () => executionRouting.query,
  });

  const isTargetProvider =
    providerId.length > 0 && optionsState.selectedProviderId === providerId;
  const resolvedMode = optionsState.permissionMode;
  const isVerified = optionsState.permissionModeIsVerified;

  useEffect(() => {
    if (!isTargetProvider || !isVerified || resolvedMode === value) return;
    onChange(resolvedMode);
  }, [isTargetProvider, isVerified, onChange, resolvedMode, value]);

  if (!isTargetProvider) return null;

  return (
    <PermissionModePicker
      value={resolvedMode}
      options={optionsState.permissionModeOptions}
      onChange={onChange}
      supported={optionsState.permissionModeOptions.length > 0}
      showWhenSingleOption
      align={align}
      disabled={Boolean(disabled) || !isVerified}
      className={className}
    />
  );
}
