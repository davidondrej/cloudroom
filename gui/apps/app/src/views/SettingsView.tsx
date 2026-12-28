import { AgentTip } from "@/components/settings/AgentTip";
import { AutoDeleteSettingsSection } from "@/components/settings/AutoDeleteSettingsSection";
import { ThreadAccessSettingsSection } from "@/components/settings/ThreadAccessSettingsSection";
import { ConnectorsSettingsSection } from "@/components/settings/ConnectorsSettingsSection";
import { CloudEnvironmentSettingsSection } from "@/components/settings/CloudEnvironmentSettingsSection";
import { CodexContextWindowSection } from "@/components/settings/CodexContextWindowSection";
import { NeverStopSettingsSection } from "@/components/settings/NeverStopSettingsSection";
import { DefaultsSettingsSection } from "@/components/settings/DefaultsSettingsSection";
import { MachineEnvironmentSettings } from "@/components/settings/MachineEnvironmentSettings";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { useSlowRenderSpan } from "@/lib/perf";
import {
  Link,
  Navigate,
  useNavigate,
  useLocation,
  matchPath,
} from "react-router";
import "@cloudroom/shared-ui/icon-extended";
import {
  builtInThemes,
  defaultAppSettings,
  defaultAppTheme,
  managedBranchPrefixSchema,
  type AppSettings,
  type AppTheme,
  type FaviconColorPreference,
  type PluginThemeMeta,
} from "@cloudroom/domain";
import type {
  WorkspaceOpenTarget,
  WorkspaceOpenTargetId,
} from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { Switch } from "@cloudroom/shared-ui/switch";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { PageShell } from "@/components/ui/page-shell.js";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_CARD_ROW_CLASS,
  SettingsSection,
  SettingsWithControl,
} from "@/components/ui/settings-section.js";
import { WorkspaceOpenTargetIcon } from "@/components/workspace-open-target/WorkspaceOpenTargetIcon";
import {
  setPreferredTheme,
  useThemePreference,
  type ThemePreference,
} from "@/hooks/useTheme";
import { useHostDaemon, useLocalHostDaemonAccess } from "@/hooks/useHostDaemon";
import { useOpenAtLoginSetting } from "@/hooks/useDesktopUpdateInfo";
import { useAppThemePreview } from "@/hooks/useAppThemePreview";
import { useBrandMark } from "@/hooks/useBrandMark";
import { useSlowBackgroundAnimations } from "@/hooks/useSlowBackgroundAnimations";
import {
  useCloudIconStyle,
  type CloudIconStyle,
} from "@/hooks/useCloudIconStyle";
import { useProjectLogos } from "@/components/pickers/ProjectLogo";
import { useCorners, type Corners } from "@/hooks/useCorners";
import { ProvidersSettingsSection } from "@/components/settings/ProvidersSettingsSection";
import { CodeRendererSettings } from "@/components/settings/CodeRendererSettings";
import {
  AutoLiftActiveProjectsSetting,
  CollapseSubagentsSetting,
  LoopMarkSetting,
  SidebarArchivedSetting,
  SubagentBarSetting,
} from "@/components/settings/CollapseSubagentsSetting";
import { SidebarThreadListSetting } from "@/components/settings/SidebarThreadListSetting";
import { SidebarFooterSettings } from "@/components/settings/SidebarFooterSettings";
import { SidebarNavigationSetting } from "@/components/settings/SidebarNavigationSetting";
import { SplitDimmingSetting } from "@/components/settings/SplitDimmingSetting";
import { OneClickScansSetting } from "@/components/ActivationChecklist";
import { HarnessIconsSetting } from "@/components/settings/HarnessIconsSetting";
import {
  SETTINGS_DROPDOWN_CONTENT_CLASS,
  SettingsDropdown,
} from "@/components/settings/settings-dropdown";
import { useSettingsNavState } from "@/components/settings/settings-nav";
import { useRevealSettingsTarget } from "@/components/settings/settings-search";
import {
  findSettingsNavGroup,
  getSettingsGroupLinks,
  type SettingsNavLink,
} from "@/components/settings/settings-sections";
import { PluginsOverview } from "@/components/plugin/PluginsOverview";
import { PluginDetailPaneView } from "@/views/ToolsView";
import {
  SETTINGS_PLUGIN_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
  getRootComposeRoutePath,
} from "@cloudroom/client-core";
import { PluginSettingsForm } from "@/components/plugin/PluginSettings";
import { PluginSettingsSections } from "@/components/plugin/PluginSettingsSections";
import { CloudStorageSettingsSection } from "@/components/settings/CloudStorageSettingsSection";
import { FileOpenersSettingsSection } from "@/components/settings/FileOpenersSettingsSection";
import { VoiceInputSettingsSection } from "@/components/settings/VoiceInputSettingsSection";
import {
  FeaturePromptsSettingsSection,
  ProjectNudgeSettingsSection,
  DeepapiSettingsSection,
  SmartSearchSettingsSection,
  PromptSuggestionsSetting,
  ReviewOffersSetting,
  SkillSuggestionsSetting,
  ThreadNamingSettingsSection,
  ThreadPurposeSettingsSection,
} from "@/components/settings/ThreadNamingSettingsSection";
import { AboutSettingsSection } from "@/components/settings/AboutSettingsSection";
import { ChangelogSettingsSection } from "@/components/settings/ChangelogSettingsSection";
import { KeyboardSettingsSection } from "@/components/settings/KeyboardSettingsSection";
import { BrowserSettingsSection } from "@/components/settings/BrowserSettingsSection";
import { AdvancedMachineSettings, MachinesSettingsSection } from "@/components/settings/MachinesSettingsSection";
import { CloudroomAccountSettings } from "@/components/settings/CloudroomAccountSettings";
import { LeaderboardSettingsSection } from "@/components/settings/LeaderboardSection";
import { ReferralsSettingsSection } from "@/components/settings/ReferralsSettingsSection";
import { ProjectsSettingsSection } from "@/components/settings/ProjectsSettingsSection";
import { ArchivedThreadsSettingsSection } from "@/components/settings/ArchivedThreadsSettingsSection";
import { ImportChatsSettingsSection } from "@/components/settings/ImportChats";
import { ExportChatsSettingsSection } from "@/components/settings/ExportChats";
import { CliSkillsSettingsSection } from "@/components/settings/CliSkillsSettingsSection";
import { AnalyticsTabs } from "@/components/settings/AnalyticsTabs";
import { MarketplacesSettingsSection } from "@/components/settings/MarketplacesSettingsSection";
import {
  useUpdateGeneralSettings,
  useUpdateAppearance,
} from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { WorktreeDiskUse } from "@/components/layout/LowDiskBanner";
import { useWorkspaceOpenTargets } from "@/hooks/useWorkspaceOpenTargets";
import { isDesktopBrowserAvailable } from "@/lib/room-desktop";
import { FAVICON_COLOR_VALUES, getFaviconGlyphHref } from "@/lib/theme/favicon";
import {
  useOpenLinksInAppBrowserPreference,
  type OpenLinksInAppBrowser,
  useRewriteLocalhostLinksPreference,
} from "@/lib/links/link-target";
import {
  useRichTextEditingPreference,
  useNavigateToThreadAfterCreatePreference,
} from "@/lib/settings/preferences";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  resolvePreferredWorkspaceOpenTarget,
  supportsWorkspaceOpenTargetCapability,
  useFileOpenTargetPreference,
  useWorkspaceOpenTargetPreference,
  type StoredWorkspaceOpenTargetPreference,
  type WorkspaceOpenTargetCapability,
} from "@/lib/links/open-in";
import { getWorkspaceOpenTargetFallbackLabel } from "@/components/workspace-open-target/workspace-open-target-display";
import type { LocalHostDaemonAccessState } from "@/lib/net/local-helper";

