import type {
  AvailableModel,
  ModelReasoningEffort,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  CLAUDE_CODE_ACTIVE_CATALOG_DATA,
  CLAUDE_XHIGH_CAPABLE_REASONING_EFFORT_DATA,
  DEFAULT_CLAUDE_CODE_MODEL,
  claudeModelLabel,
} from "./model-catalog-data.js";

export { DEFAULT_CLAUDE_CODE_MODEL };

export interface ClaudeCodeCatalogEntry {
  id: string;
  model: string;
  displayName: string;
  description: string;
  supportedReasoningEfforts: readonly ModelReasoningEffort[];
  defaultReasoningEffort: AvailableModel["defaultReasoningEffort"];
  minimumCliVersion?: string;
}

export function cloneReasoningEfforts(
  efforts: readonly ModelReasoningEffort[],
): ModelReasoningEffort[] {
  return efforts.map((item) => ({ ...item }));
}

export const CLAUDE_XHIGH_CAPABLE_REASONING_EFFORTS: readonly ModelReasoningEffort[] =
  cloneReasoningEfforts(CLAUDE_XHIGH_CAPABLE_REASONING_EFFORT_DATA);

export const CLAUDE_CODE_ACTIVE_CATALOG: readonly ClaudeCodeCatalogEntry[] =
  CLAUDE_CODE_ACTIVE_CATALOG_DATA.map((item) => ({
    defaultReasoningEffort: item.defaultReasoningEffort,
    description: item.description,
    displayName: claudeModelLabel(item.model) ?? item.model,
    id: item.model,
    minimumCliVersion: item.minimumCliVersion,
    model: item.model,
    supportedReasoningEfforts: CLAUDE_XHIGH_CAPABLE_REASONING_EFFORTS,
  }));
