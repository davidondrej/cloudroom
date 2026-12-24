import type { ServerAccessStatus } from "@cloudroom/server-contract";
import { isLocalOnlyUrl } from "@/lib/links/addresses";
import { useState } from "react";
import { Link } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { getPluginConfigurationRoutePath } from "@cloudroom/client-core";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { COARSE_POINTER_INPUT_HEIGHT_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { OptionPicker } from "@/components/pickers/OptionPicker";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { SettingsWithControl } from "@/components/ui/settings-section";
import { machineServerAccessBlockedReason } from "@/components/machines/machine-server-access";

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function validateDirectUrl(url: string): string | null {
  const parsed = parseUrl(url);
  if (
    parsed === null ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    return "Enter a valid HTTP or HTTPS URL without credentials";
  }
  if (isLocalOnlyUrl(url)) {
    return "Other machines cannot reach localhost. Use a domain or shared-network address.";
  }
  return null;
}

export interface MachineAccessState {
  access: ServerAccessStatus | undefined;
  disabled: boolean;
  draft: string | null;
  error: string | null;
  effective: ServerAccessStatus["providers"][number] | undefined;
  configurationMessage: string | null;
  saving: boolean;
  selected: string;
  value: string;
  editDraft: (next: string) => void;
  selectProvider: (providerId: string) => void;
  commitUrl: () => Promise<void>;
}

function useMachineAccess(): MachineAccessState {
  const config = useSystemConfig();
  const update = useUpdateGeneralSettings();
  const settings = config.data?.generalSettings;
  const access = config.data?.serverAccess;
  const value = settings?.machineServerUrl ?? "";
  const savedProviderId = access?.defaultProviderId ?? "direct";
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [committingUrl, setCommittingUrl] = useState(false);
  const [optimistic, setOptimistic] = useState<{
    token: symbol;
    providerId: string;
    fromProviderId: string;
  } | null>(null);

  const saving = update.isPending || committingUrl;
  const disabled = !settings || saving;
  const selected =
    optimistic !== null && optimistic.fromProviderId === savedProviderId
      ? optimistic.providerId
      : savedProviderId;
  const effective = access?.providers.find(
    (provider) => provider.id === selected,
  );
  const clearOptimistic = (token: symbol) =>
    setOptimistic((current) => (current?.token === token ? null : current));

  return {
    access,
    disabled,
    draft,
    error,
    effective,
    configurationMessage: machineServerAccessBlockedReason(access, selected),
    saving,
    selected,
    value,
    editDraft: (next: string) => {
      setDraft(next);
      setError(null);
    },
    selectProvider: (providerId: string) => {
      if (!settings || saving || providerId === selected) return;
      const token = Symbol();
      setOptimistic({
        token,
        providerId,
        fromProviderId: savedProviderId,
      });
      update.mutate(
        { ...settings, defaultMachineAccess: providerId },
        {
          onSuccess: () => {
            void config.refetch({ cancelRefetch: false }).then(
              (result) => {
                // Keep the optimistic choice if the reload failed, so the picker does not snap back.
                if (!result.isError) clearOptimistic(token);
              },
              () => undefined,
            );
          },
          onError: () => clearOptimistic(token),
        },
      );
    },
    commitUrl: async () => {
      if (!settings || draft === null || saving) return;
      const url = draft.trim();
      if (url === value) {
        setDraft(null);
        setError(null);
        return;
      }
      const validationError = url ? validateDirectUrl(url) : null;
      if (validationError !== null) {
        setError(validationError);
        return;
      }
      const nextSettings = {
        ...settings,
        machineServerUrl: url || null,
      };
      setCommittingUrl(true);
      try {
        await update.mutateAsync(nextSettings);
      } catch (saveError) {
        setError(
          getMutationErrorMessage({
            error: saveError,
            fallbackMessage: "Couldn't save the address.",
          }),
        );
        setCommittingUrl(false);
        return;
      }
      setError(null);
      try {
        await config.refetch({ cancelRefetch: false });
      } catch {
        // Mutation succeeded; system config will sync on the next query update.
      }
      setDraft(null);
      setCommittingUrl(false);
    },
  };
}

export function MachineAccessControls({
  onNavigate,
}: {
  onNavigate?: () => void;
}) {
  const machineAccess = useMachineAccess();
  return (
    <MachineAccessControlsContent
      machineAccess={machineAccess}
      onNavigate={onNavigate}
    />
  );
}

export function MachineAccessControlsContent({
  machineAccess,
  onNavigate,
}: {
  machineAccess: MachineAccessState;
  onNavigate?: () => void;
}) {
  const {
    access,
    configurationMessage,
    disabled,
    draft,
    effective,
    error,
    saving,
    selected,
    value,
  } = machineAccess;
  const ready = configurationMessage === null;
  const displayed = draft ?? value;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-normal text-foreground">
          Connection method
        </span>
        <OptionPicker
          modal={false}
          label="Connection method"
          value={selected}
          disabled={disabled}
          showChevronWhenDisabled
          align="end"
          options={(access?.providers ?? []).map((provider) => ({
            value: provider.id,
            label: provider.displayName,
            description: provider.description,
          }))}
          onChange={machineAccess.selectProvider}
        />
      </div>
      {selected === "direct" ? (
        <SettingsWithControl
          label="Server address"
          description={
            error !== null ? (
              <span role="alert" className="text-destructive-text">
                {error}
              </span>
            ) : parseUrl(displayed.trim())?.protocol === "http:" ? (
              <span className="text-warning-text">
                Plain HTTP sends machine keys unencrypted, so adding machines
                fails unless this server sets ROOM_ALLOW_INSECURE_SERVER_URL=1.
                Use an https:// address.
              </span>
            ) : (
              "Use your own domain or an address on a shared network. Every machine you add must be able to reach this address; localhost won’t work."
            )
          }
          controlPlacement="below"
        >
          <div className="flex max-w-xl flex-wrap items-center gap-2">
            <Input
              className="min-w-0 flex-1 basis-48"
              aria-label="Server address"
              aria-invalid={error !== null}
              value={displayed}
              placeholder={
                access?.effectiveUrl ?? "https://cloudroom.example.com"
              }
              disabled={disabled}
              onChange={(event) => machineAccess.editDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  void machineAccess.commitUrl();
                }
              }}
            />
            <Button
              variant="outline"
              className={COARSE_POINTER_INPUT_HEIGHT_CLASS}
              disabled={disabled || draft === null || draft.trim() === value}
              onClick={() => void machineAccess.commitUrl()}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </SettingsWithControl>
      ) : effective === undefined ? (
        <p className="text-xs text-subtle-foreground">
          This connection method is not installed.
        </p>
      ) : (
        <div className="@container">
          <div className="flex flex-col gap-4 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
            <div className="min-w-0 space-y-1 @md:flex-1">
              <p className="flex items-center gap-2 text-xs font-medium">
                {ready ? (
                  <span
                    className="size-2 shrink-0 rounded-full bg-success"
                    aria-hidden="true"
                  />
                ) : null}
                {ready
                  ? "Ready"
                  : effective.availability?.status === "unavailable"
                    ? "Unavailable"
                    : "Needs configuration"}
              </p>
              <p className="text-xs text-subtle-foreground">
                {configurationMessage ??
                  (effective.availability?.status === "available"
                    ? effective.availability.serverUrl
                    : null) ??
                  "Ready to add machines."}
              </p>
            </div>
            {effective.pluginId !== null && (
              <Button
                variant={ready ? "outline" : "default"}
                size="sm"
                className="w-full @md:w-auto"
                asChild
              >
                <Link
                  onClick={onNavigate}
                  to={getPluginConfigurationRoutePath({
                    pluginId: effective.pluginId,
                  })}
                >
                  {ready ? "Manage" : `Set up ${effective.displayName}`}
                  <Icon name="ArrowRight" />
                </Link>
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