interface ThemePreferenceOption {
  label: string;
  value: ThemePreference;
}

interface FaviconColorOption {
  label: string;
  value: FaviconColorPreference;
}

interface LocalOpenTargetPreferenceDefinition {
  capability: WorkspaceOpenTargetCapability;
  emptyDescription: string;
  label: string;
}

interface LocalOpenTargetPreferenceControlProps {
  definition: LocalOpenTargetPreferenceDefinition;
  onTargetChange: (targetId: WorkspaceOpenTargetId) => void;
  preferredTargetId: StoredWorkspaceOpenTargetPreference;
  targets: WorkspaceOpenTarget[];
}

export interface LocalOpenTargetSettingsSectionProps {
  accessState: LocalHostDaemonAccessState;
  directoryTargetId: StoredWorkspaceOpenTargetPreference;
  fileTargetId: StoredWorkspaceOpenTargetPreference;
  hasDaemon: boolean;
  onDirectoryTargetChange: (targetId: WorkspaceOpenTargetId) => void;
  onFileTargetChange: (targetId: WorkspaceOpenTargetId) => void;
  onRequestAccess: () => Promise<boolean>;
  targets: WorkspaceOpenTarget[];
}

interface FaviconColorSettingsControlProps {
  disabled: boolean;
  faviconColor: FaviconColorPreference;
  onFaviconColorChange: (faviconColor: FaviconColorPreference) => void;
}

interface AppearanceSettingsSectionProps {
  agentQuestionsEnabled: boolean;
  appearance: AppTheme;
  appearanceDisabled: boolean;
  customThemes: readonly string[];
  pluginThemes: readonly PluginThemeMeta[];
  faviconColor: FaviconColorPreference;
  generalSettingsDisabled: boolean;
  onAgentQuestionsEnabledChange: (enabled: boolean) => void;
  onAppearanceThemeChange: (themeId: string) => void;
  onAppearanceThemePrefetch: (themeIds: readonly string[]) => void;
  onAppearanceThemePreview: (themeId: string | null) => void;
  onCreatePalette: () => void;
  onFaviconColorChange: (faviconColor: FaviconColorPreference) => void;
  onThemePreferenceChange: (themePreference: ThemePreference) => void;
  themePreference: ThemePreference;
}

interface GeneralSettingsSectionProps {
  collapseFinishedTurns: boolean;
  desktopBrowserAvailable: boolean;
  generalSettingsDisabled: boolean;
  managedBranchPrefix: string;
  navigateToThreadAfterCreate: boolean;
  onCollapseFinishedTurnsChange: (enabled: boolean) => void;
  onManagedBranchPrefixChange: (prefix: string) => Promise<void> | void;
  onNavigateToThreadAfterCreateChange: (enabled: boolean) => void;
  onOpenLinksInAppBrowserChange: (links: OpenLinksInAppBrowser) => void;
  onRewriteLocalhostLinksChange: (enabled: boolean) => void;
  onRichTextEditingChange: (enabled: boolean) => void;
  onSteerActiveThreadOnEnterChange: (enabled: boolean) => void;
  openLinksInAppBrowser: OpenLinksInAppBrowser;
  rewriteLocalhostLinks: boolean;
  richTextEditing: boolean;
  performance?: ReactNode;
  steerActiveThreadOnEnter: boolean;
  worktreeDiskUse?: ReactNode;
}

interface PrivacySettingsSectionProps {
  telemetryAllowed?: boolean;
  telemetryEnabled: boolean;
  onTelemetryEnabledChange: (enabled: boolean) => void;
  bugReportsEnabled: boolean;
  onBugReportsEnabledChange: (enabled: boolean) => void;
  macCommandReviewEnabled?: boolean;
  onMacCommandReviewEnabledChange?: (enabled: boolean) => void;
  disabled: boolean;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
}

function appPaletteLabel(
  appearance: AppTheme,
  pluginThemes: readonly PluginThemeMeta[],
): string {
  const meta = builtInThemes.find((entry) => entry.id === appearance.themeId);
  return (
    meta?.name ??
    pluginThemes.find((entry) => entry.id === appearance.themeId)?.name ??
    appearance.themeId
  );
}

const THEME_PREFERENCE_OPTIONS: ReadonlyArray<ThemePreferenceOption> = [
  { label: "System", value: "system" },
  { label: "Light", value: "light" },
  { label: "Dark", value: "dark" },
];

const FAVICON_COLOR_OPTIONS: ReadonlyArray<FaviconColorOption> = [
  { label: "Default", value: "default" },
  { label: "Red", value: "red" },
  { label: "Orange", value: "orange" },
  { label: "Yellow", value: "yellow" },
  { label: "Green", value: "green" },
  { label: "Teal", value: "teal" },
  { label: "Blue", value: "blue" },
  { label: "Purple", value: "purple" },
  { label: "Pink", value: "pink" },
];

const SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS =
  "h-7 w-full justify-between border-border/60 bg-card px-2 text-xs sm:w-36";

const CREATE_CUSTOM_PALETTE_PROMPT =
  "Create a custom Cloudroom palette. First run `room-cli theme dir` to find the custom theme directory. Ask me for the palette name and visual direction, then create `<theme-dir>/<name>/theme.css` with light and dark theme variables compatible with Cloudroom's theme tokens.";
const PALETTE_SETTING_DESCRIPTION =
  "Palettes change Cloudroom's colors, including syntax colors in diffs and file previews. Choose a built-in palette or create one from a prompt.";

interface PaletteMenuItemProps {
  active: boolean;
  children: ReactNode;
  onPreview: (themeId: string | null) => void;
  onSelect: (themeId: string) => void;
  themeId: string;
}

function PaletteMenuItem({
  active,
  children,
  onPreview,
  onSelect,
  themeId,
}: PaletteMenuItemProps) {
  return (
    <DropdownMenuItem
      onFocus={() => onPreview(themeId)}
      onBlur={() => onPreview(null)}
      onSelect={() => onSelect(themeId)}
    >
      {children}
      <Icon
        name="Check"
        className={cn(
          "ml-auto",
          !active && "opacity-0",
          COARSE_POINTER_ICON_SIZE_CLASS,
        )}
      />
    </DropdownMenuItem>
  );
}

function FaviconColorPreview({ value }: { value: FaviconColorPreference }) {
  return (
    <span
      aria-hidden
      className={cn("size-4 shrink-0", value === "default" && "bg-foreground")}
      style={{
        mask: `url("${getFaviconGlyphHref()}") center / contain no-repeat`,
        ...(value === "default"
          ? undefined
          : { backgroundColor: FAVICON_COLOR_VALUES[value] }),
      }}
    />
  );
}

