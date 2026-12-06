import {
  memo,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  defaultAppSettings,
  pluginCommandId,
  type AppDefaultKeybindings,
  type AppKeybindingOverrides,
  type AppShortcut,
  type KeyboardCommandId,
} from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import { AppCommandShortcutPill } from "@/components/commands/AppCommandShortcutHint";
import {
  SettingsBadge,
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section";
import {
  useUpdateGeneralSettings,
  useUpdateKeyboardSettings,
} from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { usePluginCommandBindings } from "@/hooks/usePluginCommandBindings";
import { APP_COMMAND_GROUPS } from "@/lib/app-command-metadata";
import {
  browserPlatform,
  formatAppShortcut,
  presentAppShortcut,
} from "@/lib/app-keybindings";
import { useClipboardCopy } from "@/lib/clipboard";
import {
  areAppShortcutsEqual,
  appShortcutFromInput,
  canAssignAppShortcut,
  getCommandShortcut,
  getShortcutConflicts,
  isAppCommandAvailableForClient,
  resetCommandShortcutOverride,
  setCommandShortcutOverride,
} from "@/lib/keyboard-shortcut-settings";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

const EMPTY_OVERRIDES: AppKeybindingOverrides = [];
const EMPTY_NAMES: readonly string[] = [];
const AGENT_TIP_SHORTCUT: AppShortcut = {
  key: "w",
  mod: true,
  meta: false,
  control: false,
  alt: false,
  shift: true,
};

interface CommandRowModel {
  availableOnClient: boolean;
  command: KeyboardCommandId;
  conflicts: readonly string[];
  customized: boolean;
  defaultConflicts: readonly string[];
  description: string;
  desktopDefault: AppShortcut | null;
  desktopOnly: boolean;
  label: string;
  shortcut: AppShortcut | null;
  webDefault: AppShortcut | null;
}

interface PendingConflict {
  command: KeyboardCommandId;
  shortcut: AppShortcut;
  conflicts: readonly KeyboardCommandId[];
  targetGeneration: number | null;
}

function sameShortcut(
  left: AppShortcut | null,
  right: AppShortcut | null,
): boolean {
  return (
    left === right ||
    (left !== null && right !== null && areAppShortcutsEqual(left, right))
  );
}

function sameStringList(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => item === right[index])
  );
}

function sameRowModel(left: CommandRowModel, right: CommandRowModel): boolean {
  return (
    left.command === right.command &&
    left.label === right.label &&
    left.description === right.description &&
    left.availableOnClient === right.availableOnClient &&
    left.customized === right.customized &&
    left.desktopOnly === right.desktopOnly &&
    sameShortcut(left.shortcut, right.shortcut) &&
    sameShortcut(left.webDefault, right.webDefault) &&
    sameShortcut(left.desktopDefault, right.desktopDefault) &&
    sameStringList(left.conflicts, right.conflicts) &&
    sameStringList(left.defaultConflicts, right.defaultConflicts)
  );
}

function getDesktopOnlyCommands(
  defaults: AppDefaultKeybindings,
): ReadonlySet<KeyboardCommandId> {
  const status = new Map<KeyboardCommandId, boolean>();
  for (const binding of defaults) {
    status.set(
      binding.command,
      (status.get(binding.command) ?? true) && binding.desktopOnly,
    );
  }
  const result = new Set<KeyboardCommandId>();
  for (const [command, desktopOnly] of status) {
    if (desktopOnly) result.add(command);
  }
  return result;
}

