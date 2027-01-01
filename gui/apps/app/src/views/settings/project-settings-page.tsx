import { useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import "@cloudroom/shared-ui/icon-extended";
import { getSettingsMachineRoutePath, getSettingsRoutePath } from "@cloudroom/client-core";
import { findLocalPathProjectSourceForHost, type Host, type LocalPathProjectSource, type McpScope, type Project } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Pill } from "@cloudroom/shared-ui/pill";
import { ResourceOverflowMenu } from "@cloudroom/shared-ui/resource-list";
import { Switch } from "@cloudroom/shared-ui/switch";
import { ProjectMachineSetupDialog, type ProjectMachineSetupDialogTarget } from "@/components/dialogs/ProjectMachineSetupDialog";
import { ProjectPathDialog } from "@/components/dialogs/ProjectPathDialog";
import { ProjectSourceDeleteDialog, type ProjectSourceDeleteDialogTarget } from "@/components/dialogs/ProjectSourceDeleteDialog";
import { useRelativeTimeNow } from "@/components/machines/machine-status";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import { formatGitRemote, pluralize, useProjectActionDialogs } from "@/components/settings/ProjectsSettingsSection";
import { SettingsBadge, SettingsRow, SettingsRowList, SettingsSection } from "@/components/ui/settings-section";
import { useAddLocalProjectSource, useDeleteLocalProjectSource, useUpdateLocalProjectSource, useUpdateProject } from "@/hooks/mutations/project-mutations";
import { isHostPathMissing, useHostPathExistence } from "@/hooks/queries/host-path-queries";
import { selectHosts, useHosts } from "@/hooks/queries/host-queries";
import { useProjectDefaultExecutionOptions } from "@/hooks/queries/project-default-execution-options-query";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { useLocalPathPicker, type LocalPathSubmitParams } from "@/hooks/useLocalPathPicker";
import { PERMISSION_MODE_OPTIONS } from "@/lib/composer/labels";
import { sdk } from "@/lib/net/sdk";
import { formatRelativeTime } from "@/lib/threads/time";
import { DangerZoneSection, SettingsDetailFrame, SettingsDetailPairs } from "./settings-detail-layout";

const EMPTY_SOURCES: readonly LocalPathProjectSource[] = [];
const MCP_TAG_LABEL: Record<string, string> = { "claude-user": "Claude", "claude-project": "Project", "claude-plugin": "Plugin", "codex-config": "Codex" };

