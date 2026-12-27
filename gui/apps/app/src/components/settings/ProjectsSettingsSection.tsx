import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import type { Host } from "@cloudroom/domain";
import type { ProjectWithThreadsResponse } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import "@cloudroom/shared-ui/icon-extended";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  ResourceOverflowMenu,
  ResourceRowDetailChevron,
} from "@cloudroom/shared-ui/resource-list";
import {
  ProjectDeleteDialog,
  type ProjectDeleteDialogTarget,
} from "@/components/dialogs/ProjectDeleteDialog";
import { ProjectPathDialog } from "@/components/dialogs/ProjectPathDialog";
import {
  ProjectRenameDialog,
  type ProjectRenameDialogTarget,
} from "@/components/dialogs/ProjectRenameDialog";
import {
  SettingsBadge,
  SettingsRow,
  SettingsRowList,
  SettingsSection,
} from "@/components/ui/settings-section";
import {
  useDeleteProject,
  useReorderProject,
  useSetProjectHidden,
  useUpdateProject,
} from "@/hooks/mutations/project-mutations";
import { selectHosts, useHosts } from "@/hooks/queries/host-queries";
import { useHiddenProjects } from "@/hooks/queries/project-queries";
import { sidebarNavigationQueryKey } from "@/hooks/queries/query-keys";
import { useSidebarNavigation } from "@/hooks/queries/sidebar-navigation-query";
import { useQuickCreateProject } from "@/hooks/useQuickCreateProject";
import { getSettingsProjectRoutePath } from "@cloudroom/client-core";
import { arrayMove } from "@/lib/sortable";
import {
  SortableSettingsRowList,
  useSortableSettingsRow,
} from "./sortable-settings-rows";

export interface ProjectReorderRequest {
  order: string[];
  previousProjectId: string | null;
  nextProjectId: string | null;
}

