import { useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link, Navigate, matchPath, useLocation, useNavigate } from "react-router";
import "@cloudroom/shared-ui/icon-extended";
import { SETTINGS_PLUGIN_ROUTE_PATH, SETTINGS_ROUTE_PATH, getRootComposeRoutePath } from "@cloudroom/client-core";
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
import type { WorkspaceOpenTarget, WorkspaceOpenTargetId } from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import { OneClickScansSetting } from "@/components/ActivationChecklist";
import { WorktreeDiskUse } from "@/components/layout/LowDiskBanner";
import { useProjectLogos } from "@/components/pickers/ProjectLogo";
import { PluginSettingsForm } from "@/components/plugin/PluginSettings";
import { PluginSettingsSections } from "@/components/plugin/PluginSettingsSections";
import { PluginsOverview } from "@/components/plugin/PluginsOverview";
import { AboutSettingsSection } from "@/components/settings/AboutSettingsSection";
import { TimeZoneSettingsSection } from "@/components/settings/TimeZoneSettingsSection";
import { AgentTip } from "@/components/settings/AgentTip";
import { AnalyticsTabs } from "@/components/settings/AnalyticsTabs";
import { ArchivedThreadsSettingsSection } from "@/components/settings/ArchivedThreadsSettingsSection";
import { AutoDeleteSettingsSection } from "@/components/settings/AutoDeleteSettingsSection";
import { BrowserSettingsSection } from "@/components/settings/BrowserSettingsSection";
import { ChangelogSettingsSection } from "@/components/settings/ChangelogSettingsSection";
import { CliSkillsSettingsSection } from "@/components/settings/CliSkillsSettingsSection";
import { CloudEnvironmentSettingsSection } from "@/components/settings/CloudEnvironmentSettingsSection";
import { CloudroomAccountSettings } from "@/components/settings/CloudroomAccountSettings";
import { CloudStorageSettingsSection } from "@/components/settings/CloudStorageSettingsSection";
import { CodeRendererSettings } from "@/components/settings/CodeRendererSettings";
import { CodexContextWindowSection } from "@/components/settings/CodexContextWindowSection";
import {
  AutoLiftActiveProjectsSetting,
  CollapseSubagentsSetting,
  LoopMarkSetting,
  SidebarArchivedSetting,
} from "@/components/settings/CollapseSubagentsSetting";
import { ConnectorsSettingsSection } from "@/components/settings/ConnectorsSettingsSection";
import { DefaultsSettingsSection } from "@/components/settings/DefaultsSettingsSection";
import { ExportChatsSettingsSection } from "@/components/settings/ExportChats";
import { FileOpenersSettingsSection } from "@/components/settings/FileOpenersSettingsSection";
import { HarnessIconsSetting } from "@/components/settings/HarnessIconsSetting";
import { ImportChatsSettingsSection } from "@/components/settings/ImportChats";
import { KeyboardSettingsSection } from "@/components/settings/KeyboardSettingsSection";
import { LeaderboardSettingsSection } from "@/components/settings/LeaderboardSection";
import { MachineEnvironmentSettings } from "@/components/settings/MachineEnvironmentSettings";
import { AdvancedMachineSettings, MachinesSettingsSection } from "@/components/settings/MachinesSettingsSection";
import { MarketplacesSettingsSection } from "@/components/settings/MarketplacesSettingsSection";
import { NeverStopSettingsSection } from "@/components/settings/NeverStopSettingsSection";
import { ProjectsSettingsSection } from "@/components/settings/ProjectsSettingsSection";
import { ProvidersSettingsSection } from "@/components/settings/ProvidersSettingsSection";
import { ReferralsSettingsSection } from "@/components/settings/ReferralsSettingsSection";
import { SETTINGS_DROPDOWN_CONTENT_CLASS, SettingsDropdown } from "@/components/settings/settings-dropdown";
import { useSettingsNavState } from "@/components/settings/settings-nav";
import { useRevealSettingsTarget } from "@/components/settings/settings-search";
import { findSettingsNavGroup, getSettingsGroupLinks, type SettingsNavLink, type SettingsSectionId } from "@/components/settings/settings-sections";
import { SidebarFooterSettings } from "@/components/settings/SidebarFooterSettings";
import { SidebarNavigationSetting } from "@/components/settings/SidebarNavigationSetting";
import { SidebarThreadListSetting } from "@/components/settings/SidebarThreadListSetting";
import { SplitDimmingSetting } from "@/components/settings/SplitDimmingSetting";
import { ThreadAccessSettingsSection } from "@/components/settings/ThreadAccessSettingsSection";
import {
  DeepapiSettingsSection,
  FeaturePromptsSettingsSection,
  ProjectNudgeSettingsSection,
  PromptSuggestionsSetting,
  ReviewOffersSetting,
  SkillSuggestionsSetting,
  SmartSearchSettingsSection,
  ThreadNamingSettingsSection,
  ThreadPurposeSettingsSection,
} from "@/components/settings/ThreadNamingSettingsSection";
import { VoiceInputSettingsSection } from "@/components/settings/VoiceInputSettingsSection";
import { PageShell } from "@/components/ui/page-shell.js";
import { SETTINGS_CARD_CLASS, SETTINGS_CARD_ROW_CLASS, SettingsSection, SettingsWithControl } from "@/components/ui/settings-section.js";
import { getWorkspaceOpenTargetFallbackLabel } from "@/components/workspace-open-target/workspace-open-target-display";
import { WorkspaceOpenTargetIcon } from "@/components/workspace-open-target/WorkspaceOpenTargetIcon";
import { useUpdateAppearance, useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useAppThemePreview } from "@/hooks/useAppThemePreview";
import { useBrandMark } from "@/hooks/useBrandMark";
import { useCloudIconStyle, type CloudIconStyle } from "@/hooks/useCloudIconStyle";
import { useCorners, type Corners } from "@/hooks/useCorners";
import { useOpenAtLoginSetting } from "@/hooks/useDesktopUpdateInfo";
import { useHostDaemon, useLocalHostDaemonAccess } from "@/hooks/useHostDaemon";
import { useSlowBackgroundAnimations } from "@/hooks/useSlowBackgroundAnimations";
import { setPreferredTheme, useThemePreference, type ThemePreference } from "@/hooks/useTheme";
import { useWorkspaceOpenTargets } from "@/hooks/useWorkspaceOpenTargets";
import { useOpenLinksInAppBrowserPreference, useRewriteLocalhostLinksPreference, type OpenLinksInAppBrowser } from "@/lib/links/link-target";
import {
  resolvePreferredWorkspaceOpenTarget,
  supportsWorkspaceOpenTargetCapability,
  useFileOpenTargetPreference,
  useWorkspaceOpenTargetPreference,
  type StoredWorkspaceOpenTargetPreference,
  type WorkspaceOpenTargetCapability,
} from "@/lib/links/open-in";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import type { LocalHostDaemonAccessState } from "@/lib/net/local-helper";
import { useSlowRenderSpan } from "@/lib/perf";
import { isDesktopBrowserAvailable } from "@/lib/room-desktop";
import { useNavigateToThreadAfterCreatePreference, useRichTextEditingPreference } from "@/lib/settings/preferences";
import { FAVICON_COLOR_VALUES, getFaviconGlyphHref } from "@/lib/theme/favicon";
import { PluginDetailPaneView } from "./tools-page";

