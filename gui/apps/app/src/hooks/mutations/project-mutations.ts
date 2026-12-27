import type {
  CreateProjectRequest,
  CreateProjectSourceRequest,
  ReorderProjectRequest,
  UpdateProjectRequest,
  UploadedPromptAttachment,
} from "@cloudroom/server-contract";
import { registerLocalAttachmentPreview } from "@/lib/composer/image-previews";
import { recordUploadedAttachmentSize } from "@/lib/autosave-uploads";
import { sdk } from "@/lib/net/sdk";
import {
  invalidateProjectListQueries,
  invalidateProjectSourceQueries,
  invalidateProjectUpdateQueries,
} from "../cache-owners/mutation-cache-effects";
import {
  applyProjectCreateResult,
  applyProjectDeleteResult,
} from "../cache-owners/project-cache-owner";
import { useScopedMutation } from "./mutation-helpers";

interface ProjectIdInput {
  projectId: string;
}

interface LocalSourceAddInput extends ProjectIdInput {
  hostId: string;
  path: string;
}

interface ProjectSourceAddInput extends ProjectIdInput {
  request: CreateProjectSourceRequest;
}

interface LocalSourceUpdateInput extends ProjectIdInput {
  path: string;
  sourceId: string;
}

interface LocalSourceDeleteInput extends ProjectIdInput {
  sourceId: string;
}

interface ProjectPatchInput extends UpdateProjectRequest {
  id: string;
}

interface ProjectReorderInput extends ReorderProjectRequest {
  id: string;
}

interface ProjectHiddenInput extends ProjectIdInput {
  hidden: boolean;
}

interface AttachmentUploadInput extends ProjectIdInput {
  file: File;
}

function useProjectSourceMutation<TData, TVariables extends ProjectIdInput>(
  meta: { errorMessage?: string; showErrorToast?: boolean },
  mutationFn: (variables: TVariables) => Promise<TData>,
) {
  return useScopedMutation<TData, TVariables>({
    meta,
    mutationFn: (variables) => mutationFn(variables),
    onSuccess: (_data, variables, _context, queryClient) => {
      invalidateProjectSourceQueries({
        projectId: variables.projectId,
        queryClient,
      });
    },
  });
}

export function useCreateProject() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to create project." },
    mutationFn: (payload: CreateProjectRequest) => sdk.projects.create(payload),
    onSuccess: (project, _variables, _context, queryClient) => {
      applyProjectCreateResult({ project, queryClient });
      invalidateProjectListQueries({ queryClient });
    },
  });
}

export function useUpdateProject() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to update project." },
    mutationFn: ({ id, ...fields }: ProjectPatchInput) =>
      sdk.projects.update({ projectId: id, ...fields }),
    onSuccess: (_data, variables, _context, queryClient) => {
      invalidateProjectUpdateQueries({ projectId: variables.id, queryClient });
    },
  });
}

export function useReorderProject() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to reorder project." },
    mutationFn: ({ id, ...order }: ProjectReorderInput) =>
      sdk.projects.reorder({ projectId: id, ...order }),
    onSuccess: (_data, _variables, _context, queryClient) => {
      invalidateProjectListQueries({ queryClient });
    },
  });
}

export function useSetProjectHidden() {
  return useScopedMutation({
    meta: { errorMessage: "Failed to update project." },
    mutationFn: ({ hidden, projectId }: ProjectHiddenInput) =>
      sdk.projects.update({ hidden, projectId }),
    onSuccess: (_data, { hidden, projectId }, _context, queryClient) => {
      if (hidden) {
        applyProjectDeleteResult({ projectId, queryClient });
      } else {
        invalidateProjectUpdateQueries({ projectId, queryClient });
      }
    },
  });
}

export function useDeleteProject() {
  return useScopedMutation<void, string>({
    meta: { errorMessage: "Failed to delete project." },
    mutationFn: async (projectId) => {
      await sdk.projects.delete({ projectId });
    },
    onSuccess: (_data, projectId, _context, queryClient) => {
      applyProjectDeleteResult({ projectId, queryClient });
    },
  });
}

export function useAddLocalProjectSource() {
  return useProjectSourceMutation(
    { errorMessage: "Failed to add local source." },
    ({ hostId, path, projectId }: LocalSourceAddInput) =>
      sdk.projects.sources.add({
        hostId,
        path,
        projectId,
        type: "local_path",
      }),
  );
}

export function useAddProjectSource() {
  return useProjectSourceMutation(
    { showErrorToast: false },
    ({ projectId, request }: ProjectSourceAddInput) =>
      sdk.projects.sources.add({ projectId, ...request }),
  );
}

export function useUpdateLocalProjectSource() {
  return useProjectSourceMutation(
    { errorMessage: "Failed to update local source." },
    ({ path, projectId, sourceId }: LocalSourceUpdateInput) =>
      sdk.projects.sources.update({
        path,
        projectId,
        sourceId,
        type: "local_path",
      }),
  );
}

export function useDeleteLocalProjectSource() {
  return useProjectSourceMutation<void, LocalSourceDeleteInput>(
    { errorMessage: "Failed to remove source." },
    async ({ projectId, sourceId }) => {
      await sdk.projects.sources.delete({ projectId, sourceId });
    },
  );
}

export function useUploadPromptAttachment() {
  return useScopedMutation<UploadedPromptAttachment, AttachmentUploadInput>({
    meta: {
      errorMessage: "Failed to upload attachment.",
      showErrorToast: false,
    },
    mutationFn: async ({ file, projectId }) => {
      const uploaded = await sdk.projects.attachments.upload({
        clientFile: file,
        projectId,
      });
      registerLocalAttachmentPreview(uploaded.path, file);
      recordUploadedAttachmentSize(uploaded.path, file.size);
      return uploaded;
    },
    retry: false,
  });
}
