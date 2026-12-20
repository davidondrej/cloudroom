import { useId, useRef, useState, type FocusEvent } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Switch } from "@cloudroom/shared-ui/switch";
import { Textarea } from "@cloudroom/shared-ui/textarea";
import {
  SETTINGS_DROPDOWN_CONTENT_CLASS,
  SETTINGS_DROPDOWN_TRIGGER_CLASS,
} from "@/components/settings/settings-dropdown";
import {
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section.js";
import { applyPluginSettingsView } from "@/hooks/cache-owners/plugin-cache-owner";
import { invalidateMachineProviders } from "@/hooks/cache-owners/system-cache-effects";
import {
  updatePluginSettings,
  type PluginSettingFieldDescriptor,
} from "@/hooks/queries/plugin-settings-queries";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { getMutationErrorMessage } from "@/lib/mutation-errors";

const MIN_TEXTAREA_ROWS = 6;
const MAX_TEXTAREA_ROWS = 24;
const BAD_NUMBER_SENTINEL = Symbol("bad-number");
const TEXTAREA_CLASS =
  "max-h-96 min-h-32 w-full resize-y overflow-y-auto font-mono text-xs field-sizing-content";

function computeTextareaRows(text: string): number {
  const lineCount = text.split("\n").length;
  return Math.max(
    MIN_TEXTAREA_ROWS,
    Math.min(MAX_TEXTAREA_ROWS, lineCount + 1),
  );
}

function usesMultilineEditor(field: PluginSettingFieldDescriptor): boolean {
  return (
    field.type === "string" &&
    field.experimental_multiline === true &&
    field.secret !== true
  );
}

function isTextOrNumberField(field: PluginSettingFieldDescriptor): boolean {
  return field.type === "string" || field.type === "number";
}

function deriveDraftFromStored(
  field: PluginSettingFieldDescriptor,
  storedValue: unknown,
): string | boolean {
  if (field.type === "boolean") {
    return typeof storedValue === "boolean" ? storedValue : false;
  }
  if (field.type === "number") {
    return typeof storedValue === "number" ? String(storedValue) : "";
  }
  if (field.type === "string" && field.secret === true) {
    return "";
  }
  return typeof storedValue === "string" ? storedValue : "";
}

function hasStoredSecretValue(storedValue: unknown): boolean {
  return (
    typeof storedValue === "object" &&
    storedValue !== null &&
    "set" in storedValue &&
    (storedValue as { set?: unknown }).set === true
  );
}

function OptionDropdown({
  ariaDescribedBy,
  ariaInvalid,
  ariaLabel,
  selectedLabel,
  options,
  onSelect,
}: {
  ariaDescribedBy: string | undefined;
  ariaInvalid: boolean;
  ariaLabel: string;
  selectedLabel: string;
  options: readonly { label: string; value: string }[];
  onSelect: (value: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={SETTINGS_DROPDOWN_TRIGGER_CLASS}
          aria-label={ariaLabel}
          aria-describedby={ariaDescribedBy}
          aria-invalid={ariaInvalid}
        >
          <span className="min-w-0 truncate">{selectedLabel}</span>
          <Icon name="ChevronDown" className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={SETTINGS_DROPDOWN_CONTENT_CLASS}
      >
        {options.map((item) => (
          <DropdownMenuItem
            key={item.value}
            onSelect={() => onSelect(item.value)}
          >
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SettingInputControl({
  ariaDescribedBy,
  ariaInvalid,
  descriptor,
  draft,
  storedValue,
  onBlur,
  onChange,
}: {
  ariaDescribedBy: string | undefined;
  ariaInvalid: boolean;
  descriptor: PluginSettingFieldDescriptor;
  draft: string | boolean;
  storedValue: unknown;
  onBlur: (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  onChange: (value: string | boolean) => void;
}) {
  const sidebarNav = useSidebarNavigation({
    enabled: descriptor.type === "project",
  });

  if (descriptor.type === "boolean") {
    const isChecked =
      typeof draft === "boolean"
        ? draft
        : typeof storedValue === "boolean"
          ? storedValue
          : false;
    return (
      <Switch
        checked={isChecked}
        onCheckedChange={onChange}
        aria-label={descriptor.label}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
      />
    );
  }

  if (descriptor.type === "select") {
    const current =
      typeof draft === "string"
        ? draft
        : typeof storedValue === "string"
          ? storedValue
          : "";
    const labelMap = descriptor.experimental_optionLabels ?? {};
    const labelFor = (val: string) =>
      Object.hasOwn(labelMap, val) ? labelMap[val] : val;

    return (
      <OptionDropdown
        ariaDescribedBy={ariaDescribedBy}
        ariaInvalid={ariaInvalid}
        ariaLabel={descriptor.label}
        selectedLabel={current.length > 0 ? labelFor(current) : "Select…"}
        options={descriptor.options.map((opt) => ({
          value: opt,
          label: labelFor(opt),
        }))}
        onSelect={onChange}
      />
    );
  }

  if (descriptor.type === "project") {
    const current =
      typeof draft === "string"
        ? draft
        : typeof storedValue === "string"
          ? storedValue
          : "";
    const navData = sidebarNav.data;
    const projectChoices = navData
      ? [
          {
            label: navData.personalProject.name,
            value: navData.personalProject.id,
          },
          ...navData.projects.map((proj) => ({
            label: proj.name,
            value: proj.id,
          })),
        ]
      : [];
    const matched = projectChoices.find((item) => item.value === current);

    return (
      <OptionDropdown
        ariaDescribedBy={ariaDescribedBy}
        ariaInvalid={ariaInvalid}
        ariaLabel={descriptor.label}
        selectedLabel={
          matched?.label ?? (current.length > 0 ? current : "Select a project…")
        }
        options={projectChoices}
        onSelect={onChange}
      />
    );
  }

  if (descriptor.type === "number") {
    const numericText =
      typeof draft === "string"
        ? draft
        : typeof storedValue === "number"
          ? String(storedValue)
          : "";
    return (
      <Input
        type="number"
        inputMode="decimal"
        step="any"
        value={numericText}
        aria-label={descriptor.label}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        className="h-7 w-full text-xs sm:w-64"
      />
    );
  }

  const secret = descriptor.secret === true;
  const textValue =
    typeof draft === "string"
      ? draft
      : !secret && typeof storedValue === "string"
        ? storedValue
        : "";

  if (usesMultilineEditor(descriptor)) {
    return (
      <Textarea
        value={textValue}
        aria-label={descriptor.label}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        rows={computeTextareaRows(textValue)}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(event) => onChange(event.target.value)}
        onBlur={onBlur}
        className={TEXTAREA_CLASS}
      />
    );
  }

  const secretPlaceholder = secret
    ? hasStoredSecretValue(storedValue)
      ? "[set]"
      : "[not set]"
    : undefined;

  return (
    <Input
      type={secret ? "password" : "text"}
      value={textValue}
      aria-label={descriptor.label}
      aria-describedby={ariaDescribedBy}
      aria-invalid={ariaInvalid}
      placeholder={secretPlaceholder}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
      className="h-7 w-full text-xs sm:w-64"
    />
  );
}

export function AutosavingPluginSetting({
  descriptor,
  pluginId,
  settingKey,
  storedValue,
  valuesVersion,
}: {
  descriptor: PluginSettingFieldDescriptor;
  pluginId: string;
  settingKey: string;
  storedValue: unknown;
  valuesVersion: object;
}) {
  const isGlobalInstructions =
    pluginId === "custom-instructions" && settingKey === "instructions";
  const queryClient = useQueryClient();
  const errorDomId = useId();
  const baselineDraft = deriveDraftFromStored(descriptor, storedValue);

  const [draftState, setDraftState] = useState<
    | { kind: "active"; value: string | boolean }
    | { kind: "settled"; value: string | boolean; staleVersion: object }
    | null
  >(null);
  const [inFlightCount, setInFlightCount] = useState(0);
  const latestEditSeqRef = useRef(0);

  const saveMutation = useMutation({
    scope: { id: `plugin-setting:${pluginId}:${settingKey}` },
    mutationFn: ({
      raw,
    }: {
      raw: string | boolean | typeof BAD_NUMBER_SENTINEL;
      seq: number;
    }) => {
      if (raw === BAD_NUMBER_SENTINEL) {
        throw new Error("Enter a finite number");
      }
      let payloadValue: string | number | boolean | null = raw;
      if (descriptor.type === "number") {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        const parsed = Number(trimmed);
        if (trimmed.length > 0 && !Number.isFinite(parsed)) {
          throw new Error("Enter a finite number");
        }
        payloadValue = trimmed.length === 0 ? null : parsed;
      }
      return updatePluginSettings(fetch, pluginId, {
        [settingKey]: payloadValue,
      });
    },
    onSuccess: (updatedView, variables) => {
      applyPluginSettingsView({ queryClient, pluginId, view: updatedView });
      void invalidateMachineProviders({ queryClient });
      if (variables.seq === latestEditSeqRef.current) {
        setDraftState({
          kind: "settled",
          value: deriveDraftFromStored(
            descriptor,
            updatedView.values[settingKey],
          ),
          staleVersion: valuesVersion,
        });
      }
    },
    onSettled: () => {
      setInFlightCount((count) => Math.max(0, count - 1));
    },
  });

  const isSaving = inFlightCount > 0 || saveMutation.isPending;
  const currentDraft =
    draftState === null
      ? baselineDraft
      : draftState.kind === "active" ||
          draftState.staleVersion === valuesVersion
        ? draftState.value
        : baselineDraft;

  const enqueueSave = (
    raw: string | boolean | typeof BAD_NUMBER_SENTINEL,
    seq: number,
  ): void => {
    setInFlightCount((count) => count + 1);
    saveMutation.mutate({ raw, seq });
  };

  const handleFieldChange = (nextValue: string | boolean): void => {
    const seq = latestEditSeqRef.current + 1;
    latestEditSeqRef.current = seq;
    setDraftState({ kind: "active", value: nextValue });
    if (!isSaving) saveMutation.reset();
    if (!isTextOrNumberField(descriptor)) {
      enqueueSave(nextValue, seq);
    }
  };

  const handleFieldBlur = (
    event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>,
  ): void => {
    if (isGlobalInstructions || !isTextOrNumberField(descriptor)) return;

    if (descriptor.type === "number" && event.currentTarget.validity.badInput) {
      const seq = latestEditSeqRef.current + 1;
      latestEditSeqRef.current = seq;
      setDraftState(null);
      enqueueSave(BAD_NUMBER_SENTINEL, seq);
      return;
    }

    if (descriptor.type === "number") {
      const trimmed =
        typeof currentDraft === "string" ? currentDraft.trim() : "";
      const parsed = Number(trimmed);
      const unchangedNumber =
        (trimmed.length === 0 && storedValue === undefined) ||
        (trimmed.length > 0 && parsed === storedValue && !isSaving);
      if (unchangedNumber) {
        setDraftState(null);
        return;
      }
    }

    const skipUnchangedOrEmptySecret =
      (currentDraft === storedValue && !isSaving) ||
      (descriptor.type === "string" &&
        descriptor.secret === true &&
        currentDraft === "");
    if (skipUnchangedOrEmptySecret) {
      setDraftState(null);
      return;
    }

    const seq = latestEditSeqRef.current + 1;
    latestEditSeqRef.current = seq;
    setDraftState({ kind: "active", value: currentDraft });
    enqueueSave(currentDraft, seq);
  };

  const handleExplicitSave = (): void => {
    const seq = latestEditSeqRef.current + 1;
    latestEditSeqRef.current = seq;
    setDraftState({ kind: "active", value: currentDraft });
    enqueueSave(currentDraft, seq);
  };

  const failureText = saveMutation.isError
    ? getMutationErrorMessage({
        error: saveMutation.error,
        fallbackMessage: "Could not save this setting",
      })
    : null;
  const hasChanges = currentDraft !== storedValue || saveMutation.isError;
  const multiline = usesMultilineEditor(descriptor);

  const fieldBody = (
    <div className="space-y-1">
      <SettingInputControl
        ariaDescribedBy={failureText !== null ? errorDomId : undefined}
        ariaInvalid={failureText !== null}
        descriptor={
          isGlobalInstructions
            ? { ...descriptor, label: "Global default" }
            : descriptor
        }
        storedValue={storedValue}
        draft={currentDraft}
        onBlur={handleFieldBlur}
        onChange={handleFieldChange}
      />
      {failureText !== null ? (
        <p id={errorDomId} className="text-xs text-destructive" role="alert">
          {failureText}
        </p>
      ) : null}
      {multiline ? (
        <div className="flex justify-end">
          <Button
            variant="outline"
            size="sm"
            disabled={!hasChanges || saveMutation.isPending}
            onClick={handleExplicitSave}
          >
            {saveMutation.isPending ? "Saving…" : hasChanges ? "Save" : "Saved"}
          </Button>
        </div>
      ) : null}
    </div>
  );

  if (isGlobalInstructions) {
    return (
      <SettingsSection
        title="Global default"
        description="Applies to every harness and model on this host."
      >
        {fieldBody}
      </SettingsSection>
    );
  }

  return (
    <SettingsWithControl
      label={descriptor.label}
      labelBadge={
        descriptor.type === "string" && descriptor.secret === true
          ? "secret"
          : undefined
      }
      controlPlacement={multiline ? "below" : "inline"}
      {...(descriptor.description !== undefined
        ? { description: descriptor.description }
        : {})}
    >
      {fieldBody}
    </SettingsWithControl>
  );
}