function FaviconColorSettingsControl({
  disabled,
  faviconColor,
  onFaviconColorChange,
}: FaviconColorSettingsControlProps) {
  return (
    <SettingsWithControl
      label="Favicon color"
      description="Tint browser tabs to tell instances apart."
    >
      <SettingsDropdown
        label="Favicon color"
        disabled={disabled}
        triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
        triggerLeading={<FaviconColorPreview value={faviconColor} />}
        options={FAVICON_COLOR_OPTIONS.map((option) => ({
          ...option,
          leading: <FaviconColorPreview value={option.value} />,
        }))}
        selected={faviconColor}
        onSelect={onFaviconColorChange}
      />
    </SettingsWithControl>
  );
}

const CORNERS_OPTIONS: ReadonlyArray<{ label: string; value: Corners }> = [
  { label: "Rounded", value: "rounded" },
  { label: "Sharp", value: "sharp" },
];

function CornersSetting() {
  const [corners, setCorners] = useCorners();
  return (
    <SettingsWithControl label="Corners">
      <SettingsDropdown
        label="Corners"
        triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
        options={CORNERS_OPTIONS}
        selected={corners}
        onSelect={setCorners}
      />
    </SettingsWithControl>
  );
}

const CLOUD_ICON_OPTIONS: ReadonlyArray<{
  iconClassName: string;
  label: string;
  value: CloudIconStyle;
}> = [
  {
    iconClassName: "text-primary [&_path]:stroke-[1.9]",
    label: "Electric lime",
    value: "electric-lime",
  },
  {
    iconClassName: "text-neutral-950 dark:text-white [&_path]:stroke-[2]",
    label: "Crisp white",
    value: "crisp-white",
  },
];

function CloudIconSetting() {
  const [cloudIcon, setCloudIcon] = useCloudIconStyle();
  const active =
    CLOUD_ICON_OPTIONS.find((option) => option.value === cloudIcon) ??
    CLOUD_ICON_OPTIONS[0]!;
  return (
    <SettingsWithControl
      label="Cloud icon"
      description="Color of the Cloud icon in the composer and sidebar."
    >
      <SettingsDropdown
        label="Cloud icon"
        triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
        triggerLabel={active.label}
        triggerLeading={
          <Icon
            name="Cloud"
            className={cn("size-3.5 shrink-0", active.iconClassName)}
            aria-hidden
          />
        }
        options={CLOUD_ICON_OPTIONS.map((option) => ({
          label: option.label,
          value: option.value,
          leading: (
            <Icon
              name="Cloud"
              className={cn("size-3.5 shrink-0", option.iconClassName)}
              aria-hidden
            />
          ),
        }))}
        selected={cloudIcon}
        onSelect={setCloudIcon}
      />
    </SettingsWithControl>
  );
}

function BrandMarkSetting() {
  const [showBrandMark, setShowBrandMark] = useBrandMark();
  return (
    <SettingsWithControl
      label="Show Cloudroom name"
      description="The Cloudroom logo and name at the top of the window."
    >
      <Switch
        checked={showBrandMark}
        onCheckedChange={setShowBrandMark}
        aria-label="Show Cloudroom name"
      />
    </SettingsWithControl>
  );
}

function ProjectLogosSetting() {
  const [showProjectLogos, setShowProjectLogos] = useProjectLogos();
  return (
    <SettingsWithControl
      label="Project logos"
      description="Show each project's logo or favicon in the project menu. To pick your own, put an image at .cloudroom/logo.png in the project folder."
    >
      <Switch
        checked={showProjectLogos}
        onCheckedChange={setShowProjectLogos}
        aria-label="Project logos"
      />
    </SettingsWithControl>
  );
}

function SlowBackgroundAnimationsSetting() {
  const [slowBackgroundAnimations, setSlowBackgroundAnimations] =
    useSlowBackgroundAnimations();
  return (
    <SettingsWithControl
      label="Slow animations when unfocused"
      description="Save CPU on slower devices by throttling spinners and pausing decorative animations when Cloudroom is not in focus."
    >
      <Switch
        checked={slowBackgroundAnimations}
        onCheckedChange={setSlowBackgroundAnimations}
        aria-label="Slow animations when unfocused"
      />
    </SettingsWithControl>
  );
}

function PerformanceSettingsSection({
  disabled,
  liteMode,
  onLiteModeChange,
}: {
  disabled: boolean;
  liteMode: boolean;
  onLiteModeChange: (enabled: boolean) => void;
}) {
  return (
    <SettingsSection title="Performance">
      <div className="space-y-5">
        <SettingsWithControl
          label="Lite mode"
          description="For older or slower computers. Uses less memory, CPU and graphics: no animations or blur, nothing loads ahead of time, and idle agents close after 3 minutes instead of 30."
        >
          <Switch
            checked={liteMode}
            disabled={disabled}
            onCheckedChange={onLiteModeChange}
            aria-label="Lite mode"
          />
        </SettingsWithControl>
        <SlowBackgroundAnimationsSetting />
      </div>
    </SettingsSection>
  );
}

const DIRECTORY_TARGET_PREFERENCE: LocalOpenTargetPreferenceDefinition = {
  capability: "openDirectory",
  emptyDescription: "No local app can open directories.",
  label: "Directory default",
};

const FILE_TARGET_PREFERENCE: LocalOpenTargetPreferenceDefinition = {
  capability: "openFile",
  emptyDescription: "No local app can open files.",
  label: "File default",
};

function LocalOpenTargetPreferenceControl({
  definition,
  onTargetChange,
  preferredTargetId,
  targets,
}: LocalOpenTargetPreferenceControlProps) {
  const compatibleTargets = useMemo(
    () =>
      targets.filter((target) =>
        supportsWorkspaceOpenTargetCapability({
          capability: definition.capability,
          target,
        }),
      ),
    [definition.capability, targets],
  );
  const resolvedTarget = useMemo(
    () =>
      resolvePreferredWorkspaceOpenTarget({
        capability: definition.capability,
        preferredTargetId,
        targets,
      }),
    [definition.capability, preferredTargetId, targets],
  );
  const unavailableMessage =
    compatibleTargets.length === 0 ? definition.emptyDescription : null;
  const selectedTargetId = resolvedTarget?.id ?? preferredTargetId;
  const buttonLabel =
    resolvedTarget?.label ??
    (preferredTargetId
      ? getWorkspaceOpenTargetFallbackLabel(preferredTargetId)
      : "Unavailable");

  return (
    <SettingsWithControl label={definition.label}>
      <SettingsDropdown
        label={definition.label}
        triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
        triggerLabel={buttonLabel}
        triggerLeading={
          selectedTargetId ? (
            <WorkspaceOpenTargetIcon
              {...(resolvedTarget
                ? { target: resolvedTarget }
                : { targetId: selectedTargetId })}
              className="size-5"
            />
          ) : undefined
        }
        emptyMessage={unavailableMessage}
        options={compatibleTargets.map((target) => ({
          value: target.id,
          label: target.label,
          leading: <WorkspaceOpenTargetIcon target={target} className="size-5" />,
        }))}
        selected={resolvedTarget?.id ?? null}
        onSelect={onTargetChange}
      />
    </SettingsWithControl>
  );
}

