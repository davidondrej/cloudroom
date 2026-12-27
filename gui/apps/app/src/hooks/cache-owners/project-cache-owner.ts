import type { QueryClient } from "@tanstack/react-query";
import type {
  ProjectResponse,
  SidebarBootstrapResponse,
} from "@cloudroom/server-contract";
import {
  projectsQueryKey,
  sidebarNavigationQueryKey,
} from "../queries/query-keys";
import { invalidateProjectDeleteQueries } from "./mutation-cache-effects";

function upsertProjectList(
  projects: readonly ProjectResponse[],
  project: ProjectResponse,
): ProjectResponse[] {
  const idx = projects.findIndex((item) => item.id === project.id);
  if (idx === -1) return [...projects, project];
  const copy = projects.slice();
  copy[idx] = project;
  return copy;
}

function upsertSidebarProject(
  nav: SidebarBootstrapResponse,
  project: ProjectResponse,
): SidebarBootstrapResponse {
  if (nav.personalProject.id === project.id) {
    return {
      ...nav,
      personalProject: { ...nav.personalProject, ...project },
    };
  }
  const idx = nav.projects.findIndex((item) => item.id === project.id);
  if (idx === -1) {
    return {
      ...nav,
      projects: [
        ...nav.projects,
        { ...project, defaultExecutionOptions: null, threads: [] },
      ],
    };
  }
  const projects = nav.projects.slice();
  projects[idx] = { ...projects[idx]!, ...project };
  return { ...nav, projects };
}

export function applyProjectCreateResult({
  project,
  queryClient,
}: {
  project: ProjectResponse;
  queryClient: QueryClient;
}): void {
  queryClient.setQueryData<ProjectResponse[]>(projectsQueryKey(), (current) =>
    current ? upsertProjectList(current, project) : [project],
  );
  queryClient.setQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
    (current) => (current ? upsertSidebarProject(current, project) : current),
  );
}

export function applyProjectDeleteResult({
  projectId,
  queryClient,
}: {
  projectId: string;
  queryClient: QueryClient;
}): void {
  queryClient.setQueryData<ProjectResponse[]>(projectsQueryKey(), (current) =>
    current ? current.filter((item) => item.id !== projectId) : current,
  );
  queryClient.setQueryData<SidebarBootstrapResponse>(
    sidebarNavigationQueryKey(),
    (current) =>
      current
        ? {
            ...current,
            projects: current.projects.filter((item) => item.id !== projectId),
          }
        : current,
  );
  invalidateProjectDeleteQueries({ queryClient });
}
