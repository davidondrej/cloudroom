import {
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "react-router";
import "@cloudroom/shared-ui/icon-extended";
import {
  findLocalPathProjectSourceForHost,
  type Host,
  type LocalPathProjectSource,
  type McpScope,
  type Project,
} from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Pill } from "@cloudroom/shared-ui/pill";
import { ResourceOverflowMenu } from "@cloudroom/shared-ui/resource-list";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  ProjectMachineSetupDialog,
  type ProjectMachineSetupDialogTarget,
} from "@/components/dialogs/ProjectMachineSetupDialog";
import { ProjectPathDialog } from "@/components/dialogs/ProjectPathDialog";
import {
  ProjectSourceDeleteDialog,
  type ProjectSourceDeleteDialogTarget,
} from "@/components/dialogs/ProjectSourceDeleteDialog";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import { useRelativeTimeNow } from "@/components/machines/machine-status";
import {
  formatGitRemote,
  pluralize,
  useProjectActionDialogs,
} from "@/components/settings/ProjectsSettingsSection";
import { PageShell } from "@/components/ui/page-shell.js";
import {
  SettingsBadge,
  SettingsDetailRow,
  SettingsRow,
  SettingsRowList,
  SettingsSection,
} from "@/components/ui/settings-section";
import {
  useAddLocalProjectSource,
  useDeleteLocalProjectSource,
  useUpdateLocalProjectSource,
  useUpdateProject,
} from "@/hooks/mutations/project-mutations";
import {
  isHostPathMissing,
  useHostPathExistence,
} from "@/hooks/queries/host-path-queries";
import { selectHosts, useHosts } from "@/hooks/queries/host-queries";
import { useProjectDefaultExecutionOptions } from "@/hooks/queries/project-default-execution-options-query";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import {
  useLocalPathPicker,
  type LocalPathSubmitParams,
} from "@/hooks/useLocalPathPicker";
import { PERMISSION_MODE_OPTIONS } from "@/lib/composer/labels";
import { sdk } from "@/lib/net/sdk";
import { formatRelativeTime } from "@/lib/threads/time";
import {
  getSettingsMachineRoutePath,
  getSettingsRoutePath,
} from "@cloudroom/client-core";

const EMPTY_SOURCES: readonly LocalPathProjectSource[] = [];

const MCP_SOURCE_LABELS: Record<string, string> = {
  "claude-user": "Claude",
  "claude-project": "Project",
  "claude-plugin": "Plugin",
  "codex-config": "Codex",
};

