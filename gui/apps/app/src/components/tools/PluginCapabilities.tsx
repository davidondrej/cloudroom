import { useId, useState, type AriaRole, type ReactNode } from "react";
import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";
import { pluginCliCall } from "@cloudroom/domain/plugin-cli";
import type { ComposerCustomization } from "@cloudroom/plugin-sdk";
import type {
  PluginCapability,
  SkillListResponse,
} from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ResourceDetailIncludesSection,
  ResourceStatus,
  type ResourceStatusTone,
} from "@cloudroom/shared-ui/resource-list";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { Shine } from "@cloudroom/shared-ui/shine";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { PluginRuntimeStatusPresentation } from "@/components/plugin/management/plugin-status";
import { formatAbsoluteDate } from "@/components/plugin/management/plugin-ui";
import { appToast } from "@/components/ui/app-toast";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import {
  reloadPlugin,
  type PluginListItem,
} from "@/hooks/queries/plugin-settings-queries";
import { projectSkillsQueryKey } from "@/hooks/queries/query-keys";
import {
  getPluginHomepageSectionAnchor,
  usePluginSlots,
  type PluginSlotSnapshot,
} from "@/lib/plugins/slots";
import {
  getPluginPanelRoutePath,
  getRootComposeRoutePath,
  getSettingsRoutePath,
  getSkillDetailRoutePath,
  getSkillsRoutePath,
} from "@cloudroom/client-core";

const FRAME_CLASS =
  "max-w-full overflow-hidden rounded-lg bg-surface-recessed align-top";
const GRID_COLS =
  "grid grid-cols-[10rem_minmax(0,1fr)] md:grid-cols-[12rem_minmax(0,1fr)]";
const MUTED_SURFACE = "bg-surface-recessed/55";
const CELL_PAD = "py-1.5 align-top text-sm leading-snug";

type BannerTone = "destructive" | "warning" | "muted";
const BANNER_TONE_CLASS: Record<BannerTone, string> = {
  destructive: "text-destructive",
  warning: "text-warning",
  muted: "text-muted-foreground",
};