const TRIGGER_CLS = "h-7 w-full justify-between border-border/60 bg-card px-2 text-xs sm:w-36";
const CONTENT_ID = "settings-content";
const CUSTOM_PALETTE_PROMPT =
  "Create a custom Cloudroom palette. First run `room-cli theme dir` to find the custom theme directory. Ask me for the palette name and visual direction, then create `<theme-dir>/<name>/theme.css` with light and dark theme variables compatible with Cloudroom's theme tokens.";

const THEME_MODES: ReadonlyArray<{ label: string; value: ThemePreference }> = [
  { label: "System", value: "system" },
  { label: "Light", value: "light" },
  { label: "Dark", value: "dark" },
];
const FAVICON_TINTS: ReadonlyArray<{ label: string; value: FaviconColorPreference }> = [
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
const CORNER_CHOICES: ReadonlyArray<{ label: string; value: Corners }> = [
  { label: "Rounded", value: "rounded" },
  { label: "Sharp", value: "sharp" },
];
const CLOUD_GLYPHS: ReadonlyArray<{ iconCls: string; label: string; value: CloudIconStyle }> = [
  { iconCls: "text-primary [&_path]:stroke-[1.9]", label: "Electric lime", value: "electric-lime" },
  { iconCls: "text-neutral-950 dark:text-white [&_path]:stroke-[2]", label: "Crisp white", value: "crisp-white" },
];
const LINK_BROWSER_OPTIONS: { value: OpenLinksInAppBrowser; label: string }[] = [
  { value: "localhost", label: "Localhost links" },
  { value: "all", label: "All links" },
  { value: "none", label: "Never" },
];
const FOLLOWUP_OPTIONS = [
  { value: "queue", label: "Queue", description: "Enter adds a follow-up. It runs when the agent stops. Command+Enter (Ctrl+Enter on Windows and Linux) steers the run." },
  { value: "steer", label: "Steer", description: "Enter steers the run now. Command+Enter (Ctrl+Enter on Windows and Linux) adds a follow-up for later." },
] as const;

const ToggleRow = ({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) => (
  <SettingsWithControl label={label} description={description}>
    <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />
  </SettingsWithControl>
);

const FaviconSwatch = ({ tint }: { tint: FaviconColorPreference }) => (
  <span
    aria-hidden
    className={cn("size-4 shrink-0", tint === "default" && "bg-foreground")}
    style={{ mask: `url("${getFaviconGlyphHref()}") center / contain no-repeat`, ...(tint === "default" ? {} : { backgroundColor: FAVICON_COLOR_VALUES[tint] }) }}
  />
);

const PaletteRow = ({ id, active, children, onPreview, onPick }: { id: string; active: boolean; children: ReactNode; onPreview: (id: string | null) => void; onPick: (id: string) => void }) => (
  <DropdownMenuItem onFocus={() => onPreview(id)} onBlur={() => onPreview(null)} onSelect={() => onPick(id)}>
    {children}
    <Icon name="Check" className={cn("ml-auto", !active && "opacity-0", COARSE_POINTER_ICON_SIZE_CLASS)} />
  </DropdownMenuItem>
);

function LocalAppearanceToggles() {
  const [corners, setCorners] = useCorners();
  const [showBrand, setShowBrand] = useBrandMark();
  const [showLogos, setShowLogos] = useProjectLogos();
  return (
    <>
      <SettingsWithControl label="Corners">
        <SettingsDropdown label="Corners" triggerClassName={TRIGGER_CLS} options={CORNER_CHOICES} selected={corners} onSelect={setCorners} />
      </SettingsWithControl>
      <ToggleRow label="Show Cloudroom name" description="The Cloudroom logo and name at the top of the window." checked={showBrand} onChange={setShowBrand} />
      <ToggleRow
        label="Project logos"
        description="Show each project's logo or favicon in the project menu. To pick your own, put an image at .cloudroom/logo.png in the project folder."
        checked={showLogos}
        onChange={setShowLogos}
      />
    </>
  );
}

function CloudIconPicker() {
  const [style, setStyle] = useCloudIconStyle();
  const active = CLOUD_GLYPHS.find((g) => g.value === style) ?? CLOUD_GLYPHS[0]!;
  return (
    <SettingsWithControl label="Cloud icon" description="Color of the Cloud icon in the composer and sidebar.">
      <SettingsDropdown
        label="Cloud icon"
        triggerClassName={TRIGGER_CLS}
        triggerLabel={active.label}
        triggerLeading={<Icon name="Cloud" className={cn("size-3.5 shrink-0", active.iconCls)} aria-hidden />}
        options={CLOUD_GLYPHS.map((g) => ({
          label: g.label,
          value: g.value,
          leading: <Icon name="Cloud" className={cn("size-3.5 shrink-0", g.iconCls)} aria-hidden />,
        }))}
        selected={style}
        onSelect={setStyle}
      />
    </SettingsWithControl>
  );
}

export function AppearanceSettingsSection(props: {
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
}) {
  const committedRef = useRef(false);
  const preview = (id: string | null) => (id !== null || !committedRef.current) && props.onAppearanceThemePreview(id);
  const pick = (id: string) => { committedRef.current = true; props.onAppearanceThemeChange(id); };
  const paletteLabel =
    builtInThemes.find((t) => t.id === props.appearance.themeId)?.name ??
    props.pluginThemes.find((t) => t.id === props.appearance.themeId)?.name ??
    props.appearance.themeId;

  return (
    <SettingsSection title="Appearance">
      <div className="space-y-5">
        <AgentTip title="Your agent can change these too." prompt="Switch Cloudroom to light mode" />
        <SidebarThreadListSetting />
        <SidebarNavigationSetting />
        <AutoLiftActiveProjectsSetting />
        <CollapseSubagentsSetting />
        <SidebarArchivedSetting />
        <HarnessIconsSetting />
        <CodeRendererSettings />
        <SettingsWithControl label="Theme">
          <SettingsDropdown label="Theme" triggerClassName={TRIGGER_CLS} options={THEME_MODES} selected={props.themePreference} onSelect={props.onThemePreferenceChange} />
        </SettingsWithControl>
        <LocalAppearanceToggles />
        <SettingsWithControl
          label="Palette"
          description="Palettes change Cloudroom's colors, including syntax colors in diffs and file previews. Choose a built-in palette or create one from a prompt."
        >
          <DropdownMenu
            onOpenChange={(open) => {
              if (!open) return void preview(null);
              committedRef.current = false;
              props.onAppearanceThemePrefetch([...builtInThemes.map((t) => t.id), ...props.customThemes, ...props.pluginThemes.map((t) => t.id)]);
            }}
          >
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className={TRIGGER_CLS} aria-label="Palette" disabled={props.appearanceDisabled}>
                <span className="min-w-0 truncate">{paletteLabel}</span>
                <Icon name="ChevronDown" className="size-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className={SETTINGS_DROPDOWN_CONTENT_CLASS}>
              {builtInThemes.map((t) => (
                <PaletteRow key={t.id} id={t.id} active={props.appearance.themeId === t.id} onPreview={preview} onPick={pick}>
                  {t.name}
                </PaletteRow>
              ))}
              {props.customThemes.map((name) => (
                <PaletteRow key={`custom:${name}`} id={name} active={props.appearance.themeId === name} onPreview={preview} onPick={pick}>
                  {name}
                </PaletteRow>
              ))}
              {props.pluginThemes.map((t) => (
                <PaletteRow key={t.id} id={t.id} active={props.appearance.themeId === t.id} onPreview={preview} onPick={pick}>
                  {t.name}
                  <span className="text-muted-foreground">({t.pluginId})</span>
                </PaletteRow>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={props.onCreatePalette}>
                <Icon name="Plus" className={COARSE_POINTER_ICON_SIZE_CLASS} />
                Create
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsWithControl>
        <SettingsWithControl label="Favicon color" description="Tint browser tabs to tell instances apart.">
          <SettingsDropdown
            label="Favicon color"
            disabled={props.appearanceDisabled}
            triggerClassName={TRIGGER_CLS}
            triggerLeading={<FaviconSwatch tint={props.faviconColor} />}
            options={FAVICON_TINTS.map((t) => ({ ...t, leading: <FaviconSwatch tint={t.value} /> }))}
            selected={props.faviconColor}
            onSelect={props.onFaviconColorChange}
          />
        </SettingsWithControl>
        <CloudIconPicker />
        <SplitDimmingSetting />
        <SidebarFooterSettings />
        <LoopMarkSetting />
        <ToggleRow
          label="Question cards"
          description="Let agents ask you multiple-choice questions. Applies to new sessions."
          checked={props.agentQuestionsEnabled}
          disabled={props.generalSettingsDisabled}
          onChange={props.onAgentQuestionsEnabledChange}
        />
        <OneClickScansSetting />
        <PluginSettingsSections pluginId="wallpaper" />
      </div>
    </SettingsSection>
  );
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

function OpenTargetRow({
  capability,
  emptyDescription,
  label,
  onSelect,
  preferredId,
  targets,
}: {
  capability: WorkspaceOpenTargetCapability;
  emptyDescription: string;
  label: string;
  onSelect: (id: WorkspaceOpenTargetId) => void;
  preferredId: StoredWorkspaceOpenTargetPreference;
  targets: WorkspaceOpenTarget[];
}) {
  const compatible = useMemo(() => targets.filter((target) => supportsWorkspaceOpenTargetCapability({ capability, target })), [capability, targets]);
  const resolved = useMemo(() => resolvePreferredWorkspaceOpenTarget({ capability, preferredTargetId: preferredId, targets }), [capability, preferredId, targets]);
  const iconId = resolved?.id ?? preferredId;
  return (
    <SettingsWithControl label={label}>
      <SettingsDropdown
        label={label}
        triggerClassName={TRIGGER_CLS}
        triggerLabel={resolved?.label ?? (preferredId ? getWorkspaceOpenTargetFallbackLabel(preferredId) : "Unavailable")}
        triggerLeading={iconId ? <WorkspaceOpenTargetIcon {...(resolved ? { target: resolved } : { targetId: iconId })} className="size-5" /> : undefined}
        emptyMessage={compatible.length === 0 ? emptyDescription : null}
        options={compatible.map((t) => ({ value: t.id, label: t.label, leading: <WorkspaceOpenTargetIcon target={t} className="size-5" /> }))}
        selected={resolved?.id ?? null}
        onSelect={onSelect}
      />
    </SettingsWithControl>
  );
}

export function LocalOpenTargetSettingsSection(props: LocalOpenTargetSettingsSectionProps) {
  const [pending, setPending] = useState(false);
  if (props.accessState === "unavailable") return null;

  if (!props.hasDaemon) {
    const denied = props.accessState === "denied";
    const available = props.accessState === "available";
    const description = denied
      ? "Your browser blocked access to Cloudroom on this device. Allow local network access for this site in browser settings, then reload Cloudroom."
      : available
        ? "Cloudroom couldn’t connect to its local editor helper. Make sure the Cloudroom desktop app or CLI is running on this device, then retry. If it is already running, a remote browser origin may need to be configured."
        : "Connect this browser to Cloudroom on this device so it can discover installed editors. Cloudroom only contacts the local helper after you choose Enable; your browser may ask for local network access.";
    const buttonText = pending ? (available ? "Retrying…" : "Enabling…") : denied ? "Blocked" : available ? "Retry" : "Enable";
    return (
      <SettingsSection title="File Preferences">
        <SettingsWithControl label="Local editor integration" description={description}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || denied}
            onClick={async () => {
              setPending(true);
              try {
                await props.onRequestAccess();
              } finally {
                setPending(false);
              }
            }}
          >
            {buttonText}
          </Button>
        </SettingsWithControl>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection title="File Preferences">
      <div className="space-y-5">
        <OpenTargetRow capability="openDirectory" emptyDescription="No local app can open directories." label="Directory default" preferredId={props.directoryTargetId} targets={props.targets} onSelect={props.onDirectoryTargetChange} />
        <OpenTargetRow capability="openFile" emptyDescription="No local app can open files." label="File default" preferredId={props.fileTargetId} targets={props.targets} onSelect={props.onFileTargetChange} />
      </div>
    </SettingsSection>
  );
}

function BranchPrefixControl({ disabled, onChange, value }: { disabled: boolean; onChange: (prefix: string) => Promise<void> | void; value: string }) {
  const [draft, setDraft] = useState(value);
  const [lastProp, setLastProp] = useState(value);
  if (value !== lastProp) { setLastProp(value); setDraft(value); }

  const valid = managedBranchPrefixSchema.safeParse(draft).success;
  const commit = () => {
    if (!valid) return setDraft(value);
    if (draft !== value) void Promise.resolve(onChange(draft)).catch(() => setDraft(value));
  };

  return (
    <SettingsWithControl
      label="New branch prefix"
      controlPlacement="below"
      description={
        valid ? (
          `Cloudroom puts this in front of every branch it creates for a worktree, such as ${draft}fix-login-flow-thr_ab12cd34ef. Leave it empty for no prefix.`
        ) : (
          <span className="text-destructive" role="alert">This prefix cannot start a valid git branch name.</span>
        )
      }
    >
      <Input
        value={draft}
        aria-label="New branch prefix"
        aria-invalid={!valid}
        disabled={disabled}
        placeholder="No prefix"
        className={cn("h-8 font-mono text-xs", !valid && "border-destructive focus-visible:ring-destructive")}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(); }
          if (e.key === "Escape") { e.preventDefault(); setDraft(value); }
        }}
      />
    </SettingsWithControl>
  );
}

function StartupSection() {
  const { available, enabled, isPending, setEnabled } = useOpenAtLoginSetting();
  if (!available) return null;
  return (
    <SettingsSection title="Startup">
      <div className="space-y-5">
        <ToggleRow
          label="Open Cloudroom on login"
          description="Start Cloudroom automatically when you sign in to this computer. Keeps phone access and local loops ready after a restart."
          checked={enabled}
          disabled={isPending}
          onChange={(v) => void setEnabled(v)}
        />
      </div>
    </SettingsSection>
  );
}

function PerformanceSection({ disabled, liteMode, onLiteModeChange }: { disabled: boolean; liteMode: boolean; onLiteModeChange: (v: boolean) => void }) {
  const [slowAnim, setSlowAnim] = useSlowBackgroundAnimations();
  return (
    <SettingsSection title="Performance">
      <div className="space-y-5">
        <ToggleRow
          label="Lite mode"
          description="For older or slower computers. Uses less memory, CPU and graphics: no animations or blur, nothing loads ahead of time, and idle agents close after 3 minutes instead of 30."
          checked={liteMode}
          disabled={disabled}
          onChange={onLiteModeChange}
        />
        <ToggleRow
          label="Slow animations when unfocused"
          description="Save CPU on slower devices by throttling spinners and pausing decorative animations when Cloudroom is not in focus."
          checked={slowAnim}
          onChange={setSlowAnim}
        />
      </div>
    </SettingsSection>
  );
}

function ShowThinkingSetting() {
  const settings = useSystemConfig().data?.generalSettings;
  const save = useUpdateGeneralSettings();
  return (
    <ToggleRow
      label="Show thinking"
      description="Keep the agent's latest thought open while it works in Cloudroom and Uncensored threads."
      checked={settings?.showThinking ?? true}
      disabled={!settings || save.isPending}
      onChange={(showThinking) => settings && save.mutate({ ...settings, showThinking })}
    />
  );
}

export function GeneralSettingsSection(props: {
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
  performance?: ReactNode;
  rewriteLocalhostLinks: boolean;
  richTextEditing: boolean;
  steerActiveThreadOnEnter: boolean;
  worktreeDiskUse?: ReactNode;
}) {
  return (
    <>
      <PluginSettingsSections pluginId="time-in-cloudroom" />
      <StartupSection />
      <TimeZoneSettingsSection />
      {props.performance}
      <SettingsSection title="Threads & editing">
        <div className="space-y-5">
          <ToggleRow label="Navigate to threads on creation" checked={props.navigateToThreadAfterCreate} onChange={props.onNavigateToThreadAfterCreateChange} />
          <ToggleRow label="Markdown formatting in prompt box" checked={props.richTextEditing} onChange={props.onRichTextEditingChange} />
          <PromptSuggestionsSetting />
          <SkillSuggestionsSetting />
          <ReviewOffersSetting />
          <ShowThinkingSetting />
          <ToggleRow
            label="Collapse finished turns"
            description="When a turn finishes, fold its work into one Worked for row and keep the final answer visible."
            checked={props.collapseFinishedTurns}
            disabled={props.generalSettingsDisabled}
            onChange={props.onCollapseFinishedTurnsChange}
          />
          <SettingsWithControl label="Default thread followup behavior" description="What Enter does in the prompt box while the thread runs.">
            <SettingsDropdown
              label="Default thread followup behavior"
              disabled={props.generalSettingsDisabled}
              triggerClassName={TRIGGER_CLS}
              contentClassName={cn(SETTINGS_DROPDOWN_CONTENT_CLASS, "max-w-72")}
              options={FOLLOWUP_OPTIONS}
              selected={props.steerActiveThreadOnEnter ? "steer" : "queue"}
              onSelect={(v) => props.onSteerActiveThreadOnEnterChange(v === "steer")}
            />
          </SettingsWithControl>
        </div>
      </SettingsSection>
      <SettingsSection title="Links">
        <div className="space-y-5">
          {props.desktopBrowserAvailable ? (
            <SettingsWithControl label="Open links in the in-app browser" description="Other links open in your default browser.">
              <SettingsDropdown
                label="Open links in the in-app browser"
                triggerClassName={TRIGGER_CLS}
                options={LINK_BROWSER_OPTIONS}
                selected={props.openLinksInAppBrowser}
                onSelect={props.onOpenLinksInAppBrowserChange}
              />
            </SettingsWithControl>
          ) : null}
          <ToggleRow label="Rewrite localhost links" description="Point localhost links at this host." checked={props.rewriteLocalhostLinks} onChange={props.onRewriteLocalhostLinksChange} />
        </div>
      </SettingsSection>
      <SettingsSection title="Git">
        <div className="space-y-5">
          <BranchPrefixControl value={props.managedBranchPrefix} disabled={props.generalSettingsDisabled} onChange={props.onManagedBranchPrefixChange} />
          <p className="text-xs leading-snug text-subtle-foreground/75">
            Archiving a thread saves its work to its branch and removes its worktree folder. Unarchiving the thread or sending it a message brings the folder back. {props.worktreeDiskUse}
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
}: {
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
}) {
  return (
    <SettingsSection title="Privacy & diagnostics">
      <div className="space-y-5">
        <div className="space-y-1.5">
          <ToggleRow
            label="Share usage data and setup errors"
            description={
              telemetryAllowed
                ? "Send usage counts, performance data, and error reports without your prompts or code. Also lets Cloudroom remind you of a thread you left waiting. DeepAPI approval support and spending choices sync separately."
                : "An environment variable disables sharing on this server. No usage data or setup errors are sent."
            }
            checked={telemetryAllowed && telemetryEnabled}
            disabled={disabled || !telemetryAllowed}
            onChange={onTelemetryEnabledChange}
          />
          <details className="group text-xs text-subtle-foreground">
            <summary className="flex w-fit cursor-pointer list-none items-center gap-1 hover:text-foreground [&::-webkit-details-marker]:hidden">
              <Icon name="ChevronRight" className="size-3.5 transition-transform group-open:rotate-90" aria-hidden />
              What’s shared?
            </summary>
            <div className="mt-2 space-y-2 pl-4.5 leading-relaxed [overflow-wrap:anywhere]">
              <p>
                <strong className="font-medium text-foreground">Usage.</strong>{" "}
                When sharing is on, Cloudroom counts threads, messages, tokens, feature use, and the minutes you actively use the app. Reports include your agent and public model, which agents are connected or signed out, whether prompt suggestions appear and get used, clicks on offers, the stars you give Cloudroom, and short, letters-only settings searches that find no matches. The iOS and Android apps also report one open a day, and with each Cloud message whether your computer was on. If you use the Director, they include its settings changes and whether you replied to or skipped its messages, never the text. Custom model names are hidden.
              </p>
              <p>
                <strong className="font-medium text-foreground">Diagnostics.</strong>{" "}
                Reports include setup details, desktop sign-in provider, steps, and outcomes (linked by a random per-attempt ID, never sign-in codes or links), response times, UI freezes, slow typing, failed sends, unexpected scroll jumps, memory and CPU use, whether known malware was found, and error and crash logs with sensitive details removed. When you sign in, Cloudroom links reports to your account.
              </p>
              <p>
                <strong className="font-medium text-foreground">How to opt out.</strong>{" "}
                Turn off the switch above to stop reports immediately. You can also set <code>CLOUDROOM_TELEMETRY=false</code>,{" "}
                <code>ROOM_TELEMETRY=false</code>, or <code>DO_NOT_TRACK=1</code>.
              </p>
              <p>
                <strong className="font-medium text-foreground">Separate services.</strong>{" "}
                This switch doesn’t affect data sent for Cloud operations, model billing, computer access, Compute CLI sign-in, shared threads, or the sites and files you publish, share, or upload (including full-stack start commands, runtime variables, and requested app logs). Approved GPU volumes keep files in private cloud storage after a GPU stops. When signed in, Director settings and lessons sync with your account even when you choose Local. DeepSeek Harness uses your key directly. If you choose Cloud Credits, requests go through Cloudroom and Vercel AI Gateway. Connectors store encrypted credentials on our servers and route Local and Cloud tool calls through cloudroom.dev without logging tool payloads. AI apps and agents you connect to Cloudroom can read your Cloud threads. Your agents are told your time zone. Short replies that look like refusals, slow or repeated Cloud commands that look like GPU work, parts of finished Cloud threads (to suggest loops), and files checked by room-cli decide, go to AI models that keep nothing. On the logged-in web dashboard, we record which pages, tabs, and buttons you click and how far you scroll, never typed text, prompts, or credentials. Email sign-in, sign-up, and password reset on cloudroom.dev run Cloudflare Turnstile to check for bots. Customer call links send Cal.com an encrypted account reference so you get your credits even if you book with a different email.
              </p>
              <button
                type="button"
                className="inline-flex items-center gap-1 hover:text-foreground hover:underline"
                onClick={() => openUrlInExternalBrowser("https://cloudroom.dev/privacy")}
              >
                Read the privacy policy
                <Icon name="ExternalLink" className="size-3" aria-hidden />
              </button>
            </div>
          </details>
        </div>

        <ToggleRow
          label="Send agent feedback"
          description="Let your agents send Cloudroom bugs, friction, and ideas straight to our founder, so we can fix them fast. Never your code or secrets."
          checked={bugReportsEnabled}
          disabled={disabled}
          onChange={onBugReportsEnabledChange}
        />
        <ToggleRow
          label="Review cloud commands on this computer"
          description="Check cloud agents' local commands and scripts for risky patterns using AI, after removing common secrets. Flagged commands are saved for security review. Takes effect on the next command."
          checked={macCommandReviewEnabled}
          disabled={disabled || !onMacCommandReviewEnabledChange}
          onChange={(next) => onMacCommandReviewEnabledChange?.(next)}
        />
        <ToggleRow
          label="Show diagnostic events"
          description="Show provider environment resolution and unhandled provider events for troubleshooting."
          checked={enabled}
          disabled={disabled}
          onChange={onEnabledChange}
        />
      </div>
    </SettingsSection>
  );
}

export function SettingsPluginsContent() {
  const { pathname } = useLocation();
  const pluginId = matchPath(SETTINGS_PLUGIN_ROUTE_PATH, pathname)?.params.pluginId ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PluginsOverview mode="installed" selectedPluginId={pluginId} renderDetail={(id) => <PluginDetailPaneView key={id} pluginId={id} />} />
    </div>
  );
}

export function MachinesSettingsPage() {
  const { hash } = useLocation();
  return (
    <div className="space-y-14">
      <MachinesSettingsSection />
      <div className={SETTINGS_CARD_CLASS}>
        <details id="advanced-machine-settings" open={hash === "#advanced-machine-settings" || undefined} className="group">
          <summary className={cn(SETTINGS_CARD_ROW_CLASS, "cursor-pointer list-none text-foreground hover:bg-state-hover [&::-webkit-details-marker]:hidden")}>
            <span className="min-w-0 flex-1">
              <span className="block">Advanced</span>
              <span className="block text-xs text-subtle-foreground/75">Connection method, SSH and Tailscale machines.</span>
            </span>
            <Icon name="ChevronRight" className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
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

function GroupTabs({ links, nested = false }: { links: readonly SettingsNavLink[]; nested?: boolean }) {
  if (links.length < 2) return null;
  return (
    <nav aria-label="Settings pages" className={cn("flex flex-wrap gap-1", nested ? "mb-4" : "mb-6 border-b border-border pb-2")}>
      {links.map((item) => (
        <Link
          key={item.key}
          to={item.to}
          aria-current={item.active ? "page" : undefined}
          className={cn("rounded-md px-2.5 py-1 text-sm text-muted-foreground hover:bg-accent hover:text-foreground", item.active && "bg-accent text-foreground")}
        >
          {item.label}
        </Link>
      ))}
    </nav>
  );
}

const STATIC_SECTIONS: Partial<Record<SettingsSectionId, ComponentType>> = {
  account: CloudroomAccountSettings,
  analytics: AnalyticsTabs,
  archived: ArchivedThreadsSettingsSection,
  "auto-delete": AutoDeleteSettingsSection,
  browser: BrowserSettingsSection,
  changelog: ChangelogSettingsSection,
  "cloud-environment": CloudEnvironmentSettingsSection,
  connectors: ConnectorsSettingsSection,
  export: ExportChatsSettingsSection,
  "feature-prompts": FeaturePromptsSettingsSection,
  import: ImportChatsSettingsSection,
  keyboard: KeyboardSettingsSection,
  leaderboard: LeaderboardSettingsSection,
  machines: MachinesSettingsPage,
  marketplaces: MarketplacesSettingsSection,
  projects: ProjectsSettingsSection,
  referrals: ReferralsSettingsSection,
  "thread-access": ThreadAccessSettingsSection,
};

export function SettingsView() {
  useSlowRenderSpan("settings");
  const navigate = useNavigate();
  const themePreference = useThemePreference();
  const configQuery = useSystemConfig();
  const { hasDaemon } = useHostDaemon();
  const { accessState, requestAccess } = useLocalHostDaemonAccess();
  const { workspaceOpenTargets } = useWorkspaceOpenTargets({ enabled: hasDaemon });
  const [directoryTargetId, setDirectoryTargetId] = useWorkspaceOpenTargetPreference(workspaceOpenTargets);
  const [fileTargetId, setFileTargetId] = useFileOpenTargetPreference(workspaceOpenTargets);
  const [openLinksInAppBrowser, setOpenLinksInAppBrowser] = useOpenLinksInAppBrowserPreference();
  const [rewriteLocalhost, setRewriteLocalhost] = useRewriteLocalhostLinksPreference();
  const [navigateAfterCreate, setNavigateAfterCreate] = useNavigateToThreadAfterCreatePreference();
  const [richTextEditing, setRichTextEditing] = useRichTextEditingPreference();
  const [hasDesktopBrowser] = useState(isDesktopBrowserAvailable);

  const settings = configQuery.data?.generalSettings ?? defaultAppSettings;
  const saveGeneral = useUpdateGeneralSettings();
  const generalDisabled = configQuery.data === undefined || saveGeneral.isPending;
  const setField = <K extends keyof AppSettings>(key: K) => (value: AppSettings[K]) => saveGeneral.mutate({ ...settings, [key]: value });

  const appearance = configQuery.data?.appearance ?? defaultAppTheme;
  const saveAppearance = useUpdateAppearance();
  const themePreview = useAppThemePreview();

  const nav = useSettingsNavState();
  const { activePluginId, activeSection, hasUnknownSection } = nav;
  const revealKey = useRevealSettingsTarget(CONTENT_ID);

  if (hasUnknownSection) return <Navigate to={SETTINGS_ROUTE_PATH} replace />;

  const tabs = <GroupTabs nested={activeSection === "analytics"} links={getSettingsGroupLinks(findSettingsNavGroup(activeSection, activePluginId), nav)} />;

  if (activeSection === "plugins") {
    return (
      <div key={revealKey} id={CONTENT_ID} className="-mx-4 -mt-4 flex min-h-0 flex-1 flex-col overflow-hidden md:-mx-5 md:-mt-5">
        <div className="shrink-0 px-4 pt-4 md:px-5 md:pt-5">{tabs}</div>
        <SettingsPluginsContent />
      </div>
    );
  }

  const renderSection = (): ReactNode => {
    if (activePluginId) return <PluginDetailPaneView key={activePluginId} pluginId={activePluginId} inFlow />;
    const sectionKey = activeSection ?? "general";
    const StaticComponent = STATIC_SECTIONS[sectionKey];
    if (StaticComponent) return <StaticComponent />;

    switch (sectionKey) {
      case "providers":
        return <ProvidersSettingsSection disabled={generalDisabled} generalSettings={settings} onGeneralSettingsChange={(next) => saveGeneral.mutateAsync(next)} />;
      case "defaults":
        return (
          <>
            <DefaultsSettingsSection />
            <SettingsSection
              title="Command Guard"
              description="For Codex and Pi (Local and Cloud), plus Local Claude Code. Start a new session after changing this setting. This is not a sandbox; running commands and personal guards are unchanged."
            >
              <ToggleRow
                label="Command Guard"
                description="Helps prevent whole-home deletion, disk wipes, hosted repository deletion, and fork bombs."
                checked={settings.commandGuardEnabled}
                disabled={generalDisabled}
                onChange={setField("commandGuardEnabled")}
              />
              {saveGeneral.error ? <p role="alert">{saveGeneral.error.message}</p> : null}
            </SettingsSection>
          </>
        );
      case "limits":
        return (
          <>
            <NeverStopSettingsSection />
            <SettingsSection title="Fallback for loops" description="For Local and Cloud loops." plain>
              <PluginSettingsSections pluginId="provider-retry" showHeadings={false} />
            </SettingsSection>
            <CodexContextWindowSection />
            <SettingsSection title="Auto-compact" description="Automatically compact threads between turns when context hits a percentage or token limit." plain>
              <PluginSettingsSections pluginId="auto-compact" />
            </SettingsSection>
            <SettingsSection title="Retry" description="Retry turns after transient provider overloads and subscription limits reset." plain>
              <div className="rounded-lg bg-surface-recessed px-4 py-3.5">
                <PluginSettingsForm pluginId="provider-retry" />
              </div>
            </SettingsSection>
          </>
        );
      case "system-prompt":
        return (
          <SettingsSection
            title="System prompt"
            description="Cloudroom's built-in instructions for every Local and Cloud agent: how Cloudroom works, Git rules, and building defaults. Project and custom instructions still apply. Start a new session after changing this setting."
          >
            <ToggleRow
              label="Cloudroom system prompt"
              description="Recommended. Turn off only if your own instructions cover this."
              checked={settings.systemPromptEnabled}
              disabled={generalDisabled}
              onChange={setField("systemPromptEnabled")}
            />
            {saveGeneral.error ? <p role="alert">{saveGeneral.error.message}</p> : null}
          </SettingsSection>
        );
      case "files":
        return (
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
              enabled={settings.autoSaveUploadsToCloud}
              disabled={generalDisabled}
              error={saveGeneral.error?.message ?? null}
              onChange={setField("autoSaveUploadsToCloud")}
            />
          </>
        );
      case "appearance":
        return (
          <AppearanceSettingsSection
            agentQuestionsEnabled={settings.agentQuestionsEnabled}
            appearance={appearance}
            appearanceDisabled={configQuery.data === undefined || saveAppearance.isPending}
            customThemes={configQuery.data?.customThemes ?? []}
            pluginThemes={configQuery.data?.pluginThemes ?? []}
            faviconColor={appearance.faviconColor}
            generalSettingsDisabled={generalDisabled}
            onAgentQuestionsEnabledChange={setField("agentQuestionsEnabled")}
            themePreference={themePreference}
            onAppearanceThemeChange={(themeId) => saveAppearance.mutate({ themeId, faviconColor: appearance.faviconColor }, { onError: () => themePreview.previewTheme(null) })}
            onAppearanceThemePrefetch={themePreview.prefetchThemes}
            onAppearanceThemePreview={themePreview.previewTheme}
            onCreatePalette={() => navigate(getRootComposeRoutePath(), { state: { focusPrompt: true, initialPrompt: CUSTOM_PALETTE_PROMPT, executionTarget: "local" } })}
            onFaviconColorChange={(faviconColor) => saveAppearance.mutate({ themeId: appearance.themeId, faviconColor })}
            onThemePreferenceChange={setPreferredTheme}
          />
        );
      default:
        return (
          <>
            <GeneralSettingsSection
              collapseFinishedTurns={settings.collapseFinishedTurns}
              desktopBrowserAvailable={hasDesktopBrowser}
              generalSettingsDisabled={generalDisabled}
              managedBranchPrefix={settings.managedBranchPrefix}
              onCollapseFinishedTurnsChange={setField("collapseFinishedTurns")}
              onManagedBranchPrefixChange={async (prefix) => { await saveGeneral.mutateAsync({ ...settings, managedBranchPrefix: prefix }); }}
              navigateToThreadAfterCreate={navigateAfterCreate}
              openLinksInAppBrowser={openLinksInAppBrowser}
              rewriteLocalhostLinks={rewriteLocalhost}
              richTextEditing={richTextEditing}
              steerActiveThreadOnEnter={settings.steerActiveThreadOnEnter}
              onNavigateToThreadAfterCreateChange={setNavigateAfterCreate}
              onOpenLinksInAppBrowserChange={setOpenLinksInAppBrowser}
              onRewriteLocalhostLinksChange={setRewriteLocalhost}
              onRichTextEditingChange={setRichTextEditing}
              onSteerActiveThreadOnEnterChange={setField("steerActiveThreadOnEnter")}
              performance={<PerformanceSection disabled={generalDisabled} liteMode={settings.liteMode} onLiteModeChange={setField("liteMode")} />}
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
              telemetryAllowed={configQuery.data?.telemetryAllowed !== false}
              telemetryEnabled={settings.telemetryEnabled}
              onTelemetryEnabledChange={setField("telemetryEnabled")}
              bugReportsEnabled={settings.bugReportsEnabled}
              onBugReportsEnabledChange={setField("bugReportsEnabled")}
              macCommandReviewEnabled={settings.macCommandReviewEnabled}
              onMacCommandReviewEnabledChange={setField("macCommandReviewEnabled")}
              enabled={settings.showDiagnosticEvents}
              disabled={generalDisabled}
              onEnabledChange={setField("showDiagnosticEvents")}
            />
            <AboutSettingsSection />
          </>
        );
    }
  };

  const wide = activeSection === "changelog";
  return (
    <PageShell maxWidthClassName={wide ? "max-w-[992px]" : undefined} contentClassName="pt-4 md:pt-5">
      <div className={cn("mx-auto w-full", wide ? "max-w-[960px]" : "max-w-3xl")}>
        {tabs}
        <div key={revealKey} id={CONTENT_ID} className="space-y-10">
          {renderSection()}
        </div>
      </div>
    </PageShell>
  );
}