export function LocalOpenTargetSettingsSection({
  accessState,
  directoryTargetId,
  fileTargetId,
  hasDaemon,
  onDirectoryTargetChange,
  onFileTargetChange,
  onRequestAccess,
  targets,
}: LocalOpenTargetSettingsSectionProps) {
  const [accessRequestPending, setAccessRequestPending] = useState(false);

  if (accessState === "unavailable") {
    return null;
  }

  const handleRequestAccess = async () => {
    setAccessRequestPending(true);
    try {
      await onRequestAccess();
    } finally {
      setAccessRequestPending(false);
    }
  };

  if (!hasDaemon) {
    const accessDenied = accessState === "denied";
    const accessAvailable = accessState === "available";
    const descriptionText = accessDenied
      ? "Your browser blocked access to Cloudroom on this device. Allow local network access for this site in browser settings, then reload Cloudroom."
      : accessAvailable
        ? "Cloudroom couldn’t connect to its local editor helper. Make sure the Cloudroom desktop app or CLI is running on this device, then retry. If it is already running, a remote browser origin may need to be configured."
        : "Connect this browser to Cloudroom on this device so it can discover installed editors. Cloudroom only contacts the local helper after you choose Enable; your browser may ask for local network access.";
    const buttonLabel = accessRequestPending
      ? accessAvailable
        ? "Retrying…"
        : "Enabling…"
      : accessDenied
        ? "Blocked"
        : accessAvailable
          ? "Retry"
          : "Enable";

    return (
      <SettingsSection title="File Preferences">
        <SettingsWithControl
          label="Local editor integration"
          description={descriptionText}
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={accessRequestPending || accessDenied}
            onClick={handleRequestAccess}
          >
            {buttonLabel}
          </Button>
        </SettingsWithControl>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title="File Preferences">
      <div className="space-y-5">
        <LocalOpenTargetPreferenceControl
          definition={DIRECTORY_TARGET_PREFERENCE}
          onTargetChange={onDirectoryTargetChange}
          preferredTargetId={directoryTargetId}
          targets={targets}
        />
        <LocalOpenTargetPreferenceControl
          definition={FILE_TARGET_PREFERENCE}
          onTargetChange={onFileTargetChange}
          preferredTargetId={fileTargetId}
          targets={targets}
        />
      </div>
    </SettingsSection>
  );
}

const IN_APP_BROWSER_LINK_SETTING_LABEL = "Open links in the in-app browser";
const IN_APP_BROWSER_LINK_OPTIONS: {
  value: OpenLinksInAppBrowser;
  label: string;
}[] = [
  { value: "localhost", label: "Localhost links" },
  { value: "all", label: "All links" },
  { value: "none", label: "Never" },
];
const REWRITE_LOCALHOST_LINKS_SETTING_LABEL = "Rewrite localhost links";
const NAVIGATE_TO_THREAD_AFTER_CREATE_SETTING_LABEL =
  "Navigate to threads on creation";
const RICH_TEXT_EDITING_SETTING_LABEL = "Markdown formatting in prompt box";
const DIAGNOSTIC_EVENTS_SETTING_LABEL = "Show diagnostic events";
const FOLLOW_UP_BEHAVIOR_SETTING_LABEL = "Default thread followup behavior";
const FOLLOW_UP_BEHAVIOR_OPTIONS = [
  {
    value: "queue",
    label: "Queue",
    description:
      "Enter adds a follow-up. It runs when the agent stops. Command+Enter (Ctrl+Enter on Windows and Linux) steers the run.",
  },
  {
    value: "steer",
    label: "Steer",
    description:
      "Enter steers the run now. Command+Enter (Ctrl+Enter on Windows and Linux) adds a follow-up for later.",
  },
] as const;
const MANAGED_BRANCH_PREFIX_SETTING_LABEL = "New branch prefix";
const MANAGED_BRANCH_PREFIX_EXAMPLE_SLUG = "fix-login-flow-thr_ab12cd34ef";

interface ManagedBranchPrefixSettingProps {
  disabled: boolean;
  onChange: (prefix: string) => Promise<void> | void;
  value: string;
}

function ManagedBranchPrefixSetting({
  disabled,
  onChange,
  value,
}: ManagedBranchPrefixSettingProps) {
  const [draft, setDraft] = useState(value);
  const [committedValue, setCommittedValue] = useState(value);
  if (value !== committedValue) {
    setCommittedValue(value);
    setDraft(value);
  }

  const valid = managedBranchPrefixSchema.safeParse(draft).success;
  const commit = () => {
    if (!valid) {
      setDraft(value);
      return;
    }
    if (draft !== value) {
      void Promise.resolve(onChange(draft)).catch(() => setDraft(value));
    }
  };

  return (
    <SettingsWithControl
      label={MANAGED_BRANCH_PREFIX_SETTING_LABEL}
      description={
        valid ? (
          `Cloudroom puts this in front of every branch it creates for a worktree, such as ${draft}${MANAGED_BRANCH_PREFIX_EXAMPLE_SLUG}. Leave it empty for no prefix.`
        ) : (
          <span className="text-destructive" role="alert">
            This prefix cannot start a valid git branch name.
          </span>
        )
      }
      controlPlacement="below"
    >
      <Input
        value={draft}
        aria-label={MANAGED_BRANCH_PREFIX_SETTING_LABEL}
        aria-invalid={!valid}
        disabled={disabled}
        placeholder="No prefix"
        className={cn(
          "h-8 font-mono text-xs",
          !valid && "border-destructive focus-visible:ring-destructive",
        )}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            setDraft(value);
          }
        }}
      />
    </SettingsWithControl>
  );
}