export function formatGitRemote(url: string): string {
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) {
    const scp = /^[^@]+@([^:]+):(.+?)(?:\.git)?$/.exec(url);
    if (scp) return `${scp[1]}/${scp[2]}`;
  }
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname.replace(/\.git$/, "")}`;
  } catch {
    return url;
  }
}

export function buildProjectReorderRequest(
  ids: readonly string[],
  activeId: string,
  overId: string,
): ProjectReorderRequest | null {
  if (activeId === overId) return null;
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(overId);
  if (from === -1 || to === -1) return null;
  const order = arrayMove([...ids], from, to);
  return {
    order,
    previousProjectId: order[to - 1] ?? null,
    nextProjectId: order[to + 1] ?? null,
  };
}

export function pluralize(count: number, singular: string): string {
  return `${count} ${count === 1 ? singular : `${singular}s`}`;
}

export function useProjectActionDialogs(onDeleted?: () => void) {
  const updateProject = useUpdateProject();
  const deleteProject = useDeleteProject();
  const [renameTarget, setRenameTarget] =
    useState<ProjectRenameDialogTarget | null>(null);
  const [deleteTarget, setDeleteTarget] =
    useState<ProjectDeleteDialogTarget | null>(null);

  return {
    openRename(project: { id: string; name: string }) {
      updateProject.reset();
      setRenameTarget({ id: project.id, currentName: project.name });
    },
    openDelete(project: { id: string; name: string }) {
      deleteProject.reset();
      setDeleteTarget({ id: project.id, name: project.name });
    },
    dialogs: (
      <>
        <ProjectRenameDialog
          target={renameTarget}
          pending={updateProject.isPending}
          onOpenChange={(open) => {
            if (!open && !updateProject.isPending) setRenameTarget(null);
          }}
          onRename={(id, name) =>
            updateProject.mutate(
              { id, name },
              { onSuccess: () => setRenameTarget(null) },
            )
          }
        />
        <ProjectDeleteDialog
          target={deleteTarget}
          pending={deleteProject.isPending}
          onOpenChange={(open) => {
            if (!open && !deleteProject.isPending) setDeleteTarget(null);
          }}
          onDelete={(id) =>
            deleteProject.mutate(id, {
              onSuccess: () => {
                setDeleteTarget(null);
                onDeleted?.();
              },
            })
          }
        />
      </>
    ),
  };
}

function summarizeCoverage(
  project: ProjectWithThreadsResponse,
  hostsById: ReadonlyMap<string, Host>,
) {
  let configured = 0;
  let online = 0;
  for (const hostId of new Set(project.sources.map((s) => s.hostId))) {
    const host = hostsById.get(hostId);
    if (!host) continue;
    configured += 1;
    if (host.status === "connected") online += 1;
  }
  const total = hostsById.size;
  const label =
    configured === 0
      ? "Not set up on any machine"
      : total <= 1
        ? "1 machine"
        : `${configured} of ${total} machines`;
  return {
    label,
    needsSetup: configured === 0,
    allOffline: configured > 0 && online === 0,
  };
}

function orderProjects(
  serverProjects: readonly ProjectWithThreadsResponse[] | undefined,
  order: readonly string[] | null,
) {
  if (!serverProjects || !order) return serverProjects;
  const remaining = new Map(serverProjects.map((entry) => [entry.id, entry]));
  const result: ProjectWithThreadsResponse[] = [];
  for (const id of order) {
    const match = remaining.get(id);
    if (!match) continue;
    result.push(match);
    remaining.delete(id);
  }
  return [...result, ...remaining.values()];
}

function ProjectRow({
  dragDisabled,
  hostsById,
  onDelete,
  onRename,
  project,
}: {
  dragDisabled: boolean;
  hostsById: ReadonlyMap<string, Host>;
  onDelete: () => void;
  onRename: () => void;
  project: ProjectWithThreadsResponse;
}) {
  const { setNodeRef, style, isDragging, handle } = useSortableSettingsRow({
    id: project.id,
    disabled: dragDisabled,
    label: project.name,
  });
  const coverage = summarizeCoverage(project, hostsById);
  const remote =
    project.gitRemoteUrl === null
      ? null
      : formatGitRemote(project.gitRemoteUrl);

  return (
    <SettingsRow
      ref={setNodeRef}
      style={style}
      className={cn(
        "items-start",
        isDragging && "relative z-10 rounded-md bg-card opacity-90 shadow-lift",
      )}
    >
      {handle}
      <div
        data-project-row
        className="group -mx-2 flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-state-hover focus-within:bg-state-hover"
      >
        <Link
          to={getSettingsProjectRoutePath(project.id)}
          aria-label={`Open ${project.name} settings`}
          className="min-w-0 flex-1 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <Icon
                name="FolderGit"
                className="size-4 shrink-0 text-muted-foreground"
              />
              <span className="min-w-0 truncate text-sm font-medium text-foreground">
                {project.name}
              </span>
              {coverage.needsSetup ? (
                <SettingsBadge>needs setup</SettingsBadge>
              ) : null}
              {coverage.allOffline ? (
                <SettingsBadge>offline</SettingsBadge>
              ) : null}
            </div>
            <div className="min-w-0 space-y-0.5 text-xs text-subtle-foreground/75">
              <div className={remote === null ? "italic" : "truncate"}>
                {remote ?? "No git remote"}
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                <span
                  className={cn(
                    "shrink-0",
                    coverage.needsSetup && "text-warning-text",
                  )}
                >
                  {coverage.label}
                </span>
                <span className="shrink-0">
                  {pluralize(project.threads.length, "thread")}
                </span>
              </div>
            </div>
          </div>
        </Link>
        <div className="flex shrink-0 items-center gap-1">
          <ResourceOverflowMenu
            label={`${project.name} actions`}
            items={[
              { label: "Rename", icon: "Edit", onSelect: onRename },
              {
                label: "Delete project",
                icon: "Trash2",
                tone: "destructive",
                onSelect: onDelete,
              },
            ]}
          />
          <ResourceRowDetailChevron />
        </div>
      </div>
    </SettingsRow>
  );
}

function HiddenProjectsSection() {
  const hiddenProjects = useHiddenProjects().data ?? [];
  const setProjectHidden = useSetProjectHidden();
  if (hiddenProjects.length === 0) return null;

  return (
    <SettingsSection
      title="Hidden projects"
      description="Hidden from the sidebar. Their threads and loops keep running."
    >
      <SettingsRowList>
        {hiddenProjects.map((project) => (
          <SettingsRow key={project.id}>
            <Icon
              name="FolderGit"
              className="size-4 shrink-0 text-muted-foreground"
            />
            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
              {project.name}
            </span>
            <Button
              variant="outline"
              size="sm"
              disabled={setProjectHidden.isPending}
              onClick={() =>
                setProjectHidden.mutate({
                  projectId: project.id,
                  hidden: false,
                })
              }
            >
              Show in sidebar
            </Button>
          </SettingsRow>
        ))}
      </SettingsRowList>
    </SettingsSection>
  );
}

export function ProjectsSettingsSection() {
  const queryClient = useQueryClient();
  const sidebarNavigationQuery = useSidebarNavigation();
  const hostsQuery = useHosts();
  const reorderProject = useReorderProject();
  const quickCreateProject = useQuickCreateProject();
  const projectDialogs = useProjectActionDialogs();

  const [optimisticOrder, setOptimisticOrder] = useState<{
    baseIdsKey: string;
    order: string[];
    settled: boolean;
  } | null>(null);

  const serverProjects = sidebarNavigationQuery.data?.projects;
  const serverIdsKey =
    serverProjects?.map((entry) => entry.id).join("\0") ?? "";
  const shouldClearOptimisticOrder =
    optimisticOrder !== null &&
    !reorderProject.isPending &&
    (optimisticOrder.baseIdsKey !== serverIdsKey ||
      (optimisticOrder.settled && !sidebarNavigationQuery.isFetching));
  if (shouldClearOptimisticOrder) {
    setOptimisticOrder(null);
  }
  const projects = orderProjects(
    serverProjects,
    optimisticOrder !== null && !shouldClearOptimisticOrder
      ? optimisticOrder.order
      : null,
  );
  const projectIds = projects?.map((project) => project.id) ?? [];
  const hostsById = new Map<string, Host>(
    selectHosts(hostsQuery.data, "persistent").map((host) => [host.id, host]),
  );
  const dragDisabled = reorderProject.isPending || projectIds.length < 2;

  function handleReorder(activeId: string, overId: string) {
    const request = buildProjectReorderRequest(projectIds, activeId, overId);
    if (request === null) return;
    const nextOrder = {
      baseIdsKey: serverIdsKey,
      order: request.order,
      settled: false,
    };
    setOptimisticOrder(nextOrder);
    reorderProject.mutate(
      {
        id: activeId,
        previousProjectId: request.previousProjectId,
        nextProjectId: request.nextProjectId,
      },
      {
        onSuccess: () => {
          const isRefetching =
            queryClient.getQueryState(sidebarNavigationQueryKey())
              ?.fetchStatus === "fetching";
          setOptimisticOrder((current) => {
            if (current !== nextOrder) return current;
            return isRefetching ? { ...current, settled: true } : null;
          });
        },
        onError: () =>
          setOptimisticOrder((current) =>
            current === nextOrder ? null : current,
          ),
      },
    );
  }

  return (
    <>
      <SettingsSection
        title="Projects"
        description="Repositories Cloudroom can work in. Drag to change the order projects appear in the sidebar."
        action={
          <Button
            variant="outline"
            size="sm"
            disabled={
              !quickCreateProject.isAvailable || quickCreateProject.isCreating
            }
            onClick={quickCreateProject.openCreateDialog}
          >
            <Icon name="Plus" className="size-3.5" />
            Add a project
          </Button>
        }
      >
        {sidebarNavigationQuery.isError ? (
          <p className="text-sm text-destructive" role="alert">
            Couldn't load projects.
          </p>
        ) : projects === undefined ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : projects.length === 0 ? (
          <p className="text-sm text-subtle-foreground">
            No projects yet. Add a project to start running threads in a
            repository.
          </p>
        ) : (
          <SortableSettingsRowList
            ids={projectIds}
            disabled={dragDisabled}
            onReorder={handleReorder}
          >
            {projects.map((project) => (
              <ProjectRow
                key={project.id}
                project={project}
                hostsById={hostsById}
                dragDisabled={dragDisabled}
                onRename={() => projectDialogs.openRename(project)}
                onDelete={() => projectDialogs.openDelete(project)}
              />
            ))}
          </SortableSettingsRowList>
        )}
      </SettingsSection>

      <HiddenProjectsSection />

      <ProjectPathDialog
        target={quickCreateProject.projectPathDialog.target}
        pending={quickCreateProject.isCreating}
        platform={quickCreateProject.platform}
        hostId={quickCreateProject.hostId}
        hostName={quickCreateProject.hostName}
        hosts={quickCreateProject.hosts}
        onOpenChange={quickCreateProject.projectPathDialog.onOpenChange}
        onSubmit={quickCreateProject.submitProjectPath}
      />

      {projectDialogs.dialogs}
    </>
  );
}