export function DetailBanner({
  tone,
  icon,
  title,
  detail,
  action,
  separator = true,
  role,
}: {
  tone: BannerTone;
  icon: IconName;
  title: ReactNode;
  detail?: ReactNode;
  action?: ReactNode;
  separator?: boolean;
  role?: AriaRole;
}) {
  return (
    <div
      role={role}
      className={cn(MUTED_SURFACE, separator && "border-b border-border")}
    >
      <div className="mx-auto flex w-full min-w-0 max-w-5xl flex-wrap items-start gap-x-3 gap-y-2 px-4 py-2.5 md:px-5">
        <Icon
          name={icon}
          className={cn("mt-0.5 size-4 shrink-0", BANNER_TONE_CLASS[tone])}
          aria-hidden
        />
        <div className="min-w-0 flex-1 basis-64">
          <p className="text-sm font-medium text-foreground">{title}</p>
          {detail != null && (
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {detail}
            </p>
          )}
        </div>
        {action ? (
          <span className="ms-auto flex shrink-0 items-center pt-0.5">
            {action}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function DetailTable({ children }: { children: ReactNode }) {
  return (
    <div className={FRAME_CLASS}>
      <table className="block w-full max-w-full border-collapse text-left">
        <tbody className="block divide-y divide-border">{children}</tbody>
      </table>
    </div>
  );
}

export function DetailFieldRow({
  label,
  children,
  stackOnNarrow = false,
}: {
  label: ReactNode;
  children: ReactNode;
  stackOnNarrow?: boolean;
}) {
  return (
    <tr
      className={
        stackOnNarrow
          ? "grid w-full grid-cols-1 sm:grid-cols-[10rem_minmax(0,1fr)] md:grid-cols-[12rem_minmax(0,1fr)]"
          : GRID_COLS
      }
    >
      <th
        scope="row"
        className={cn(
          CELL_PAD,
          MUTED_SURFACE,
          "text-left text-xs text-muted-foreground",
          stackOnNarrow
            ? "block w-full border-b border-border px-4 font-normal sm:w-auto sm:border-b-0 sm:border-r sm:pl-4 sm:pr-2"
            : "border-r border-border pl-4 pr-2 font-medium",
        )}
      >
        {label}
      </th>
      <td
        className={cn(
          CELL_PAD,
          "text-left text-foreground",
          stackOnNarrow
            ? "block min-w-0 w-full px-4 py-3 sm:w-auto sm:py-1.5 sm:pl-2 sm:pr-4"
            : "pl-2 pr-4",
        )}
      >
        {children}
      </td>
    </tr>
  );
}

function DetailItemRow({
  icon,
  iconLabel,
  iconClassName,
  iconShine = false,
  name,
  nameClassName,
  mono = false,
  detail,
}: {
  icon: IconName;
  iconLabel: string;
  iconClassName?: string;
  iconShine?: boolean;
  name: ReactNode;
  nameClassName?: string;
  mono?: boolean;
  detail?: ReactNode;
}) {
  const detailId = useId();
  const [expanded, setExpanded] = useState(false);
  const hasDetail = detail !== null && detail !== undefined && detail !== "";
  const collapsible = typeof detail === "string" && detail.length > 180;

  return (
    <tr className={hasDetail ? GRID_COLS : "grid grid-cols-1"}>
      <th
        scope="row"
        colSpan={hasDetail ? undefined : 2}
        className={cn(
          CELL_PAD,
          MUTED_SURFACE,
          "flex items-center text-left font-normal",
          hasDetail ? "border-r border-border pl-4 pr-2" : "px-4",
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="flex shrink-0">
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  role="img"
                  aria-label={iconLabel}
                  tabIndex={0}
                  className="inline-flex size-4 shrink-0 items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                >
                  <Shine active={iconShine}>
                    <Icon
                      name={icon}
                      className={cn("size-4", iconClassName)}
                      aria-hidden
                    />
                  </Shine>
                </span>
              </TooltipTrigger>
              <TooltipContent>{iconLabel}</TooltipContent>
            </Tooltip>
          </span>
          <span
            className={cn(
              "min-w-0 break-words text-foreground",
              mono && "font-mono",
              nameClassName,
            )}
          >
            {name}
          </span>
        </span>
      </th>
      {hasDetail && (
        <td
          id={detailId}
          className={cn(
            CELL_PAD,
            "pl-2 pr-4 text-xs leading-normal text-muted-foreground",
          )}
        >
          <div
            className={cn(
              "space-y-2 break-words leading-relaxed",
              collapsible && !expanded && "line-clamp-3",
            )}
          >
            {detail}
          </div>
          {collapsible && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={detailId}
              className="mt-2 rounded-sm text-xs font-medium text-subtle-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              onClick={() => setExpanded((open) => !open)}
            >
              {expanded ? "Show less" : "Show full description"}
            </button>
          )}
        </td>
      )}
    </tr>
  );
}

interface CapabilityRow {
  key: string;
  icon: IconName;
  kind: string;
  label: ReactNode;
  detail?: ReactNode;
  mono?: boolean;
  destinationPath?: string;
}

type SurfaceSlotKey =
  | "appOverlays"
  | "threadLists"
  | "experimentalSidebarNavigations"
  | "sourceCodeRenderers"
  | "diffRenderers"
  | "threadPanelActions"
  | "newThreadPanelActions"
  | "pendingInteractions"
  | "messageActions"
  | "codeFenceRenderers"
  | "composerCommands"
  | "threadActions"
  | "threadHeaderActions"
  | "projectActions"
  | "browserToolbarActions";

type SurfaceSpec = readonly [SurfaceSlotKey, string, string, "appearance"?];

const PRE_FOOTER_SURFACES: readonly SurfaceSpec[] = [
  [
    "appOverlays",
    "app-overlay",
    "Renders app-wide floating interface content.",
  ],
  [
    "threadLists",
    "thread-list",
    "Can replace the sidebar thread list; configured in Appearance.",
    "appearance",
  ],
  [
    "experimentalSidebarNavigations",
    "sidebar-navigation",
    "Can replace the sidebar navigation controls; configured in Appearance.",
    "appearance",
  ],
  [
    "sourceCodeRenderers",
    "source-code-renderer",
    "Replaces how source code is displayed everywhere in the app.",
  ],
  [
    "diffRenderers",
    "diff-renderer",
    "Replaces how diffs are displayed everywhere in the app.",
  ],
  [
    "threadPanelActions",
    "thread-panel",
    "Adds an action that opens a panel beside a thread.",
  ],
  [
    "newThreadPanelActions",
    "new-thread-panel",
    "Adds an action that opens a panel beside the New thread screen.",
  ],
  [
    "pendingInteractions",
    "input",
    "Renders a custom interaction inside a thread.",
  ],
];

const POST_FOOTER_SURFACES: readonly SurfaceSpec[] = [
  [
    "messageActions",
    "message-action",
    "Adds an action to messages in threads.",
  ],
  [
    "codeFenceRenderers",
    "code-block",
    "Draws its own code blocks in agent replies.",
  ],
  ["composerCommands", "command", "Adds a command to the thread composer."],
  ["threadActions", "thread-action", "Adds an item to thread menus."],
  ["threadHeaderActions", "thread-header", "Adds an action to thread headers."],
  ["projectActions", "project-action", "Adds an action to project menus."],
  [
    "browserToolbarActions",
    "browser-toolbar",
    "Adds an action to Browser tab toolbars.",
  ],
];

/** Every part a plugin can add to the composer. */
const COMPOSER_PARTS = {
  actions: ["action", "Adds an action beside the thread composer."],
  banners: ["banner", "Shows information above the thread composer."],
  plusMenu: ["plus-menu", "Adds an item to the composer\u2019s add menu."],
  sendMenu: ["send-menu", "Adds an item to the menu beside Send."],
  experimental_popups: ["popup", "Opens a popup beside the thread composer."],
  richText: ["rich-text", "Adds rich-text behavior while composing a message."],
} as const satisfies Record<
  Exclude<keyof ComposerCustomization, "id" | "scopes">,
  readonly [kind: string, description: string]
>;
type ComposerPart = keyof typeof COMPOSER_PARTS;

const DECLARED_SPECS: ReadonlyArray<
  readonly [PluginCapability["kind"], IconName, string, boolean]
> = [
  ["skill", "Explore", "Skill", true],
  ["agent-tool", "Toolbox", "Agent tool", true],
  ["thread-integration", "MessageCirclePlus", "Thread integration", false],
  ["theme", "Palette", "Theme", false],
];

function makeSurfaceRow(
  prefix: string,
  id: string,
  title: string | undefined,
  description: string,
  destinationPath?: string,
): CapabilityRow {
  const label = (typeof title === "string" ? title.trim() : "") || id;
  const usesId = label === id;
  return {
    key: `${prefix}:${id}`,
    icon: "AppWindow",
    kind: "App surface",
    label,
    detail: usesId ? (
      description
    ) : (
      <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
        <span>{description}</span>
        <span className="break-all font-mono text-subtle-foreground">{id}</span>
      </span>
    ),
    mono: usesId,
    destinationPath,
  };
}

function collectAppSurfaceRows(
  pluginId: string,
  slots: PluginSlotSnapshot,
): CapabilityRow[] {
  const rows: CapabilityRow[] = [];
  const pushSpecs = (specs: readonly SurfaceSpec[]) => {
    for (const [slotKey, prefix, desc, settingsTab] of specs) {
      const dest = settingsTab ? getSettingsRoutePath(settingsTab) : undefined;
      for (const slot of slots[slotKey]) {
        if (slot.pluginId === pluginId) {
          rows.push(
            makeSurfaceRow(
              prefix,
              slot.id,
              "title" in slot ? slot.title : undefined,
              desc,
              dest,
            ),
          );
        }
      }
    }
  };

  for (const panel of slots.navPanels) {
    if (panel.pluginId !== pluginId) continue;
    rows.push(
      makeSurfaceRow(
        "nav",
        panel.id,
        panel.title,
        "Adds a page to the app sidebar.",
        getPluginPanelRoutePath({ pluginId, path: panel.path }),
      ),
    );
  }
  for (const section of slots.homepageSections) {
    if (section.pluginId !== pluginId) continue;
    rows.push(
      makeSurfaceRow(
        "homepage",
        section.id,
        section.title,
        "Adds content to the Home page.",
        `${getRootComposeRoutePath()}#${getPluginHomepageSectionAnchor(pluginId, section.id)}`,
      ),
    );
  }
  pushSpecs(PRE_FOOTER_SURFACES);
  for (const item of slots.sidebarFooterItems) {
    if (item.pluginId !== pluginId) continue;
    rows.push(
      makeSurfaceRow(
        "sidebar-footer",
        item.id,
        item.label,
        item.kind === "action"
          ? "Adds an action to the app sidebar footer."
          : "Adds content revealed from the app sidebar footer.",
      ),
    );
  }
  pushSpecs(POST_FOOTER_SURFACES);

  for (const custom of slots.composerCustomizations) {
    if (custom.pluginId !== pluginId) continue;
    const parts = { ...custom, richText: custom.richText?.effects };
    for (const part of Object.keys(COMPOSER_PARTS) as ComposerPart[]) {
      const [kind, description] = COMPOSER_PARTS[part];
      const entries: ReadonlyArray<{ id: string; label?: string }> =
        parts[part] ?? [];
      for (const { id, label } of entries) {
        const prefix = `composer:${custom.id}:${kind}`;
        rows.push(makeSurfaceRow(prefix, id, label, description));
      }
    }
  }
  for (const opener of slots.fileOpeners) {
    if (opener.pluginId !== pluginId) continue;
    const label = opener.title?.trim() || opener.id;
    rows.push({
      key: `file:${opener.id}`,
      icon: "AppWindow",
      kind: "App surface",
      label,
      mono: label === opener.id,
      destinationPath: getSettingsRoutePath("files"),
      detail: (
        <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
          <span>Opens these files in a plugin-provided viewer:</span>
          <span className="font-mono">
            {opener.extensions.map((ext) => `.${ext}`).join(", ")}
          </span>
        </span>
      ),
    });
  }
  for (const directive of slots.messageDirectives) {
    if (directive.pluginId !== pluginId) continue;
    rows.push({
      key: `directive:${directive.id}`,
      icon: "AppWindow",
      kind: "App surface",
      label: `::${directive.id}`,
      detail: "Renders plugin-provided content inside thread messages.",
      mono: true,
    });
  }
  return rows;
}

export function PluginIncludes({ plugin }: { plugin: PluginListItem }) {
  const slots = usePluginSlots();
  const queryClient = useQueryClient();
  if (!plugin.enabled) return null;

  const cachedSkills = queryClient.getQueryData<SkillListResponse>(
    projectSkillsQueryKey(PERSONAL_PROJECT_ID),
  );
  const pluginSkills = cachedSkills?.skills.filter(
    (skill) => skill.pluginId === plugin.id,
  );
  const resolveSkillPath = (capabilityId: string): string => {
    const match = pluginSkills?.find(
      (skill) =>
        skill.filePath.split(/[\\/]/u).at(-2) === capabilityId ||
        skill.name === capabilityId,
    );
    return match
      ? getSkillDetailRoutePath({ skillId: match.id })
      : `${getSkillsRoutePath()}?view=library`;
  };

  const rows = collectAppSurfaceRows(plugin.id, slots);
  if (plugin.cliCommand) {
    rows.push({
      key: `cli:${plugin.cliCommand.name}`,
      icon: "Terminal",
      kind: "Command",
      label: pluginCliCall(plugin.id, plugin.cliCommand.name),
      detail: plugin.cliCommand.summary || undefined,
      mono: true,
    });
  }
  for (const [kind, icon, kindLabel, mono] of DECLARED_SPECS) {
    for (const cap of plugin.capabilities) {
      if (cap.kind !== kind) continue;
      rows.push({
        key: `${cap.kind}:${cap.id}`,
        icon,
        kind: kindLabel,
        label: cap.label,
        detail: cap.detail ?? undefined,
        mono,
        destinationPath:
          kind === "theme"
            ? getSettingsRoutePath("appearance")
            : kind === "skill"
              ? resolveSkillPath(cap.id)
              : undefined,
      });
    }
  }
  if (rows.length === 0) return null;

  const isLive =
    plugin.status === "running" ||
    plugin.status === "degraded" ||
    plugin.status === "needs-configuration";

  return (
    <ResourceDetailIncludesSection label="Capabilities">
      <div className="space-y-3">
        <TooltipProvider delayDuration={200}>
          <DetailTable>
            {rows.map((row) => (
              <DetailItemRow
                key={`${plugin.id}:${row.key}`}
                icon={row.icon}
                iconLabel={row.kind}
                iconClassName="text-muted-foreground"
                name={
                  row.destinationPath === undefined ? (
                    row.label
                  ) : (
                    <Link
                      to={row.destinationPath}
                      className="rounded-sm text-xs underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                    >
                      {row.label}
                    </Link>
                  )
                }
                nameClassName="text-xs"
                mono={row.mono}
                detail={row.detail}
              />
            ))}
          </DetailTable>
        </TooltipProvider>
        {!isLive && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            This plugin isn&apos;t running, so its commands, settings, agent
            tools, app surfaces, and thread integrations can&apos;t be listed.
          </p>
        )}
      </div>
    </ResourceDetailIncludesSection>
  );
}

function joinSentences(parts: ReadonlyArray<string | null>): string {
  return parts
    .map((part) => part?.trim() ?? "")
    .filter((part) => part.length > 0)
    .map((part) => {
      const cap = `${part.charAt(0).toUpperCase()}${part.slice(1)}`;
      return /[.!?]$/u.test(cap) ? cap : `${cap}.`;
    })
    .join(" ");
}

export function PluginHealthBanner({
  plugin,
  runtimeStatus,
}: {
  plugin: PluginListItem;
  runtimeStatus: PluginRuntimeStatusPresentation;
}) {
  const queryClient = useQueryClient();
  const reload = useMutation({
    meta: { showErrorToast: false },
    mutationFn: (pluginId: string) => reloadPlugin(fetch, pluginId),
    onSuccess: () => invalidatePluginList({ queryClient }),
    onError: (error) => {
      appToast.error("Failed to reload plugin", {
        description: error instanceof Error ? error.message : String(error),
      });
    },
  });
  if (!plugin.enabled) return null;

  const canReload =
    plugin.status === "error" ||
    plugin.status === "degraded" ||
    (plugin.status === "needs-configuration" && !plugin.hasSettings);
  const customCondition =
    plugin.status === "needs-configuration" ? plugin.statusDetail?.trim() : "";
  const isReloading = reload.isPending && reload.variables === plugin.id;

  return (
    <DetailBanner
      role={plugin.status === "starting" ? "status" : "alert"}
      tone={runtimeStatus.tone === "error" ? "destructive" : runtimeStatus.tone}
      icon={runtimeStatus.icon}
      title={runtimeStatus.label}
      detail={joinSentences([
        customCondition || runtimeStatus.condition,
        runtimeStatus.recovery,
      ])}
      separator={plugin.status !== "degraded"}
      action={
        canReload ? (
          <Button
            type="button"
            size="sm"
            disabled={isReloading}
            className="h-7 px-2.5 text-xs"
            onClick={() => reload.mutate(plugin.id)}
          >
            {isReloading && (
              <Icon
                name="Loading"
                className="size-3.5 animate-spin"
                aria-hidden
              />
            )}
            {isReloading ? "Reloading\u2026" : "Reload"}
          </Button>
        ) : undefined
      }
    />
  );
}

const SERVICE_STATES: Record<
  PluginListItem["services"][number]["state"],
  {
    label: string;
    cellClassName?: string;
    tone: ResourceStatusTone;
  }
> = {
  running: {
    label: "Running",
    tone: "success",
  },
  backoff: {
    label: "Restarting",
    tone: "muted",
  },
  stopped: { label: "Stopped", cellClassName: "opacity-50", tone: "muted" },
};

export function PluginServices({ plugin }: { plugin: PluginListItem }) {
  return (
    <div className={FRAME_CLASS}>
      <table
        aria-label="Background services"
        className="w-full max-w-full table-fixed border-collapse text-left"
      >
        <colgroup>
          <col className="w-40 md:w-48" />
          <col />
        </colgroup>
        <thead className="text-xs text-muted-foreground">
          <tr className="border-b border-border">
            <th
              scope="col"
              className={cn(MUTED_SURFACE, "px-4 py-2 font-medium")}
            >
              Status
            </th>
            <th
              scope="col"
              className={cn(
                MUTED_SURFACE,
                "border-l border-border px-4 py-2 font-medium",
              )}
            >
              Service
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {plugin.services.map((service) => {
            const status =
              SERVICE_STATES[service.state] ?? SERVICE_STATES.stopped;
            return (
              <tr key={service.name}>
                <td
                  className={cn(
                    "px-4 py-1.5 align-middle text-left",
                    status.cellClassName,
                  )}
                >
                  <ResourceStatus tone={status.tone}>
                    <Shine active={status !== SERVICE_STATES.stopped}>
                      {status.label}
                    </Shine>
                  </ResourceStatus>
                </td>
                <th
                  scope="row"
                  className="break-words border-l border-border px-4 py-1.5 text-left text-sm font-normal leading-snug text-foreground"
                >
                  {service.name}
                </th>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

type ScheduleStateKey =
  | Exclude<PluginListItem["schedules"][number]["lastStatus"], null>
  | "scheduled";

const SCHEDULE_STATES: Record<
  ScheduleStateKey,
  { icon: IconName; className: string; label: string }
> = {
  scheduled: {
    icon: "Clock",
    className: "text-muted-foreground",
    label: "Scheduled",
  },
  running: {
    icon: "Clock",
    className: "text-muted-foreground",
    label: "Running",
  },
  ok: { icon: "CircleCheck", className: "text-success", label: "Succeeded" },
  error: { icon: "CircleX", className: "text-destructive", label: "Failed" },
};

export function PluginSchedules({ plugin }: { plugin: PluginListItem }) {
  return (
    <TooltipProvider delayDuration={200}>
      <DetailTable>
        {plugin.schedules.map((schedule) => {
          const status =
            SCHEDULE_STATES[schedule.lastStatus ?? "scheduled"] ??
            SCHEDULE_STATES.scheduled;
          return (
            <DetailItemRow
              key={`${plugin.id}:${schedule.name}`}
              icon={status.icon}
              iconLabel={status.label}
              iconClassName={status.className}
              iconShine={status === SCHEDULE_STATES.running}
              name={schedule.name}
              detail={
                schedule.lastError ??
                `Next ${formatAbsoluteDate(schedule.nextRunAt)}`
              }
            />
          );
        })}
      </DetailTable>
    </TooltipProvider>
  );
}