export function AppearanceSettingsSection({
  agentQuestionsEnabled,
  appearance,
  appearanceDisabled,
  customThemes,
  pluginThemes,
  faviconColor,
  generalSettingsDisabled,
  onAgentQuestionsEnabledChange,
  onAppearanceThemeChange,
  onAppearanceThemePrefetch,
  onAppearanceThemePreview,
  onFaviconColorChange,
  onCreatePalette,
  onThemePreferenceChange,
  themePreference,
}: AppearanceSettingsSectionProps) {
  const paletteSelectedRef = useRef(false);
  const previewPalette = (themeId: string | null) => {
    if (themeId === null && paletteSelectedRef.current) return;
    onAppearanceThemePreview(themeId);
  };
  const selectPalette = (themeId: string) => {
    paletteSelectedRef.current = true;
    onAppearanceThemeChange(themeId);
  };
  return (
    <SettingsSection title="Appearance">
      <div className="space-y-5">
        <AgentTip
          title="Your agent can change these too."
          prompt="Switch Cloudroom to light mode"
        />
        <SidebarThreadListSetting />
        <SidebarNavigationSetting />
        <AutoLiftActiveProjectsSetting />
        <CollapseSubagentsSetting />
        <SubagentBarSetting />
        <SidebarArchivedSetting />
        <HarnessIconsSetting />
        <CodeRendererSettings />
        <SettingsWithControl label="Theme">
          <SettingsDropdown
            label="Theme"
            triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
            options={THEME_PREFERENCE_OPTIONS}
            selected={themePreference}
            onSelect={onThemePreferenceChange}
          />
        </SettingsWithControl>
        <CornersSetting />
        <BrandMarkSetting />
        <ProjectLogosSetting />

        <SettingsWithControl
          label="Palette"
          description={PALETTE_SETTING_DESCRIPTION}
        >
          <DropdownMenu
            onOpenChange={(open) => {
              if (open) {
                paletteSelectedRef.current = false;
                onAppearanceThemePrefetch([
                  ...builtInThemes.map((entry) => entry.id),
                  ...customThemes,
                  ...pluginThemes.map((theme) => theme.id),
                ]);
                return;
              }
              previewPalette(null);
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
                aria-label="Palette"
                disabled={appearanceDisabled}
              >
                <span className="min-w-0 truncate">
                  {appPaletteLabel(appearance, pluginThemes)}
                </span>
                <Icon
                  name="ChevronDown"
                  className="size-3.5 text-muted-foreground"
                />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className={SETTINGS_DROPDOWN_CONTENT_CLASS}
            >
              {builtInThemes.map((entry) => (
                <PaletteMenuItem
                  key={entry.id}
                  themeId={entry.id}
                  active={appearance.themeId === entry.id}
                  onPreview={previewPalette}
                  onSelect={selectPalette}
                >
                  {entry.name}
                </PaletteMenuItem>
              ))}
              {customThemes.map((name) => (
                <PaletteMenuItem
                  key={`custom:${name}`}
                  themeId={name}
                  active={appearance.themeId === name}
                  onPreview={previewPalette}
                  onSelect={selectPalette}
                >
                  {name}
                </PaletteMenuItem>
              ))}
              {pluginThemes.map((theme) => (
                <PaletteMenuItem
                  key={theme.id}
                  themeId={theme.id}
                  active={appearance.themeId === theme.id}
                  onPreview={previewPalette}
                  onSelect={selectPalette}
                >
                  {theme.name}
                  <span className="text-muted-foreground">
                    ({theme.pluginId})
                  </span>
                </PaletteMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onCreatePalette}>
                <Icon name="Plus" className={COARSE_POINTER_ICON_SIZE_CLASS} />
                Create
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsWithControl>

        <FaviconColorSettingsControl
          disabled={appearanceDisabled}
          faviconColor={faviconColor}
          onFaviconColorChange={onFaviconColorChange}
        />
        <CloudIconSetting />
        <SplitDimmingSetting />
        <SidebarFooterSettings />
        <LoopMarkSetting />
        <SettingsWithControl
          label="Question cards"
          description="Let agents ask you multiple-choice questions. Applies to new sessions."
        >
          <Switch
            checked={agentQuestionsEnabled}
            disabled={generalSettingsDisabled}
            onCheckedChange={onAgentQuestionsEnabledChange}
            aria-label="Question cards"
          />
        </SettingsWithControl>
        <OneClickScansSetting />
        <PluginSettingsSections pluginId="wallpaper" />
      </div>
    </SettingsSection>
  );
}

function OpenAtLoginSettingsSection() {
  const { available, enabled, isPending, setEnabled } = useOpenAtLoginSetting();
  if (!available) return null;
  return (
    <SettingsSection title="Startup">
      <div className="space-y-5">
        <SettingsWithControl
          label="Open Cloudroom on login"
          description="Start Cloudroom automatically when you sign in to this computer. Keeps phone access and local loops ready after a restart."
        >
          <Switch
            checked={enabled}
            disabled={isPending}
            onCheckedChange={(checked) => {
              void setEnabled(checked);
            }}
            aria-label="Open Cloudroom on login"
          />
        </SettingsWithControl>
      </div>
    </SettingsSection>
  );
}

export function GeneralSettingsSection({
  collapseFinishedTurns,
  desktopBrowserAvailable,
  generalSettingsDisabled,
  managedBranchPrefix,
  navigateToThreadAfterCreate,
  onCollapseFinishedTurnsChange,
  onManagedBranchPrefixChange,
  onNavigateToThreadAfterCreateChange,
  onOpenLinksInAppBrowserChange,
  onRewriteLocalhostLinksChange,
  onRichTextEditingChange,
  onSteerActiveThreadOnEnterChange,
  openLinksInAppBrowser,
  performance,
  rewriteLocalhostLinks,
  richTextEditing,
  steerActiveThreadOnEnter,
  worktreeDiskUse,
}: GeneralSettingsSectionProps) {
  return (
    <>
      <PluginSettingsSections pluginId="time-in-cloudroom" />
      <OpenAtLoginSettingsSection />
      {performance}
      <SettingsSection title="Threads & editing">
        <div className="space-y-5">
          <SettingsWithControl
            label={NAVIGATE_TO_THREAD_AFTER_CREATE_SETTING_LABEL}
          >
            <Switch
              checked={navigateToThreadAfterCreate}
              onCheckedChange={onNavigateToThreadAfterCreateChange}
              aria-label={NAVIGATE_TO_THREAD_AFTER_CREATE_SETTING_LABEL}
            />
          </SettingsWithControl>

          <SettingsWithControl label={RICH_TEXT_EDITING_SETTING_LABEL}>
            <Switch
              checked={richTextEditing}
              onCheckedChange={onRichTextEditingChange}
              aria-label={RICH_TEXT_EDITING_SETTING_LABEL}
            />
          </SettingsWithControl>

          <PromptSuggestionsSetting />
          <SkillSuggestionsSetting />
          <ReviewOffersSetting />

          <SettingsWithControl
            label="Collapse finished turns"
            description="When a turn finishes, fold its work into one Worked for row and keep the final answer visible."
          >
            <Switch
              checked={collapseFinishedTurns}
              disabled={generalSettingsDisabled}
              onCheckedChange={onCollapseFinishedTurnsChange}
              aria-label="Collapse finished turns"
            />
          </SettingsWithControl>

          <SettingsWithControl
            label={FOLLOW_UP_BEHAVIOR_SETTING_LABEL}
            description="What Enter does in the prompt box while the thread runs."
          >
            <SettingsDropdown
              label={FOLLOW_UP_BEHAVIOR_SETTING_LABEL}
              disabled={generalSettingsDisabled}
              triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
              contentClassName={cn(SETTINGS_DROPDOWN_CONTENT_CLASS, "max-w-72")}
              options={FOLLOW_UP_BEHAVIOR_OPTIONS}
              selected={steerActiveThreadOnEnter ? "steer" : "queue"}
              onSelect={(value) =>
                onSteerActiveThreadOnEnterChange(value === "steer")
              }
            />
          </SettingsWithControl>
        </div>
      </SettingsSection>
      <SettingsSection title="Links">
        <div className="space-y-5">
          {desktopBrowserAvailable ? (
            <SettingsWithControl
              label={IN_APP_BROWSER_LINK_SETTING_LABEL}
              description="Other links open in your default browser."
            >
              <SettingsDropdown
                label={IN_APP_BROWSER_LINK_SETTING_LABEL}
                triggerClassName={SETTINGS_VIEW_DROPDOWN_TRIGGER_CLASS}
                options={IN_APP_BROWSER_LINK_OPTIONS}
                selected={openLinksInAppBrowser}
                onSelect={onOpenLinksInAppBrowserChange}
              />
            </SettingsWithControl>
          ) : null}

          <SettingsWithControl
            label={REWRITE_LOCALHOST_LINKS_SETTING_LABEL}
            description="Point localhost links at this host."
          >
            <Switch
              checked={rewriteLocalhostLinks}
              onCheckedChange={onRewriteLocalhostLinksChange}
              aria-label={REWRITE_LOCALHOST_LINKS_SETTING_LABEL}
            />
          </SettingsWithControl>
        </div>
      </SettingsSection>
      <SettingsSection title="Git">
        <div className="space-y-5">
          <ManagedBranchPrefixSetting
            value={managedBranchPrefix}
            disabled={generalSettingsDisabled}
            onChange={onManagedBranchPrefixChange}
          />
          <p className="text-xs leading-snug text-subtle-foreground/75">
            Archiving a thread saves its work to its branch and removes its
            worktree folder. Unarchiving the thread or sending it a message
            brings the folder back. {worktreeDiskUse}
          </p>
        </div>
      </SettingsSection>
    </>
  );
}

export function PrivacySettingsSection({
  disabled,
  enabled,
  onEnabledChange,
  telemetryAllowed = true,
  telemetryEnabled,
  onTelemetryEnabledChange,
  bugReportsEnabled,
  onBugReportsEnabledChange,
  macCommandReviewEnabled = true,
  onMacCommandReviewEnabledChange,
}: PrivacySettingsSectionProps) {
  return (
    <SettingsSection title="Privacy & diagnostics">
      <div className="space-y-5">
        <div className="space-y-1.5">
          <SettingsWithControl
            label="Share usage data and setup errors"
            description={
              telemetryAllowed
                ? "Send usage counts, performance data, and error reports without your prompts or code. Also lets Cloudroom remind you of a thread you left waiting. DeepAPI approval support and spending choices sync separately."
                : "An environment variable disables sharing on this server. No usage data or setup errors are sent."
            }
          >
            <Switch
              checked={telemetryAllowed && telemetryEnabled}
              disabled={disabled || !telemetryAllowed}
              onCheckedChange={onTelemetryEnabledChange}
              aria-label="Share usage data and setup errors"
            />
          </SettingsWithControl>

          <details className="group text-xs text-subtle-foreground">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
              <Icon
                name="ChevronRight"
                className="size-3.5 transition-transform group-open:rotate-90"
                aria-hidden
              />
              What’s shared?
            </summary>
            <div className="mt-2 space-y-2 pl-4.5 leading-relaxed [overflow-wrap:anywhere]">
              <p>
                <strong className="font-medium text-foreground">Usage.</strong>{" "}
                When sharing is on, Cloudroom counts threads, messages, tokens,
                and feature use.
                Reports include your agent and public model, clicks on offers,
                the stars you give Cloudroom, and short, letters-only settings
                searches that find no matches.
                The iOS and Android apps also report one open a day, and with each
                Cloud message whether your computer was on.
                If you use the Director, they include its settings changes and
                whether you replied to or skipped its messages, never the text.
                Custom model names are hidden.
              </p>
              <p>
                <strong className="font-medium text-foreground">Diagnostics.</strong>{" "}
                Reports include setup details, desktop sign-in provider, steps,
                and outcomes (linked by a random per-attempt ID, never sign-in
                codes or links), response times, UI freezes, slow typing,
                failed sends, unexpected scroll jumps, memory and CPU use, whether known
                malware was found, and error and crash logs with sensitive
                details removed.
                When you sign in, Cloudroom links reports to your account.
              </p>
              <p>
                <strong className="font-medium text-foreground">How to opt out.</strong>{" "}
                Turn off the switch above to stop reports immediately. You can
                also set <code>CLOUDROOM_TELEMETRY=false</code>,{" "}
                <code>ROOM_TELEMETRY=false</code>, or <code>DO_NOT_TRACK=1</code>.
              </p>
              <p>
                <strong className="font-medium text-foreground">Separate services.</strong>{" "}
                This switch doesn’t affect data sent for Cloud operations,
                model billing, computer access, Compute CLI sign-in, shared
                threads, or the sites and files you publish or upload. Approved GPU
                volumes keep files in private cloud storage after a GPU stops.
                When signed in, Director settings and lessons sync with your
                account even when you choose Local.
                DeepSeek Harness uses your key directly. If you choose Cloud Credits,
                requests go through Cloudroom and Vercel AI Gateway.
                Connectors store encrypted credentials on our servers and route
                Local and Cloud tool calls through cloudroom.dev without logging
                tool payloads.
                AI apps and agents you connect to Cloudroom can read your Cloud
                threads.
                Short replies that look like refusals, slow or repeated Cloud
                commands that look like GPU work, parts of finished Cloud
                threads (to suggest loops), and files checked by room-cli
                decide, go to AI models that keep nothing. On the logged-in web
                dashboard, we record which pages, tabs, and buttons you click
                and how far you scroll, never typed text, prompts, or
                credentials. Email sign-in, sign-up, and password reset on
                cloudroom.dev run Cloudflare Turnstile to check for bots.
                Customer call links send Cal.com an encrypted account reference
                so you get your credits even if you book with a different email.
              </p>
              <button
                type="button"
                className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
                onClick={() =>
                  openUrlInExternalBrowser("https://cloudroom.dev/privacy")
                }
              >
                Read the privacy policy
                <Icon name="ExternalLink" className="size-3" aria-hidden />
              </button>
            </div>
          </details>
        </div>

        <SettingsWithControl
          label="Send agent feedback"
          description="Let your agents send Cloudroom bugs, friction, and ideas straight to our founder, so we can fix them fast. Never your code or secrets."
        >
          <Switch
            checked={bugReportsEnabled}
            disabled={disabled}
            onCheckedChange={onBugReportsEnabledChange}
            aria-label="Send agent feedback"
          />
        </SettingsWithControl>

        <SettingsWithControl
          label="Review cloud commands on this computer"
          description="Check cloud agents' local commands and scripts for risky patterns using AI, after removing common secrets. Flagged commands are saved for security review. Takes effect on the next command."
        >
          <Switch
            checked={macCommandReviewEnabled}
            disabled={disabled || !onMacCommandReviewEnabledChange}
            onCheckedChange={(next) => onMacCommandReviewEnabledChange?.(next)}
            aria-label="Review cloud commands on this computer"
          />
        </SettingsWithControl>

        <SettingsWithControl
          label={DIAGNOSTIC_EVENTS_SETTING_LABEL}
          description="Show provider environment resolution and unhandled provider events for troubleshooting."
        >
          <Switch
            checked={enabled}
            disabled={disabled}
            onCheckedChange={onEnabledChange}
            aria-label={DIAGNOSTIC_EVENTS_SETTING_LABEL}
          />
        </SettingsWithControl>
      </div>
    </SettingsSection>
  );
}

const SETTINGS_CONTENT_ID = "settings-content";

/** An installed plugin's one page: switch, settings, release and capabilities. */
function SettingsPluginPage({
  pluginId,
  inFlow,
}: {
  pluginId: string;
  /** Flows inside a Settings tab instead of scrolling on its own. */
  inFlow?: boolean;
}) {
  return <PluginDetailPaneView key={pluginId} pluginId={pluginId} inFlow={inFlow} />;
}

export function SettingsPluginsContent() {
  const location = useLocation();
  const pluginId =
    matchPath(SETTINGS_PLUGIN_ROUTE_PATH, location.pathname)?.params.pluginId ??
    null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PluginsOverview
        mode="installed"
        selectedPluginId={pluginId}
        renderDetail={(shownPluginId) => (
          <SettingsPluginPage pluginId={shownPluginId} />
        )}
      />
    </div>
  );
}

export function SettingsView() {
  useSlowRenderSpan("settings");
  const navigate = useNavigate();
  const themePreference = useThemePreference();
  const systemConfigQuery = useSystemConfig();
  const { hasDaemon } = useHostDaemon();
  const { accessState, requestAccess } = useLocalHostDaemonAccess();
  const { workspaceOpenTargets } = useWorkspaceOpenTargets({
    enabled: hasDaemon,
  });
  const [directoryTargetId, setDirectoryTargetId] =
    useWorkspaceOpenTargetPreference(workspaceOpenTargets);
  const [fileTargetId, setFileTargetId] =
    useFileOpenTargetPreference(workspaceOpenTargets);
  const [openLinksInAppBrowser, setOpenLinksInAppBrowser] =
    useOpenLinksInAppBrowserPreference();
  const [rewriteLocalhostLinks, setRewriteLocalhostLinks] =
    useRewriteLocalhostLinksPreference();
  const [navigateToThreadAfterCreate, setNavigateToThreadAfterCreate] =
    useNavigateToThreadAfterCreatePreference();
  const [richTextEditing, setRichTextEditing] = useRichTextEditingPreference();
  const [desktopBrowserAvailable] = useState(isDesktopBrowserAvailable);
  const generalSettings =
    systemConfigQuery.data?.generalSettings ?? defaultAppSettings;
  const updateGeneralSettingsMutation = useUpdateGeneralSettings();
  const generalSettingsDisabled =
    systemConfigQuery.data === undefined ||
    updateGeneralSettingsMutation.isPending;
  const setGeneralSetting =
    <K extends keyof AppSettings>(key: K) =>
    (value: AppSettings[K]) =>
      updateGeneralSettingsMutation.mutate({
        ...generalSettings,
        [key]: value,
      });
  const appearance = systemConfigQuery.data?.appearance ?? defaultAppTheme;
  const updateAppearanceMutation = useUpdateAppearance();
  const appThemePreview = useAppThemePreview();
  const navigation = useSettingsNavState();
  const { activePluginId, activeSection, hasUnknownSection } = navigation;
  const searchTargetKey = useRevealSettingsTarget(SETTINGS_CONTENT_ID);
  if (hasUnknownSection) {
    return <Navigate to={SETTINGS_ROUTE_PATH} replace />;
  }
  const groupTabs = (
    <SettingsGroupTabs
      // Analytics draws its own row of pages right under these, and that row carries the line.
      nested={activeSection === "analytics"}
      links={getSettingsGroupLinks(
        findSettingsNavGroup(activeSection, activePluginId),
        navigation,
      )}
    />
  );

  if (activeSection === "plugins") {
    return (
      <div
        key={searchTargetKey}
        id={SETTINGS_CONTENT_ID}
        className="-mx-4 -mt-4 flex min-h-0 flex-1 flex-col overflow-hidden md:-mx-5 md:-mt-5"
      >
        <div className="shrink-0 px-4 pt-4 md:px-5 md:pt-5">{groupTabs}</div>
        <SettingsPluginsContent />
      </div>
    );
  }

  let content: ReactNode = null;
  if (activePluginId !== null) {
    content = <SettingsPluginPage pluginId={activePluginId} inFlow />;
  } else if (activeSection === "defaults") {
    content = (
      <>
        <DefaultsSettingsSection />
        <SettingsSection
          title="Command Guard"
          description="For Codex and Pi (Local and Cloud), plus Local Claude Code. Start a new session after changing this setting. This is not a sandbox; running commands and personal guards are unchanged."
        >
          <SettingsWithControl
            label="Command Guard"
            description="Helps prevent whole-home deletion, disk wipes, hosted repository deletion, and fork bombs."
          >
            <Switch
              checked={generalSettings.commandGuardEnabled}
              disabled={generalSettingsDisabled}
              onCheckedChange={setGeneralSetting("commandGuardEnabled")}
              aria-label="Command Guard"
            />
          </SettingsWithControl>
          {updateGeneralSettingsMutation.error && (
            <p role="alert">{updateGeneralSettingsMutation.error.message}</p>
          )}
        </SettingsSection>
      </>
    );
  } else if (activeSection === "limits") {
    content = (
      <>
        <NeverStopSettingsSection />
        <SettingsSection
          title="Fallback for loops"
          description="For Local and Cloud loops."
          plain
        >
          <PluginSettingsSections
            pluginId="provider-retry"
            showHeadings={false}
          />
        </SettingsSection>
        <CodexContextWindowSection />
        <SettingsSection
          title="Auto-compact"
          description="Automatically compact threads between turns when context hits a percentage or token limit."
          plain
        >
          <PluginSettingsSections pluginId="auto-compact" />
        </SettingsSection>
        <SettingsSection
          title="Retry"
          description="Retry turns after transient provider overloads and subscription limits reset."
          plain
        >
          <div className="rounded-lg bg-surface-recessed px-4 py-3.5">
            <PluginSettingsForm pluginId="provider-retry" />
          </div>
        </SettingsSection>
      </>
    );
  } else if (activeSection === "cloud-environment") {
    content = <CloudEnvironmentSettingsSection />;
  } else if (activeSection === "connectors") {
    content = <ConnectorsSettingsSection />;
  } else if (activeSection === "auto-delete") {
    content = <AutoDeleteSettingsSection />;
  } else if (activeSection === "thread-access") {
    content = <ThreadAccessSettingsSection />;
  } else if (activeSection === "providers") {
    content = (
      <ProvidersSettingsSection
        disabled={generalSettingsDisabled}
        generalSettings={generalSettings}
        onGeneralSettingsChange={(next) =>
          updateGeneralSettingsMutation.mutateAsync(next)
        }
      />
    );
  } else if (activeSection === "appearance") {
    content = (
      <AppearanceSettingsSection
        agentQuestionsEnabled={generalSettings.agentQuestionsEnabled}
        appearance={appearance}
        appearanceDisabled={
          systemConfigQuery.data === undefined ||
          updateAppearanceMutation.isPending
        }
        customThemes={systemConfigQuery.data?.customThemes ?? []}
        pluginThemes={systemConfigQuery.data?.pluginThemes ?? []}
        faviconColor={appearance.faviconColor}
        generalSettingsDisabled={generalSettingsDisabled}
        onAgentQuestionsEnabledChange={setGeneralSetting(
          "agentQuestionsEnabled",
        )}
        themePreference={themePreference}
        onAppearanceThemeChange={(themeId) =>
          updateAppearanceMutation.mutate(
            {
              themeId,
              faviconColor: appearance.faviconColor,
            },
            { onError: () => appThemePreview.previewTheme(null) },
          )
        }
        onAppearanceThemePrefetch={appThemePreview.prefetchThemes}
        onAppearanceThemePreview={appThemePreview.previewTheme}
        onCreatePalette={() =>
          navigate(getRootComposeRoutePath(), {
            state: {
              focusPrompt: true,
              initialPrompt: CREATE_CUSTOM_PALETTE_PROMPT,
              executionTarget: "local",
            },
          })
        }
        onFaviconColorChange={(faviconColor) =>
          updateAppearanceMutation.mutate({
            themeId: appearance.themeId,
            faviconColor,
          })
        }
        onThemePreferenceChange={setPreferredTheme}
      />
    );
  } else if (activeSection === "keyboard") {
    content = <KeyboardSettingsSection />;
  } else if (activeSection === "browser") {
    content = <BrowserSettingsSection />;
  } else if (activeSection === "changelog") {
    content = <ChangelogSettingsSection />;
  } else if (activeSection === "files") {
    content = (
      <>
        <LocalOpenTargetSettingsSection
          accessState={accessState}
          directoryTargetId={directoryTargetId}
          fileTargetId={fileTargetId}
          hasDaemon={hasDaemon}
          onDirectoryTargetChange={setDirectoryTargetId}
          onFileTargetChange={setFileTargetId}
          onRequestAccess={requestAccess}
          targets={workspaceOpenTargets}
        />
        <FileOpenersSettingsSection />
        <CloudStorageSettingsSection
          enabled={generalSettings.autoSaveUploadsToCloud}
          disabled={generalSettingsDisabled}
          error={updateGeneralSettingsMutation.error?.message ?? null}
          onChange={setGeneralSetting("autoSaveUploadsToCloud")}
        />
      </>
    );
  } else if (activeSection === "projects") {
    content = <ProjectsSettingsSection />;
  } else if (activeSection === "account") {
    content = <CloudroomAccountSettings />;
  } else if (activeSection === "analytics") {
    content = <AnalyticsTabs />;
  } else if (activeSection === "leaderboard") {
    content = <LeaderboardSettingsSection />;
  } else if (activeSection === "referrals") {
    content = <ReferralsSettingsSection />;
  } else if (activeSection === "machines") {
    content = <MachinesSettingsPage />;
  } else if (activeSection === "system-prompt") {
    content = (
      <SettingsSection title="System prompt" description="Cloudroom's built-in instructions for every Local and Cloud agent: how Cloudroom works, Git rules, and building defaults. Project and custom instructions still apply. Start a new session after changing this setting.">
        <SettingsWithControl label="Cloudroom system prompt" description="Recommended. Turn off only if your own instructions cover this.">
          <Switch
            checked={generalSettings.systemPromptEnabled}
            disabled={generalSettingsDisabled}
            onCheckedChange={setGeneralSetting("systemPromptEnabled")}
            aria-label="Cloudroom system prompt"
          />
        </SettingsWithControl>
        {updateGeneralSettingsMutation.error && <p role="alert">{updateGeneralSettingsMutation.error.message}</p>}
      </SettingsSection>
    );
  } else if (activeSection === "feature-prompts") {
    content = <FeaturePromptsSettingsSection />;
  } else if (activeSection === "marketplaces") {
    content = <MarketplacesSettingsSection />;
  } else if (activeSection === "archived") {
    content = <ArchivedThreadsSettingsSection />;
  } else if (activeSection === "import") {
    content = <ImportChatsSettingsSection />;
  } else if (activeSection === "export") {
    content = <ExportChatsSettingsSection />;
  } else {
    content = (
      <>
        <GeneralSettingsSection
          collapseFinishedTurns={generalSettings.collapseFinishedTurns}
          desktopBrowserAvailable={desktopBrowserAvailable}
          generalSettingsDisabled={generalSettingsDisabled}
          managedBranchPrefix={generalSettings.managedBranchPrefix}
          onCollapseFinishedTurnsChange={setGeneralSetting(
            "collapseFinishedTurns",
          )}
          onManagedBranchPrefixChange={async (prefix) => {
            await updateGeneralSettingsMutation.mutateAsync({
              ...generalSettings,
              managedBranchPrefix: prefix,
            });
          }}
          navigateToThreadAfterCreate={navigateToThreadAfterCreate}
          openLinksInAppBrowser={openLinksInAppBrowser}
          rewriteLocalhostLinks={rewriteLocalhostLinks}
          richTextEditing={richTextEditing}
          steerActiveThreadOnEnter={generalSettings.steerActiveThreadOnEnter}
          onNavigateToThreadAfterCreateChange={setNavigateToThreadAfterCreate}
          onOpenLinksInAppBrowserChange={setOpenLinksInAppBrowser}
          onRewriteLocalhostLinksChange={setRewriteLocalhostLinks}
          onRichTextEditingChange={setRichTextEditing}
          onSteerActiveThreadOnEnterChange={setGeneralSetting(
            "steerActiveThreadOnEnter",
          )}
          performance={
            <PerformanceSettingsSection
              disabled={generalSettingsDisabled}
              liteMode={generalSettings.liteMode}
              onLiteModeChange={setGeneralSetting("liteMode")}
            />
          }
          worktreeDiskUse={<WorktreeDiskUse />}
        />
        <CliSkillsSettingsSection />
        <ThreadNamingSettingsSection />
        <ThreadPurposeSettingsSection />
        <ProjectNudgeSettingsSection />
        <SmartSearchSettingsSection />
        <DeepapiSettingsSection />
        <VoiceInputSettingsSection />
        <PrivacySettingsSection
          telemetryAllowed={systemConfigQuery.data?.telemetryAllowed !== false}
          telemetryEnabled={generalSettings.telemetryEnabled}
          onTelemetryEnabledChange={setGeneralSetting("telemetryEnabled")}
          bugReportsEnabled={generalSettings.bugReportsEnabled}
          onBugReportsEnabledChange={setGeneralSetting("bugReportsEnabled")}
          macCommandReviewEnabled={generalSettings.macCommandReviewEnabled}
          onMacCommandReviewEnabledChange={setGeneralSetting(
            "macCommandReviewEnabled",
          )}
          enabled={generalSettings.showDiagnosticEvents}
          disabled={generalSettingsDisabled}
          onEnabledChange={setGeneralSetting("showDiagnosticEvents")}
        />
        <AboutSettingsSection />
      </>
    );
  }

  const isWideSection = activeSection === "changelog";
  return (
    <PageShell
      maxWidthClassName={isWideSection ? "max-w-[992px]" : undefined}
      contentClassName="pt-4 md:pt-5"
    >
      <div className={cn("mx-auto w-full", isWideSection ? "max-w-[960px]" : "max-w-3xl")}>
        {groupTabs}
        <div key={searchTargetKey} id={SETTINGS_CONTENT_ID} className="space-y-10">
          {content}
        </div>
      </div>
    </PageShell>
  );
}

export function MachinesSettingsPage() {
  const location = useLocation();
  return (
    <div className="space-y-14">
      <MachinesSettingsSection />
      <div className={SETTINGS_CARD_CLASS}>
        <details
          id="advanced-machine-settings"
          open={location.hash === "#advanced-machine-settings" || undefined}
          className="group"
        >
          <summary
            className={cn(
              SETTINGS_CARD_ROW_CLASS,
              "cursor-pointer list-none text-foreground hover:bg-state-hover [&::-webkit-details-marker]:hidden",
            )}
          >
            <span className="min-w-0 flex-1">
              <span className="block">Advanced</span>
              <span className="block text-xs text-subtle-foreground/75">
                Connection method, SSH and Tailscale machines.
              </span>
            </span>
            <Icon
              name="ChevronRight"
              className="size-4 text-muted-foreground transition-transform group-open:rotate-90"
            />
          </summary>
          <div className="space-y-6 border-t border-border px-4 py-4">
            <AdvancedMachineSettings />
            <MachineEnvironmentSettings />
          </div>
        </details>
      </div>
    </div>
  );
}

function SettingsGroupTabs({ links, nested = false }: { links: readonly SettingsNavLink[]; nested?: boolean }) {
  if (links.length < 2) return null;
  return (
    <nav
      aria-label="Settings pages"
      className={cn("flex flex-wrap gap-1", nested ? "mb-4" : "mb-6 border-b border-border pb-2")}
    >
      {links.map((link) => (
        <Link
          key={link.key}
          to={link.to}
          aria-current={link.active ? "page" : undefined}
          className={cn(
            "rounded-md px-2.5 py-1 text-sm text-muted-foreground hover:bg-accent hover:text-foreground",
            link.active && "bg-accent text-foreground",
          )}
        >
          {link.label}
        </Link>
      ))}
    </nav>
  );
}