const ShortcutRecorder = memo(
  function ShortcutRecorder({
    command,
    disabled,
    label,
    onChange,
    onRecordingChange,
    platform,
    recording,
    shortcut,
  }: {
    command: KeyboardCommandId;
    disabled: boolean;
    label: string;
    onChange: (command: KeyboardCommandId, shortcut: AppShortcut) => void;
    onRecordingChange: (command: KeyboardCommandId | null) => void;
    platform: string;
    recording: boolean;
    shortcut: AppShortcut | null;
  }) {
    const [error, setError] = useState<string | null>(null);
    const presentation =
      shortcut === null ? null : presentAppShortcut(shortcut, platform);
    const visibleError = recording ? error : null;

    function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (!recording) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setError(null);
        onRecordingChange(null);
        return;
      }
      const next = appShortcutFromInput(event, platform);
      if (next === null) {
        setError("Press a non-modifier key.");
        return;
      }
      if (!canAssignAppShortcut(command, next)) {
        setError("Use Command, Control, or Alt with a key.");
        return;
      }
      setError(null);
      onChange(command, next);
      onRecordingChange(null);
    }

    return (
      <div className="flex flex-col items-end gap-1">
        <Button
          aria-label={
            recording
              ? `Recording shortcut for ${label}. Press keys or Escape to cancel.`
              : `Record shortcut for ${label}, current shortcut ${presentation?.label ?? "unassigned"}`
          }
          aria-pressed={recording}
          className={cn(
            "h-7 min-w-24 px-2 text-xs",
            recording && "border-ring text-foreground",
          )}
          disabled={disabled}
          onBlur={() => {
            setError(null);
            if (recording) onRecordingChange(null);
          }}
          onClick={() => {
            if (recording) return;
            setError(null);
            onRecordingChange(command);
          }}
          onKeyDown={handleKeyDown}
          size="sm"
          type="button"
          variant="outline"
        >
          {recording ? (
            "Press keys"
          ) : presentation === null ? (
            "Unassigned"
          ) : (
            <AppCommandShortcutPill
              className="rounded-none bg-transparent px-0 py-0 text-foreground opacity-100"
              shortcut={presentation}
            />
          )}
        </Button>
        {visibleError ? (
          <p className="text-xs text-destructive" role="alert">
            {visibleError}
          </p>
        ) : null}
      </div>
    );
  },
  (left, right) =>
    left.command === right.command &&
    left.disabled === right.disabled &&
    left.label === right.label &&
    left.onChange === right.onChange &&
    left.onRecordingChange === right.onRecordingChange &&
    left.platform === right.platform &&
    left.recording === right.recording &&
    sameShortcut(left.shortcut, right.shortcut),
);

function DefaultShortcuts({
  desktopDefault,
  label,
  platform,
  webDefault,
}: {
  desktopDefault: AppShortcut | null;
  label: string;
  platform: string;
  webDefault: AppShortcut | null;
}) {
  if (webDefault === null && desktopDefault === null) return null;
  const split =
    webDefault !== null &&
    desktopDefault !== null &&
    !areAppShortcutsEqual(webDefault, desktopDefault);
  const shared = split ? null : (webDefault ?? desktopDefault);

  return (
    <div
      aria-label={`${split ? "Default shortcuts" : "Default shortcut"} for ${label}`}
      className="mt-1.5 flex flex-wrap items-center gap-1.5"
    >
      <span className="text-xs text-subtle-foreground/75">
        {split ? "Defaults:" : "Default:"}
      </span>
      {shared !== null ? (
        <AppCommandShortcutPill
          ariaHidden={false}
          className="bg-muted/40 px-1.5 py-0.5 text-foreground opacity-100"
          shortcut={presentAppShortcut(shared, platform)}
        />
      ) : (
        (
          [
            ["Web", webDefault!],
            ["Desktop", desktopDefault!],
          ] as const
        ).map(([surface, shortcut]) => (
          <span
            key={surface}
            className="inline-flex items-stretch overflow-hidden rounded border border-border text-foreground"
          >
            <span className="inline-flex items-center bg-muted/40 px-1.5 text-2xs leading-none text-subtle-foreground">
              {surface}
            </span>
            <AppCommandShortcutPill
              ariaHidden={false}
              className="rounded-none border-l border-border bg-transparent px-1.5 py-0.5 text-foreground opacity-100"
              shortcut={presentAppShortcut(shortcut, platform)}
            />
          </span>
        ))
      )}
    </div>
  );
}

