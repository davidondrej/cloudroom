import { useState } from "react";
import type {
  BranchPickerProps,
  ExperimentalPermissionModePickerProps,
  ExperimentalProviderModelPickerProps,
  ExperimentalVoiceInputTextareaProps,
  NewThreadComposerProps,
} from "@cloudroom/plugin-sdk";

const SUPPORTED_REASONING_LEVELS: ReadonlySet<string> = new Set([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultracode",
  "max",
  "ultra",
  "persistent",
]);

const PERMISSION_MODE_OPTIONS = [
  ["accept-edits", "Manual"],
  ["auto", "Auto"],
  ["full", "Full Access"],
] as const;

export function formatBoolAttr(flag: boolean | undefined): "true" | "false" {
  return flag ? "true" : "false";
}

function formatRoutingDataAttrs(
  routing: ExperimentalProviderModelPickerProps["routing"],
): { "data-routing-kind": string; "data-routing-id": string } {
  if (!routing) {
    return { "data-routing-kind": "primary", "data-routing-id": "" };
  }
  const targetId =
    routing.kind === "host" ? routing.hostId : routing.environmentId;
  return { "data-routing-kind": routing.kind, "data-routing-id": targetId };
}

type ExecutionValue = ExperimentalProviderModelPickerProps["value"];

function snapshotExecutionValue(value: ExecutionValue): ExecutionValue {
  const base: ExecutionValue = {
    providerId: value.providerId,
    model: value.model,
    reasoningLevel: value.reasoningLevel,
  };
  return value.serviceTier !== undefined
    ? { ...base, serviceTier: value.serviceTier }
    : base;
}

function executionKey(value: ExecutionValue): string {
  return [
    value.providerId,
    value.model,
    value.reasoningLevel,
    value.serviceTier ?? "",
  ].join("\0");
}

export function TestNewThreadComposer(props: NewThreadComposerProps) {
  const [draftText, setDraftText] = useState(() => props.initialPrompt ?? "");
  const layout = props.layout ?? "contained";

  const handleCreate = () => {
    const submission = {
      projectId: props.defaultProjectId ?? "project-test",
      providerId: props.defaultProviderId ?? "codex",
      model: props.defaultModel ?? "gpt-5",
      reasoningLevel: props.defaultReasoningLevel ?? "medium",
      permissionMode: props.defaultPermissionMode ?? "auto",
      ...(props.defaultServiceTier !== undefined
        ? { serviceTier: props.defaultServiceTier }
        : {}),
      executionInputSources: {},
      environment: props.defaultEnvironment ?? { type: "project-default" },
      input: [{ type: "text" as const, text: draftText, mentions: [] }],
    };
    void props.onSubmit(submission);
  };

  return (
    <div
      data-testid="bb-new-thread-composer"
      data-default-project-id={props.defaultProjectId ?? ""}
      data-default-provider-id={props.defaultProviderId ?? ""}
      data-default-model={props.defaultModel ?? ""}
      data-default-reasoning-level={props.defaultReasoningLevel ?? ""}
      data-default-service-tier={props.defaultServiceTier ?? ""}
      data-default-permission-mode={props.defaultPermissionMode ?? ""}
      data-default-environment={
        props.defaultEnvironment !== undefined
          ? JSON.stringify(props.defaultEnvironment)
          : ""
      }
      data-layout={layout}
      data-focus-request={props.focusRequest ?? 0}
      data-draft-key={props.draftKey ?? ""}
      className={props.className}
    >
      <textarea
        data-testid="bb-new-thread-composer-input"
        placeholder={props.placeholder}
        value={draftText}
        onChange={(ev) => setDraftText(ev.target.value)}
      />
      <button
        type="button"
        data-testid="bb-new-thread-composer-submit"
        onClick={handleCreate}
      >
        Start thread
      </button>
    </div>
  );
}