function ProjectMcpSettingsSection({ project }: { project: Project }) {
  const updateProject = useUpdateProject();
  const found = useQuery({
    queryKey: ["project-mcp-servers", project.id],
    queryFn: ({ signal }) =>
      sdk.projects.mcpServers({ projectId: project.id, signal }),
  });
  const scope: McpScope = project.mcpConfig ?? { mode: "all" };
  const allow = scope.mode === "selected" ? scope.allow : [];
  const servers = found.data?.servers ?? [];
  const names = servers.map((server) => server.name);
  // An allowed server that is gone stays listed, so it can be turned off.
  const rows = [
    ...servers,
    ...allow
      .filter((name) => !names.includes(name))
      .map((name) => ({ name, sources: [] })),
  ];
  const save = (mcpConfig: McpScope | null) =>
    updateProject.mutate({ id: project.id, mcpConfig });
  const choices: [string, McpScope["mode"], McpScope | null][] = [
    ["All", "all", null],
    ["Selected", "selected", { mode: "selected", allow: names }],
    ["None", "none", { mode: "none" }],
  ];

  return (
    <SettingsSection
      title="MCP servers"
      description="Pick which local MCP servers threads in this project start. Skipping unused servers saves RAM. Cloudroom Connectors always stay available."
    >
      <div className="space-y-3">
        <div className="inline-flex rounded-full border border-border p-0.5">
          {choices.map(([label, mode, next]) => (
            <button
              key={mode}
              type="button"
              // Selected starts with every server found, so it waits for them.
              disabled={
                updateProject.isPending ||
                (mode === "selected" && mode !== scope.mode && !found.isSuccess)
              }
              onClick={() => mode !== scope.mode && save(next)}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                mode === scope.mode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>
        {found.isError ? (
          <p className="text-sm text-destructive">
            Could not load local MCP servers.
          </p>
        ) : scope.mode !== "selected" ? null : found.isPending ||
          rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {found.isPending
              ? "Loading MCP servers…"
              : "No local MCP servers found for Claude Code or Codex."}
          </p>
        ) : (
          <SettingsRowList>
            {rows.map(({ name, sources }) => (
              <SettingsRow key={name} className="justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-xs">{name}</span>
                  {sources.map((source) => (
                    <SettingsBadge key={source}>
                      {MCP_SOURCE_LABELS[source]}
                    </SettingsBadge>
                  ))}
                </div>
                <Switch
                  aria-label={`Allow ${name}`}
                  checked={allow.includes(name)}
                  disabled={updateProject.isPending}
                  onCheckedChange={(on) =>
                    save({
                      mode: "selected",
                      allow: on
                        ? [...allow, name].sort()
                        : allow.filter((other) => other !== name),
                    })
                  }
                />
              </SettingsRow>
            ))}
          </SettingsRowList>
        )}
      </div>
    </SettingsSection>
  );
}

function DetailList({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <SettingsRowList>
      {rows.map(([label, content]) => (
        <SettingsDetailRow key={label} label={label}>
          {content}
        </SettingsDetailRow>
      ))}
    </SettingsRowList>
  );
}

function ProjectShell({
  children,
  header,
}: {
  children: ReactNode;
  header?: ReactNode;
}) {
  const backLink = (
    <Link
      to={getSettingsRoutePath("projects")}
      className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
    >
      <Icon name="ChevronLeft" className="size-3.5" />
      Projects
    </Link>
  );
  return (
    <PageShell contentClassName="pt-4 md:pt-5">
      <div
        className={cn(
          "mx-auto w-full max-w-3xl",
          header ? "space-y-6 pb-10" : "space-y-3",
        )}
      >
        {header ? (
          <div className="space-y-3">
            {backLink}
            {header}
          </div>
        ) : (
          backLink
        )}
        {children}
      </div>
    </PageShell>
  );
}

function CheckoutRow({
  canEditPath,
  host,
  isOnlySource,
  isPathInvalid,
  isPrimary,
  onChangePath,
  onRemove,
  onSetUp,
  pending,
  source,
}: {
  canEditPath: boolean;
  host: Host;
  isOnlySource: boolean;
  isPathInvalid: boolean;
  isPrimary: boolean;
  onChangePath: () => void;
  onRemove: () => void;
  onSetUp: () => void;
  pending: boolean;
  source: LocalPathProjectSource | null;
}) {
  const connected = host.status === "connected";
  return (
    <SettingsRow className="items-start">
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon
            name="Laptop"
            className={cn(
              "size-4 shrink-0 text-muted-foreground",
              !connected && "opacity-60",
            )}
          />
          <MachineStatusDot connected={connected} />
          <Link
            to={getSettingsMachineRoutePath(host.id)}
            className="min-w-0 truncate text-sm font-medium text-foreground hover:underline"
          >
            {host.name}
          </Link>
          {isPrimary ? <SettingsBadge>primary</SettingsBadge> : null}
          {isPathInvalid ? (
            <Pill variant="destructive">Path not found</Pill>
          ) : null}
        </div>
        <div className="min-w-0 truncate font-mono text-xs text-subtle-foreground/75">
          {source === null ? (
            <span className="font-sans italic">Not set up on this machine</span>
          ) : (
            source.path
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {source === null ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || !connected}
            onClick={onSetUp}
          >
            {connected ? "Set up" : "Offline"}
          </Button>
        ) : (
          <ResourceOverflowMenu
            label={`${host.name} checkout actions`}
            items={[
              {
                label: "Change folder",
                icon: "Folder",
                disabled: !canEditPath || pending,
                disabledReason: canEditPath
                  ? undefined
                  : "Folders on other machines are changed from that machine.",
                onSelect: onChangePath,
              },
              {
                label: "Remove checkout",
                icon: "Trash2",
                tone: "destructive",
                disabled: isOnlySource || pending,
                disabledReason: isOnlySource
                  ? "A project needs at least one checkout."
                  : undefined,
                onSelect: onRemove,
              },
            ]}
          />
        )}
      </div>
    </SettingsRow>
  );
}

export function ProjectDetailSettingsView() {
  const { projectId } = useParams<{ projectId: string }>();
  return (
    <ProjectDetailSettingsContent key={projectId ?? ""} projectId={projectId} />
  );
}

function ProjectDetailSettingsContent({
  projectId,
}: {
  projectId: string | undefined;
}) {
  const navigate = useNavigate();
  const sidebarNavigationQuery = useSidebarNavigation();
  const hostsQuery = useHosts();
  const systemConfig = useSystemConfig();
  const defaultsQuery = useProjectDefaultExecutionOptions({ projectId });
  const addLocalSource = useAddLocalProjectSource();
  const updateLocalSource = useUpdateLocalProjectSource();
  const deleteSource = useDeleteLocalProjectSource();
  const projectDialogs = useProjectActionDialogs(() => {
    void navigate(getSettingsRoutePath("projects"), { replace: true });
  });

  const now = useRelativeTimeNow(sidebarNavigationQuery.dataUpdatedAt);
  const mountedRef = useRef(true);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [showAllMachines, setShowAllMachines] = useState(false);
  const [sourceDeleteTarget, setSourceDeleteTarget] =
    useState<ProjectSourceDeleteDialogTarget | null>(null);
  const [machineSetupTarget, setMachineSetupTarget] =
    useState<ProjectMachineSetupDialogTarget | null>(null);

  const projects = sidebarNavigationQuery.data?.projects;
  const project = projects?.find((entry) => entry.id === projectId) ?? null;
  const sources = project?.sources ?? EMPTY_SOURCES;

  const everyHost = selectHosts(hostsQuery.data, "all");
  const persistentHosts = selectHosts(hostsQuery.data, "persistent");
  const hosts = showAllMachines ? everyHost : persistentHosts;
  const hiddenMachineCount = everyHost.length - persistentHosts.length;
  const primaryHostId = systemConfig.data?.primaryHostId ?? null;
  const localSourcePending =
    addLocalSource.isPending || updateLocalSource.isPending;

  function handleLocalSourceSubmit({
    path,
    hostId,
    target,
    closeDialog,
  }: LocalPathSubmitParams) {
    if (!mountedRef.current) return;
    if (target.kind === "add-source") {
      if (target.projectId !== projectId) return;
      addLocalSource.mutate(
        { projectId: target.projectId, path, hostId },
        { onSuccess: closeDialog },
      );
      return;
    }
    if (target.kind === "update") {
      if (target.projectId !== projectId) return;
      const targetProject = projects?.find(
        (entry) => entry.id === target.projectId,
      );
      if (!targetProject) return;
      const source = findLocalPathProjectSourceForHost(
        targetProject.sources,
        hostId,
      );
      if (!source) return;
      updateLocalSource.mutate(
        { projectId: target.projectId, sourceId: source.id, path },
        { onSuccess: closeDialog },
      );
    }
  }

  const localSourcePicker = useLocalPathPicker({
    isPending: localSourcePending,
    submit: handleLocalSourceSubmit,
  });
  const pickerHostId = localSourcePicker.hostId;
  const pathExistence = useHostPathExistence(
    pickerHostId,
    pickerHostId
      ? sources
          .filter((source) => source.hostId === pickerHostId)
          .map((source) => source.path)
      : [],
  );

  if (sidebarNavigationQuery.isError || hostsQuery.isError) {
    return (
      <ProjectShell>
        <p className="text-sm text-destructive" role="alert">
          Couldn't load this project.
        </p>
      </ProjectShell>
    );
  }
  if (projects === undefined || hostsQuery.data === undefined) {
    return (
      <ProjectShell>
        <p className="text-sm text-muted-foreground">Loading…</p>
      </ProjectShell>
    );
  }
  if (project === null) {
    return (
      <ProjectShell>
        <p className="text-sm text-muted-foreground">
          This project no longer exists.
        </p>
      </ProjectShell>
    );
  }

  const remoteLabel =
    project.gitRemoteUrl === null
      ? null
      : formatGitRemote(project.gitRemoteUrl);
  const configuredHostIds = new Set(sources.map((source) => source.hostId));
  const configuredCount = hosts.filter((host) =>
    configuredHostIds.has(host.id),
  ).length;
  const defaults = defaultsQuery.data ?? null;
  const permissionLabel =
    defaults === null
      ? null
      : (PERMISSION_MODE_OPTIONS.find(
          (option) => option.value === defaults.permissionMode,
        )?.label ?? defaults.permissionMode);

  function openMachineSetUp(host: Host) {
    if (project === null) return;
    if (host.id === pickerHostId) {
      localSourcePicker.openPicker({
        kind: "add-source",
        projectId: project.id,
        projectName: project.name,
      });
      return;
    }
    setMachineSetupTarget({
      projectId: project.id,
      projectName: project.name,
      gitRemoteUrl: project.gitRemoteUrl,
      hostId: host.id,
      hostName: host.name,
    });
  }

  return (
    <>
      <ProjectShell
        header={
          <div className="flex min-w-0 items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex min-w-0 items-center gap-2">
                <Icon
                  name="FolderGit"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">
                  {project.name}
                </h1>
                {configuredCount === 0 ? (
                  <SettingsBadge>needs setup</SettingsBadge>
                ) : null}
              </div>
              <p className="mt-1 min-w-0 truncate text-xs text-subtle-foreground/75">
                {remoteLabel ?? "No git remote"}
                {" · "}
                {hosts.length > 1
                  ? `${configuredCount} of ${pluralize(hosts.length, "machine")}`
                  : pluralize(configuredCount, "machine")}
                {" · "}
                {pluralize(project.threads.length, "thread")}
              </p>
            </div>
            <ResourceOverflowMenu
              label={`${project.name} actions`}
              items={[
                {
                  label: "Rename",
                  icon: "Edit",
                  onSelect: () => projectDialogs.openRename(project),
                },
              ]}
            />
          </div>
        }
      >
        <SettingsSection
          title="Checkouts"
          description="Where this project lives on each machine. A machine needs a checkout before it can run threads for this project."
        >
          {hosts.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No machines are paired yet.
            </p>
          ) : (
            <SettingsRowList>
              {hosts.map((host) => {
                const source = findLocalPathProjectSourceForHost(
                  sources,
                  host.id,
                );
                const isPickerHost = host.id === pickerHostId;
                return (
                  <CheckoutRow
                    key={host.id}
                    host={host}
                    isPrimary={hosts.length > 1 && host.id === primaryHostId}
                    source={source ?? null}
                    isPathInvalid={
                      source !== undefined &&
                      isPickerHost &&
                      isHostPathMissing(pathExistence, source.path)
                    }
                    canEditPath={isPickerHost}
                    isOnlySource={sources.length <= 1}
                    pending={localSourcePending || deleteSource.isPending}
                    onSetUp={() => openMachineSetUp(host)}
                    onChangePath={() => {
                      if (!source) return;
                      localSourcePicker.openPicker({
                        kind: "update",
                        projectId: project.id,
                        projectName: project.name,
                        currentPath: source.path,
                      });
                    }}
                    onRemove={() => {
                      if (!source) return;
                      deleteSource.reset();
                      setSourceDeleteTarget({
                        id: source.id,
                        label: `${host.name} · ${source.path}`,
                      });
                    }}
                  />
                );
              })}
            </SettingsRowList>
          )}
          {hiddenMachineCount > 0 ? (
            <button
              type="button"
              aria-expanded={showAllMachines}
              onClick={() => setShowAllMachines((previous) => !previous)}
              className="-ml-1 inline-flex items-center gap-1.5 self-start rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
            >
              <Icon
                name="ChevronDown"
                className={cn(
                  "size-3.5 transition-transform",
                  showAllMachines && "rotate-180",
                )}
                aria-hidden
              />
              <span>
                {showAllMachines ? "Show fewer machines" : "Show all machines"}
              </span>
            </button>
          ) : null}
        </SettingsSection>

        <ProjectMcpSettingsSection project={project} />

        <SettingsSection
          title="Thread defaults"
          description="What new threads in this project start with. Cloudroom remembers the last options you used here."
        >
          {defaultsQuery.isError ? (
            <p className="text-sm text-destructive" role="alert">
              Couldn't load thread defaults.
            </p>
          ) : defaultsQuery.isPending ? (
            <p className="text-sm text-muted-foreground">Loading…</p>
          ) : defaults === null ? (
            <p className="text-sm text-muted-foreground">
              No threads have run here yet. The first thread's options become
              the defaults.
            </p>
          ) : (
            <DetailList
              rows={[
                ["Provider", <span>{defaults.providerId}</span>],
                [
                  "Model",
                  <span className="font-mono text-xs">{defaults.model}</span>,
                ],
                ["Permission mode", <span>{permissionLabel}</span>],
                ["Reasoning", <span>{defaults.reasoningLevel}</span>],
              ]}
            />
          )}
        </SettingsSection>

        <SettingsSection title="Project information">
          <DetailList
            rows={[
              [
                "Git remote",
                project.gitRemoteUrl === null ? (
                  <span>None detected</span>
                ) : (
                  <span className="min-w-0 truncate font-mono text-xs">
                    {project.gitRemoteUrl}
                  </span>
                ),
              ],
              [
                "Project ID",
                <span className="font-mono text-xs">{project.id}</span>,
              ],
              [
                "Created",
                <span>
                  {formatRelativeTime({ timestamp: project.createdAt, now })}
                </span>,
              ],
            ]}
          />
        </SettingsSection>

        <SettingsSection
          title="Danger zone"
          description={`Deleting ${project.name} removes the project and every thread in it, including archived ones. Checkouts stay on disk.`}
        >
          <SettingsRowList>
            <SettingsRow>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => projectDialogs.openDelete(project)}
              >
                Delete project
              </Button>
            </SettingsRow>
          </SettingsRowList>
        </SettingsSection>
      </ProjectShell>

      <ProjectPathDialog
        target={localSourcePicker.projectPathDialog.target}
        pending={localSourcePending}
        platform={localSourcePicker.platform}
        hostId={localSourcePicker.hostId}
        hostName={localSourcePicker.hostName}
        onOpenChange={localSourcePicker.projectPathDialog.onOpenChange}
        onSubmit={localSourcePicker.submitProjectPath}
      />

      <ProjectMachineSetupDialog
        target={machineSetupTarget}
        onOpenChange={(open) => {
          if (!open) setMachineSetupTarget(null);
        }}
        onComplete={() => setMachineSetupTarget(null)}
      />

      <ProjectSourceDeleteDialog
        target={sourceDeleteTarget}
        pending={deleteSource.isPending}
        onOpenChange={(open) => {
          if (!open && !deleteSource.isPending) setSourceDeleteTarget(null);
        }}
        onDelete={(sourceId) =>
          deleteSource.mutate(
            { projectId: project.id, sourceId },
            { onSuccess: () => setSourceDeleteTarget(null) },
          )
        }
      />

      {projectDialogs.dialogs}
    </>
  );
}