const KeyboardCommandRow = memo(
  function KeyboardCommandRow({
    onChange,
    onRecordingChange,
    onReset,
    pending,
    platform,
    recording,
    row,
  }: {
    onChange: (
      command: KeyboardCommandId,
      shortcut: AppShortcut | null,
    ) => void;
    onRecordingChange: (command: KeyboardCommandId | null) => void;
    onReset: (command: KeyboardCommandId) => void;
    pending: boolean;
    platform: string;
    recording: boolean;
    row: CommandRowModel;
  }) {
    return (
      <div
        aria-busy={pending || undefined}
        className={cn(
          "flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:gap-5",
          pending && "opacity-50",
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <p className="text-sm text-foreground">{row.label}</p>
            {row.desktopOnly ? <SettingsBadge>Desktop</SettingsBadge> : null}
            {row.customized ? <SettingsBadge>Custom</SettingsBadge> : null}
          </div>
          <p className="mt-0.5 text-xs leading-snug text-subtle-foreground/75">
            {row.description}
          </p>
          <DefaultShortcuts
            desktopDefault={row.desktopDefault}
            label={row.label}
            platform={platform}
            webDefault={row.webDefault}
          />
          {row.defaultConflicts.length > 0 ? (
            <p className="mt-1 text-xs text-warning-text">
              Default shortcut left unbound: also used by{" "}
              {row.defaultConflicts.join(", ")}.
            </p>
          ) : null}
          {row.conflicts.length > 0 ? (
            <p className="mt-1 text-xs text-warning-text">
              Also used by {row.conflicts.join(", ")}. Context determines which
              command runs.
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-start justify-end gap-1">
          <ShortcutRecorder
            command={row.command}
            disabled={!row.availableOnClient}
            label={row.label}
            onChange={onChange}
            onRecordingChange={onRecordingChange}
            platform={platform}
            recording={recording}
            shortcut={row.shortcut}
          />
          <Button
            aria-label={`Clear shortcut for ${row.label}`}
            className="size-7"
            disabled={!row.availableOnClient || row.shortcut === null}
            onClick={() => onChange(row.command, null)}
            size="icon"
            type="button"
            variant="ghost"
          >
            <Icon name="X" className="size-3.5" />
          </Button>
          <Button
            aria-label={`Reset shortcut for ${row.label}`}
            className="size-7"
            disabled={!row.availableOnClient || !row.customized}
            onClick={() => onReset(row.command)}
            size="icon"
            type="button"
            variant="ghost"
          >
            <Icon name="RotateCcw" className="size-3.5" />
          </Button>
        </div>
      </div>
    );
  },
  (left, right) =>
    left.onChange === right.onChange &&
    left.onRecordingChange === right.onRecordingChange &&
    left.onReset === right.onReset &&
    left.pending === right.pending &&
    left.platform === right.platform &&
    left.recording === right.recording &&
    sameRowModel(left.row, right.row),
);

// Tells users any agent can change shortcuts for them (room-cli settings keyboard).
function AgentShortcutTip({ platform }: { platform: string }) {
  const keys = formatAppShortcut(AGENT_TIP_SHORTCUT, platform);
  // Mac symbols read better without gaps ("⇧⌘W"); keep "Ctrl + Shift + W" as is.
  const prompt = `Set Archive thread to ${keys.includes("+") ? keys : keys.replaceAll(" ", "")}`;
  const { copied, copy } = useClipboardCopy({ text: prompt });

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 bg-primary px-4 py-3 text-primary-foreground">
      <div className="flex min-w-0 items-center gap-3">
        <Icon name="Zap" className="size-4 shrink-0" />
        <span className="text-[10px] font-bold tracking-[0.2em] uppercase">
          Pro tip
        </span>
        <span className="text-sm font-semibold">
          Your agents can change these.
        </span>
      </div>
      <div className="flex min-w-0 items-stretch bg-black text-xs text-white">
        <span className="truncate px-3 py-1.5 font-mono">“{prompt}”</span>
        <button
          className="flex shrink-0 items-center gap-1.5 border-l border-white/15 px-3 py-1.5 font-semibold hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          onClick={() => void copy()}
          type="button"
        >
          <Icon name={copied ? "Check" : "Copy"} className="size-3.5" />
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </div>
  );
}

export function KeyboardSettingsSection() {
  const systemConfig = useSystemConfig();
  const updateGeneralSettings = useUpdateGeneralSettings();
  const {
    isPending: isKeyboardSettingsPending,
    mutate: mutateKeyboardSettings,
  } = useUpdateKeyboardSettings();
  const isDesktop = getRoomDesktopInfo() !== null;
  const platform = browserPlatform();
  const generalSettings =
    systemConfig.data?.generalSettings ?? defaultAppSettings;
  const {
    commands: pluginCommands,
    conflicts: defaultConflicts,
    defaults,
  } = usePluginCommandBindings();

  const serverOverrides =
    systemConfig.data?.keybindingOverrides ?? EMPTY_OVERRIDES;
  const serverOverridesKey = JSON.stringify(serverOverrides);

  const [seenServerKey, setSeenServerKey] = useState(serverOverridesKey);
  const [draft, setDraft] = useState<{
    sourceKey: string;
    value: AppKeybindingOverrides;
  } | null>(null);
  const [pendingCommandState, setPendingCommandState] =
    useState<KeyboardCommandId | null>(null);
  const [pendingConflict, setPendingConflict] =
    useState<PendingConflict | null>(null);
  const [recordingCommand, setRecordingCommand] =
    useState<KeyboardCommandId | null>(null);
  const [search, setSearch] = useState("");

  if (seenServerKey !== serverOverridesKey) {
    setSeenServerKey(serverOverridesKey);
    if (draft !== null) setDraft(null);
  }

  const overrides =
    draft !== null && draft.sourceKey === serverOverridesKey
      ? draft.value
      : serverOverrides;

  const commandGroups = useMemo(
    () =>
      pluginCommands.length === 0
        ? APP_COMMAND_GROUPS
        : [
            ...APP_COMMAND_GROUPS,
            {
              label: "Plugin commands",
              commands: pluginCommands.map((entry) => ({
                command: pluginCommandId(entry.pluginId, entry.id),
                label: entry.title,
                description: `Plugin: ${entry.pluginId}`,
              })),
            },
          ],
    [pluginCommands],
  );

  const labelByCommand = useMemo(
    () =>
      new Map<KeyboardCommandId, string>(
        commandGroups.flatMap((group) =>
          group.commands.map((entry) => [entry.command, entry.label] as const),
        ),
      ),
    [commandGroups],
  );

  const rowModels = useMemo(() => {
    const desktopOnly = getDesktopOnlyCommands(defaults);
    const customizedSet = new Set(overrides.map((entry) => entry.command));
    const mapNames = (ids: readonly KeyboardCommandId[] | undefined) =>
      !ids || ids.length === 0
        ? EMPTY_NAMES
        : ids.map((id) => labelByCommand.get(id) ?? id);

    const rows = new Map<KeyboardCommandId, CommandRowModel>();
    for (const group of commandGroups) {
      for (const entry of group.commands) {
        const customized = customizedSet.has(entry.command);
        const shortcutFor = (ov: AppKeybindingOverrides, desktop: boolean) =>
          getCommandShortcut(defaults, ov, entry.command, desktop, platform);
        rows.set(entry.command, {
          availableOnClient: isAppCommandAvailableForClient(
            defaults,
            entry.command,
            isDesktop,
            platform,
          ),
          command: entry.command,
          conflicts: customized
            ? mapNames(
                getShortcutConflicts(
                  defaults,
                  overrides,
                  entry.command,
                  isDesktop,
                  platform,
                ),
              )
            : EMPTY_NAMES,
          customized,
          defaultConflicts: mapNames(defaultConflicts.get(entry.command)),
          description: entry.description,
          desktopDefault: shortcutFor(EMPTY_OVERRIDES, true),
          desktopOnly: desktopOnly.has(entry.command),
          label: entry.label,
          shortcut: shortcutFor(overrides, isDesktop),
          webDefault: shortcutFor(EMPTY_OVERRIDES, false),
        });
      }
    }
    return rows;
  }, [
    commandGroups,
    defaultConflicts,
    defaults,
    isDesktop,
    labelByCommand,
    overrides,
    platform,
  ]);

  const query = search.trim().toLowerCase();
  const visibleGroups =
    query.length === 0
      ? commandGroups
      : commandGroups.flatMap((group) => {
          const matched = group.commands.filter(
            (entry) =>
              entry.label.toLowerCase().includes(query) ||
              entry.description.toLowerCase().includes(query) ||
              entry.command.toLowerCase().includes(query),
          );
          return matched.length === 0 ? [] : [{ ...group, commands: matched }];
        });

  const latestRef = useRef({
    defaults,
    isDesktop,
    overrides,
    platform,
    pluginCommands,
    serverOverridesKey,
  });
  useLayoutEffect(() => {
    latestRef.current = {
      defaults,
      isDesktop,
      overrides,
      platform,
      pluginCommands,
      serverOverridesKey,
    };
  }, [
    defaults,
    isDesktop,
    overrides,
    platform,
    pluginCommands,
    serverOverridesKey,
  ]);

  const commitOverrides = useCallback(
    (
      next: AppKeybindingOverrides,
      pending: KeyboardCommandId | null,
      previous: AppKeybindingOverrides,
      sourceKey: string,
    ) => {
      const optimistic = { sourceKey, value: next };
      setPendingCommandState(pending);
      setDraft(optimistic);
      mutateKeyboardSettings(next, {
        onSuccess: () =>
          setDraft((current) => (current === optimistic ? null : current)),
        onError: () =>
          setDraft((current) =>
            current === optimistic ? { sourceKey, value: previous } : current,
          ),
      });
    },
    [mutateKeyboardSettings],
  );

  const assignShortcut = useCallback(
    (
      command: KeyboardCommandId,
      shortcut: AppShortcut | null,
      acknowledgedConflicts: readonly KeyboardCommandId[] | null,
    ) => {
      const current = latestRef.current;
      if (
        !isAppCommandAvailableForClient(
          current.defaults,
          command,
          current.isDesktop,
          current.platform,
        )
      ) {
        setPendingConflict(null);
        return;
      }
      let next = setCommandShortcutOverride(
        current.defaults,
        current.overrides,
        command,
        shortcut,
        current.isDesktop,
        current.platform,
      );
      const conflicts = getShortcutConflicts(
        current.defaults,
        next,
        command,
        current.isDesktop,
        current.platform,
      );
      if (shortcut !== null && conflicts.length > 0) {
        const acknowledged =
          acknowledgedConflicts === null
            ? null
            : new Set(acknowledgedConflicts);
        const hasUnacknowledged =
          acknowledged === null ||
          conflicts.some((conflict) => !acknowledged.has(conflict));
        if (hasUnacknowledged) {
          const targetPlugin = current.pluginCommands.find(
            (entry) => pluginCommandId(entry.pluginId, entry.id) === command,
          );
          setPendingConflict({
            command,
            shortcut,
            conflicts,
            targetGeneration: targetPlugin?.generation ?? null,
          });
          return;
        }
        for (const conflict of conflicts) {
          next = setCommandShortcutOverride(
            current.defaults,
            next,
            conflict,
            null,
            current.isDesktop,
            current.platform,
          );
        }
      }
      setPendingConflict(null);
      commitOverrides(
        next,
        command,
        current.overrides,
        current.serverOverridesKey,
      );
    },
    [commitOverrides],
  );

  const handleChange = useCallback(
    (command: KeyboardCommandId, shortcut: AppShortcut | null) =>
      assignShortcut(command, shortcut, null),
    [assignShortcut],
  );

  const handleReset = useCallback(
    (command: KeyboardCommandId) => {
      const current = latestRef.current;
      setPendingConflict(null);
      setRecordingCommand(null);
      commitOverrides(
        resetCommandShortcutOverride(current.overrides, command),
        command,
        current.overrides,
        current.serverOverridesKey,
      );
    },
    [commitOverrides],
  );

  const pendingCommand = isKeyboardSettingsPending ? pendingCommandState : null;
  const disabled = systemConfig.data === undefined || isKeyboardSettingsPending;
  const activePendingConflict =
    pendingConflict !== null &&
    rowModels.get(pendingConflict.command)?.availableOnClient === true &&
    (pendingConflict.targetGeneration === null ||
      pluginCommands.some(
        (entry) =>
          pluginCommandId(entry.pluginId, entry.id) ===
            pendingConflict.command &&
          entry.generation === pendingConflict.targetGeneration,
      ))
      ? pendingConflict
      : null;

  return (
    <SettingsSection
      action={
        <Button
          disabled={disabled || overrides.length === 0}
          onClick={() => {
            setPendingConflict(null);
            setRecordingCommand(null);
            commitOverrides(
              EMPTY_OVERRIDES,
              null,
              overrides,
              serverOverridesKey,
            );
          }}
          size="sm"
          type="button"
          variant="outline"
        >
          Reset all
        </Button>
      }
      description="Click a shortcut, then press its new keys. Changes sync to every Cloudroom window."
      title="Keyboard shortcuts"
    >
      <div className="space-y-5">
        <SettingsWithControl
          description="Show shortcut badges after holding Command or Control."
          label="Show keyboard hints when holding CMD / Control"
        >
          <Switch
            aria-label="Show keyboard hints when holding CMD / Control"
            checked={generalSettings.showKeyboardHints}
            disabled={
              systemConfig.data === undefined || updateGeneralSettings.isPending
            }
            onCheckedChange={(showKeyboardHints) =>
              updateGeneralSettings.mutate({
                ...generalSettings,
                showKeyboardHints,
              })
            }
          />
        </SettingsWithControl>
        <AgentShortcutTip platform={platform} />
        <Input
          aria-label="Search keyboard shortcuts"
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search shortcuts"
          value={search}
        />
        {activePendingConflict !== null ? (
          <div
            role="alert"
            className="space-y-2 rounded bg-surface-recessed p-3"
          >
            <p className="text-sm">
              Shortcut already used by{" "}
              {activePendingConflict.conflicts
                .map((id) => labelByCommand.get(id) ?? id)
                .join(", ")}
              . Replace it with{" "}
              {labelByCommand.get(activePendingConflict.command) ??
                activePendingConflict.command}
              ?
            </p>
            <div className="flex gap-2">
              <Button
                disabled={disabled}
                onClick={() =>
                  assignShortcut(
                    activePendingConflict.command,
                    activePendingConflict.shortcut,
                    activePendingConflict.conflicts,
                  )
                }
                size="sm"
              >
                Replace binding
              </Button>
              <Button
                onClick={() => setPendingConflict(null)}
                size="sm"
                variant="outline"
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        <fieldset
          className={cn(
            "m-0 min-w-0 space-y-5 border-0 p-0",
            isKeyboardSettingsPending &&
              "[&:disabled_button:not([disabled])]:opacity-100",
          )}
          disabled={disabled}
        >
          {visibleGroups.map((group) => (
            <section key={group.label}>
              <h3 className="mb-2 text-xs font-medium text-subtle-foreground">
                {group.label}
              </h3>
              <div className="divide-y divide-border">
                {group.commands.map((entry) => {
                  const row = rowModels.get(entry.command);
                  if (row === undefined) return null;
                  return (
                    <KeyboardCommandRow
                      key={entry.command}
                      onChange={handleChange}
                      onRecordingChange={setRecordingCommand}
                      onReset={handleReset}
                      pending={pendingCommand === entry.command}
                      platform={platform}
                      recording={recordingCommand === entry.command}
                      row={row}
                    />
                  );
                })}
              </div>
            </section>
          ))}
          {visibleGroups.length === 0 ? (
            <p className="py-6 text-center text-sm text-subtle-foreground">
              No shortcuts match “{search}”.
            </p>
          ) : null}
        </fieldset>
      </div>
    </SettingsSection>
  );
}
