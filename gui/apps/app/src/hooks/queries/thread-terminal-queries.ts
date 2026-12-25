import {
  useMutation,
  useQuery,
  useQueryClient,
  type UseMutationResult,
} from "@tanstack/react-query";
import type {
  CloseTerminalRequest,
  CreateTerminalRequest,
  TerminalListResponse,
  TerminalSession,
  UpdateTerminalRequest,
} from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import {
  applyTerminalSessionClose,
  applyTerminalSessionUpsert,
} from "../cache-owners/terminal-cache-owner";
import { requireEnabledQueryArg, type QueryOptions } from "./query-helpers";
import { terminalsQueryKey, type TerminalQueryScope } from "./query-keys";
import { REALTIME_OWNED_NO_FOCUS_QUERY_POLICY } from "./query-policies";

type CreateBodyWithoutTarget = Omit<CreateTerminalRequest, "target">;
type RenameArgs = UpdateTerminalRequest & { terminalId: string };
type CloseArgs = { mode: CloseTerminalRequest["mode"]; terminalId: string };

const DISABLED_SCOPE: TerminalQueryScope = {
  hostId: "__disabled__",
  kind: "host_path",
};

function adaptMutationVariables<
  TData,
  TError,
  TBaseVars,
  TContext,
  TScopedVars,
>(
  mutation: UseMutationResult<TData, TError, TBaseVars, TContext>,
  mapVars: (input: TScopedVars) => TBaseVars,
) {
  return {
    ...mutation,
    mutate: (
      input: TScopedVars,
      options?: Parameters<typeof mutation.mutate>[1],
    ) => mutation.mutate(mapVars(input), options),
    mutateAsync: (input: TScopedVars) => mutation.mutateAsync(mapVars(input)),
  };
}

export function useTerminals(
  scope: TerminalQueryScope | null | undefined,
  options?: QueryOptions,
) {
  const isEnabled =
    (options?.enabled ?? true) && scope !== null && scope !== undefined;
  return useQuery<TerminalListResponse>({
    ...REALTIME_OWNED_NO_FOCUS_QUERY_POLICY,
    enabled: isEnabled,
    queryFn: ({ signal }) =>
      sdk.terminals.list({
        scope: requireEnabledQueryArg({
          argName: "terminal scope",
          hookName: "useTerminals",
          value: scope,
        }),
        signal,
      }),
    queryKey: terminalsQueryKey(scope ?? DISABLED_SCOPE),
  });
}

export function useThreadTerminals(id: string, options?: QueryOptions) {
  return useTerminals(id ? { kind: "thread", threadId: id } : null, options);
}

export function useEnvironmentTerminals(id: string, options?: QueryOptions) {
  return useTerminals(
    id ? { environmentId: id, kind: "environment" } : null,
    options,
  );
}

export function useCreateTerminal() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: {
      errorMessage: "Failed to start terminal.",
      lifecycleOperation: "open_terminal",
    },
    mutationFn: ({ target, ...body }: CreateTerminalRequest) =>
      sdk.terminals.create({ ...body, scope: target }),
    onSuccess: (session: TerminalSession) => {
      applyTerminalSessionUpsert({ queryClient, session });
    },
  });
}

export function useCreateThreadTerminal() {
  const base = useCreateTerminal();
  return adaptMutationVariables(
    base,
    ({
      threadId,
      ...body
    }: CreateBodyWithoutTarget & { threadId: string }) => ({
      ...body,
      target: { kind: "thread" as const, threadId },
    }),
  );
}

export function useCreateEnvironmentTerminal() {
  const base = useCreateTerminal();
  return adaptMutationVariables(
    base,
    ({
      environmentId,
      ...body
    }: CreateBodyWithoutTarget & { environmentId: string }) => ({
      ...body,
      target: { environmentId, kind: "environment" as const },
    }),
  );
}

export function useRenameTerminal() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { errorMessage: "Failed to rename terminal." },
    mutationFn: ({ terminalId, ...body }: RenameArgs) =>
      sdk.terminals.rename({ ...body, terminalId }),
    onSuccess: (session: TerminalSession) => {
      applyTerminalSessionUpsert({ queryClient, session });
    },
  });
}

export function useRenameThreadTerminal() {
  const base = useRenameTerminal();
  return adaptMutationVariables(
    base,
    ({ threadId: _ignored, ...rest }: RenameArgs & { threadId: string }) =>
      rest,
  );
}

export function useRenameEnvironmentTerminal() {
  const base = useRenameTerminal();
  return adaptMutationVariables(
    base,
    ({
      environmentId: _ignored,
      ...rest
    }: RenameArgs & { environmentId: string }) => rest,
  );
}

export function useCloseTerminal() {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { errorMessage: "Failed to close terminal." },
    mutationFn: ({ mode, terminalId }: CloseArgs) =>
      sdk.terminals.close({ mode, terminalId }),
    onSuccess: (session: TerminalSession, vars) => {
      applyTerminalSessionClose({
        queryClient,
        session,
        terminalId: vars.terminalId,
      });
    },
  });
}

export function useCloseThreadTerminal() {
  const base = useCloseTerminal();
  return adaptMutationVariables(
    base,
    ({ threadId: _ignored, ...rest }: CloseArgs & { threadId: string }) => rest,
  );
}

export function useCloseEnvironmentTerminal() {
  const base = useCloseTerminal();
  return adaptMutationVariables(
    base,
    ({
      environmentId: _ignored,
      ...rest
    }: CloseArgs & { environmentId: string }) => rest,
  );
}
