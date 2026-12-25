import { useCallback, useState } from "react";
import type { BranchPickerProps } from "@cloudroom/plugin-sdk";
import { BranchPicker } from "@/components/pickers/BranchPicker";
import {
  usePluginBranches,
  usePluginDefaultWorktreeBaseBranch,
} from "./usePluginBranchPickerState";

export function PluginBranchPicker({
  hostId,
  projectId,
  value,
  onChange,
  label,
  placeholder,
  disabled,
}: BranchPickerProps) {
  const [filterText, setFilterText] = useState("");
  const { branches, remoteBranches, isLoading, refresh } = usePluginBranches({
    hostId,
    projectId,
    query: filterText,
  });
  const baseBranchFallback =
    usePluginDefaultWorktreeBaseBranch({ hostId, projectId }) ?? "default";

  const labelPrefix = label !== undefined ? `${label} ` : "";
  const effectivePlaceholder =
    placeholder ?? `${labelPrefix}${baseBranchFallback}`;
  const buttonText =
    value === null ? effectivePlaceholder : `${labelPrefix}${value}`;
  const isDisabled = hostId === null || projectId === null || disabled === true;

  const selectBranch = useCallback(
    (nextBranch: string) => {
      onChange(nextBranch);
    },
    [onChange],
  );

  const handleMenuVisibility = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) return;
      void refresh().catch(() => undefined);
    },
    [refresh],
  );

  return (
    <BranchPicker
      variant="option"
      muted
      value={value}
      options={branches}
      remoteOptions={remoteBranches}
      loading={isLoading}
      placeholder={effectivePlaceholder}
      triggerLabel={buttonText}
      triggerTitle={buttonText}
      menuKind="base"
      disabled={isDisabled}
      onChange={selectBranch}
      onOpenChange={handleMenuVisibility}
      onSearchQueryChange={setFilterText}
    />
  );
}