function ProjectMcpSection({ project }: { project: Project }) {
  const saveProject = useUpdateProject();
  const mcpQuery = useQuery({
    queryKey: ["project-mcp-servers", project.id],
    queryFn: ({ signal }) => sdk.projects.mcpServers({ projectId: project.id, signal }),
  });

  const scope: McpScope = project.mcpConfig ?? { mode: "all" };
  const allowed = scope.mode === "selected" ? scope.allow : [];
  const servers = mcpQuery.data?.servers ?? [];
  const foundNames = servers.map((s) => s.name);
  const rows = [...servers, ...allowed.filter((n) => !foundNames.includes(n)).map((name) => ({ name, sources: [] }))];
  const save = (mcpConfig: McpScope | null) => saveProject.mutate({ id: project.id, mcpConfig });
  const modes: readonly [string, McpScope["mode"], McpScope | null][] = [
    ["All", "all", null],
    ["Selected", "selected", { mode: "selected", allow: foundNames }],
    ["None", "none", { mode: "none" }],
  ];

  return (
    <SettingsSection
      title="MCP servers"
      description="Pick which local MCP servers threads in this project start. Skipping unused servers saves RAM. Cloudroom Connectors always stay available."
    >
      <div className="space-y-3">
        <div className="inline-flex rounded-full border border-border p-0.5">
          {modes.map(([label, mode, next]) => (
            <button
              key={mode}
              type="button"
              disabled={saveProject.isPending || (mode === "selected" && mode !== scope.mode && !mcpQuery.isSuccess)}
              onClick={() => mode !== scope.mode && save(next)}
              className={cn(
                "rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50",
                mode === scope.mode ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {label}
            </button>
          ))}
        </div>

        {mcpQuery.isError ? (
          <p className="text-sm text-destructive">Could not load local MCP servers.</p>
        ) : scope.mode !== "selected" ? null : mcpQuery.isPending || rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {mcpQuery.isPending ? "Loading MCP servers…" : "No local MCP servers found for Claude Code or Codex."}
          </p>
        ) : (
          <SettingsRowList>
            {rows.map(({ name, sources }) => (
              <SettingsRow key={name} className="justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-mono text-xs">{name}</span>
                  {sources.map((src) => (
                    <SettingsBadge key={src}>{MCP_TAG_LABEL[src]}</SettingsBadge>
                  ))}
                </div>
                <Switch
                  aria-label={`Allow ${name}`}
                  checked={allowed.includes(name)}
                  disabled={saveProject.isPending}
                  onCheckedChange={(on) =>
                    save({ mode: "selected", allow: on ? [...allowed, name].sort() : allowed.filter((x) => x !== name) })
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

function CheckoutHostRow({
  canEditPath,
  host,
  isOnlySource,
  isPathMissing,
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
  isPathMissing: boolean;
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
          <Icon name="Laptop" className={cn("size-4 shrink-0 text-muted-foreground", !connected && "opacity-60")} />
          <MachineStatusDot connected={connected} />
          <Link to={getSettingsMachineRoutePath(host.id)} className="min-w-0 truncate text-sm font-medium text-foreground hover:underline">
            {host.name}
          </Link>
          {isPrimary ? <SettingsBadge>primary</SettingsBadge> : null}
          {isPathMissing ? <Pill variant="destructive">Path not found</Pill> : null}
        </div>
        <div className="min-w-0 truncate font-mono text-xs text-subtle-foreground/75">
          {source ? source.path : <span className="font-sans italic">Not set up on this machine</span>}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {source ? (
          <ResourceOverflowMenu
            label={`${host.name} checkout actions`}
            items={[
              {
                label: "Change folder",
                icon: "Folder",
                disabled: !canEditPath || pending,
                disabledReason: canEditPath ? undefined : "Folders on other machines are changed from that machine.",
                onSelect: onChangePath,
              },
              {
                label: "Remove checkout",
                icon: "Trash2",
                tone: "destructive",
                disabled: isOnlySource || pending,
                disabledReason: isOnlySource ? "A project needs at least one checkout." : undefined,
                onSelect: onRemove,
              },
            ]}
          />
        ) : (
          <Button type="button" variant="outline" size="sm" disabled={pending || !connected} onClick={onSetUp}>
            {connected ? "Set up" : "Offline"}
          </Button>
        )}
      </div>
    </SettingsRow>
  );
}

function ProjectDetailContent({ projectId }: { projectId: string | undefined }) {
  const navigate = useNavigate();
  const projectsPath = getSettingsRoutePath("projects");
  const sidebarQuery = useSidebarNavigation();
  const hostsQuery = useHosts();
  const configQuery = useSystemConfig();
  const defaultsQuery = useProjectDefaultExecutionOptions({ projectId });

  const addSource = useAddLocalProjectSource();
  const updateSource = useUpdateLocalProjectSource();
  const deleteSource = useDeleteLocalProjectSource();
  const dialogs = useProjectActionDialogs(() => void navigate(projectsPath, { replace: true }));

  const now = useRelativeTimeNow(sidebarQuery.dataUpdatedAt);
  // Layout-synced guard prevents a delayed native folder pick from mutating after route unmount.
  const activeRef = useRef(true);
  useLayoutEffect(() => {
    activeRef.current = true;
    return () => { activeRef.current = false; };
  }, []);

  const [showAllMachines, setShowAllMachines] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ProjectSourceDeleteDialogTarget | null>(null);
  const [setupTarget, setSetupTarget] = useState<ProjectMachineSetupDialogTarget | null>(null);

  const projects = sidebarQuery.data?.projects;
  const project = projects?.find((p) => p.id === projectId) ?? null;
  const sources = project?.sources ?? EMPTY_SOURCES;

  const allHosts = selectHosts(hostsQuery.data, "all");
  const persistentHosts = selectHosts(hostsQuery.data, "persistent");
  const visibleHosts = showAllMachines ? allHosts : persistentHosts;
  const hiddenCount = allHosts.length - persistentHosts.length;
  const primaryHostId = configQuery.data?.primaryHostId ?? null;
  const sourceBusy = addSource.isPending || updateSource.isPending;

  const handleSubmitPath = ({ path, hostId, target, closeDialog }: LocalPathSubmitParams) => {
    if (!activeRef.current || target.kind === "create" || target.projectId !== projectId) return;
    if (target.kind === "add-source") {
      addSource.mutate({ projectId: target.projectId, path, hostId }, { onSuccess: closeDialog });
      return;
    }
    const existing = findLocalPathProjectSourceForHost(projects?.find((p) => p.id === target.projectId)?.sources ?? EMPTY_SOURCES, hostId);
    if (existing) updateSource.mutate({ projectId: target.projectId, sourceId: existing.id, path }, { onSuccess: closeDialog });
  };

  const pathPicker = useLocalPathPicker({ isPending: sourceBusy, submit: handleSubmitPath });
  const localHostId = pathPicker.hostId;
  const existence = useHostPathExistence(
    localHostId,
    localHostId ? sources.filter((s) => s.hostId === localHostId).map((s) => s.path) : [],
  );

  if (sidebarQuery.isError || hostsQuery.isError) {
    return (
      <SettingsDetailFrame backLabel="Projects" backTo={projectsPath} className="space-y-3">
        <p className="text-sm text-destructive" role="alert">Couldn't load this project.</p>
      </SettingsDetailFrame>
    );
  }
  if (projects === undefined || hostsQuery.data === undefined) {
    return (
      <SettingsDetailFrame backLabel="Projects" backTo={projectsPath} className="space-y-3">
        <p className="text-sm text-muted-foreground">Loading…</p>
      </SettingsDetailFrame>
    );
  }
  if (!project) {
    return (
      <SettingsDetailFrame backLabel="Projects" backTo={projectsPath} className="space-y-3">
        <p className="text-sm text-muted-foreground">This project no longer exists.</p>
      </SettingsDetailFrame>
    );
  }

  const remoteText = project.gitRemoteUrl ? formatGitRemote(project.gitRemoteUrl) : null;
  const configuredIds = new Set(sources.map((s) => s.hostId));
  const configuredCount = visibleHosts.filter((h) => configuredIds.has(h.id)).length;
  const defaults = defaultsQuery.data ?? null;
  const permLabel = defaults
    ? (PERMISSION_MODE_OPTIONS.find((o) => o.value === defaults.permissionMode)?.label ?? defaults.permissionMode)
    : null;

  const openSetup = (host: Host) => {
    if (host.id === localHostId) {
      pathPicker.openPicker({ kind: "add-source", projectId: project.id, projectName: project.name });
      return;
    }
    setSetupTarget({ projectId: project.id, projectName: project.name, gitRemoteUrl: project.gitRemoteUrl, hostId: host.id, hostName: host.name });
  };

  return (
    <SettingsDetailFrame
      backLabel="Projects"
      backTo={projectsPath}
      className="space-y-6 pb-10"
      header={
        <div className="flex min-w-0 items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <Icon name="FolderGit" className="size-4 shrink-0 text-muted-foreground" />
              <h1 className="min-w-0 truncate text-sm font-semibold text-foreground">{project.name}</h1>
              {configuredCount === 0 ? <SettingsBadge>needs setup</SettingsBadge> : null}
            </div>
            <p className="mt-1 min-w-0 truncate text-xs text-subtle-foreground/75">
              {remoteText ?? "No git remote"} ·{" "}
              {visibleHosts.length > 1 ? `${configuredCount} of ${pluralize(visibleHosts.length, "machine")}` : pluralize(configuredCount, "machine")} ·{" "}
              {pluralize(project.threads.length, "thread")}
            </p>
          </div>
          <ResourceOverflowMenu
            label={`${project.name} actions`}
            items={[{ label: "Rename", icon: "Edit", onSelect: () => dialogs.openRename(project) }]}
          />
        </div>
      }
      after={
        <>
          <ProjectPathDialog
            target={pathPicker.projectPathDialog.target}
            pending={sourceBusy}
            platform={pathPicker.platform}
            hostId={pathPicker.hostId}
            hostName={pathPicker.hostName}
            onOpenChange={pathPicker.projectPathDialog.onOpenChange}
            onSubmit={pathPicker.submitProjectPath}
          />
          <ProjectMachineSetupDialog target={setupTarget} onOpenChange={(open) => !open && setSetupTarget(null)} onComplete={() => setSetupTarget(null)} />
          <ProjectSourceDeleteDialog
            target={deleteTarget}
            pending={deleteSource.isPending}
            onOpenChange={(open) => !open && !deleteSource.isPending && setDeleteTarget(null)}
            onDelete={(sourceId) => deleteSource.mutate({ projectId: project.id, sourceId }, { onSuccess: () => setDeleteTarget(null) })}
          />
          {dialogs.dialogs}
        </>
      }
    >
      <SettingsSection
        title="Checkouts"
        description="Where this project lives on each machine. A machine needs a checkout before it can run threads for this project."
      >
        {visibleHosts.length === 0 ? (
          <p className="text-sm text-muted-foreground">No machines are paired yet.</p>
        ) : (
          <SettingsRowList>
            {visibleHosts.map((host) => {
              const source = findLocalPathProjectSourceForHost(sources, host.id);
              const isLocal = host.id === localHostId;
              return (
                <CheckoutHostRow
                  key={host.id}
                  host={host}
                  isPrimary={visibleHosts.length > 1 && host.id === primaryHostId}
                  source={source ?? null}
                  isPathMissing={source !== undefined && isLocal && isHostPathMissing(existence, source.path)}
                  canEditPath={isLocal}
                  isOnlySource={sources.length <= 1}
                  pending={sourceBusy || deleteSource.isPending}
                  onSetUp={() => openSetup(host)}
                  onChangePath={() => source && pathPicker.openPicker({ kind: "update", projectId: project.id, projectName: project.name, currentPath: source.path })}
                  onRemove={() => {
                    if (!source) return;
                    deleteSource.reset();
                    setDeleteTarget({ id: source.id, label: `${host.name} · ${source.path}` });
                  }}
                />
              );
            })}
          </SettingsRowList>
        )}

        {hiddenCount > 0 ? (
          <button
            type="button"
            aria-expanded={showAllMachines}
            onClick={() => setShowAllMachines((prev) => !prev)}
            className="-ml-1 inline-flex items-center gap-1.5 self-start rounded-md px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
          >
            <Icon name="ChevronDown" className={cn("size-3.5 transition-transform", showAllMachines && "rotate-180")} aria-hidden />
            <span>{showAllMachines ? "Show fewer machines" : "Show all machines"}</span>
          </button>
        ) : null}
      </SettingsSection>

      <ProjectMcpSection project={project} />

      <SettingsSection title="Thread defaults" description="What new threads in this project start with. Cloudroom remembers the last options you used here.">
        {defaultsQuery.isError ? (
          <p className="text-sm text-destructive" role="alert">Couldn't load thread defaults.</p>
        ) : defaultsQuery.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : !defaults ? (
          <p className="text-sm text-muted-foreground">No threads have run here yet. The first thread's options become the defaults.</p>
        ) : (
          <SettingsDetailPairs
            items={[
              ["Provider", <span>{defaults.providerId}</span>],
              ["Model", <span className="font-mono text-xs">{defaults.model}</span>],
              ["Permission mode", <span>{permLabel}</span>],
              ["Reasoning", <span>{defaults.reasoningLevel}</span>],
            ]}
          />
        )}
      </SettingsSection>

      <SettingsSection title="Project information">
        <SettingsDetailPairs
          items={[
            [
              "Git remote",
              project.gitRemoteUrl ? <span className="min-w-0 truncate font-mono text-xs">{project.gitRemoteUrl}</span> : <span>None detected</span>,
            ],
            ["Project ID", <span className="font-mono text-xs">{project.id}</span>],
            ["Created", <span>{formatRelativeTime({ timestamp: project.createdAt, now })}</span>],
          ]}
        />
      </SettingsSection>

      <DangerZoneSection
        description={`Deleting ${project.name} removes the project and every thread in it, including archived ones. Checkouts stay on disk.`}
        actionLabel="Delete project"
        onAction={() => dialogs.openDelete(project)}
      />
    </SettingsDetailFrame>
  );
}

export function ProjectDetailSettingsView() {
  const { projectId } = useParams<{ projectId: string }>();
  return <ProjectDetailContent key={projectId ?? ""} projectId={projectId} />;
}