export function TestProviderModelPicker(
  props: ExperimentalProviderModelPickerProps,
) {
  const incomingKey = executionKey(props.value);
  const [tracked, setTracked] = useState<{
    key: string;
    selection: ExecutionValue;
  }>(() => ({
    key: incomingKey,
    selection: snapshotExecutionValue(props.value),
  }));

  if (tracked.key !== incomingKey) {
    setTracked({
      key: incomingKey,
      selection: snapshotExecutionValue(props.value),
    });
  }

  const updateSelection = (
    updater: (current: ExecutionValue) => ExecutionValue,
  ) => {
    setTracked((prev) => ({
      key: prev.key,
      selection: updater(prev.selection),
    }));
  };

  const allowProvider = props.allowProviderChange ?? true;
  const routingAttrs = formatRoutingDataAttrs(props.routing);
  const current = tracked.selection;

  return (
    <div
      data-testid="bb-provider-model-picker"
      {...routingAttrs}
      data-disabled={formatBoolAttr(props.disabled)}
      data-provider-change-allowed={formatBoolAttr(allowProvider)}
      data-align={props.align ?? "start"}
      className={props.className}
    >
      <fieldset disabled={props.disabled} className="contents">
        <input
          aria-label="Provider ID"
          disabled={!allowProvider}
          value={current.providerId}
          onChange={(ev) =>
            updateSelection((prev) => ({
              ...prev,
              providerId: ev.target.value,
            }))
          }
        />
        <input
          aria-label="Model"
          value={current.model}
          onChange={(ev) =>
            updateSelection((prev) => ({ ...prev, model: ev.target.value }))
          }
        />
        <input
          aria-label="Reasoning level"
          value={current.reasoningLevel}
          onChange={(ev) => {
            const candidate = ev.target.value;
            if (SUPPORTED_REASONING_LEVELS.has(candidate)) {
              updateSelection((prev) => ({
                ...prev,
                reasoningLevel: candidate as ExecutionValue["reasoningLevel"],
              }));
            }
          }}
        />
        <select
          aria-label="Service tier"
          value={current.serviceTier ?? ""}
          onChange={(ev) => {
            const picked = ev.target.value;
            updateSelection((prev) => {
              if (picked === "fast" || picked === "default") {
                return { ...prev, serviceTier: picked };
              }
              const copy = { ...prev };
              delete copy.serviceTier;
              return copy;
            });
          }}
        >
          <option value="">Unsupported</option>
          <option value="default">Default</option>
          <option value="fast">Fast</option>
        </select>
        <button type="button" onClick={() => props.onChange(current)}>
          Apply execution selection
        </button>
      </fieldset>
    </div>
  );
}

export function TestBranchPicker(props: BranchPickerProps) {
  const locked =
    props.hostId === null ||
    props.projectId === null ||
    props.disabled === true;
  return (
    <div
      data-testid="bb-branch-picker"
      data-host-id={props.hostId ?? ""}
      data-project-id={props.projectId ?? ""}
      data-disabled={formatBoolAttr(locked)}
    >
      <input
        aria-label={props.label ?? "Branch"}
        placeholder={props.placeholder ?? "Select branch"}
        disabled={locked}
        value={props.value ?? ""}
        onChange={(ev) => {
          const text = ev.target.value;
          props.onChange(text === "" ? null : text);
        }}
      />
    </div>
  );
}

export function TestPermissionModePicker(
  props: ExperimentalPermissionModePickerProps,
) {
  const routingAttrs = formatRoutingDataAttrs(props.routing);
  return (
    <select
      aria-label="Permission mode"
      value={props.value}
      disabled={props.disabled}
      data-testid="bb-permission-mode-picker"
      data-provider-id={props.providerId}
      data-align={props.align ?? "end"}
      {...routingAttrs}
      className={props.className}
      onChange={(ev) => {
        const next = ev.target.value;
        if (PERMISSION_MODE_OPTIONS.some(([code]) => code === next)) {
          props.onChange(
            next as ExperimentalPermissionModePickerProps["value"],
          );
        }
      }}
    >
      {PERMISSION_MODE_OPTIONS.map(([code, label]) => (
        <option key={code} value={code}>
          {label}
        </option>
      ))}
    </select>
  );
}

export function TestVoiceInputTextarea(
  props: ExperimentalVoiceInputTextareaProps,
) {
  const { onValueChange, onVoiceInputActiveChange: _ignored, ...rest } = props;
  return (
    <textarea {...rest} onChange={(ev) => onValueChange(ev.target.value)} />
  );
}
