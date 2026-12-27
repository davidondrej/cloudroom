import {
  useMutation,
  useQueryClient,
  type MutationMeta,
  type QueryClient,
  type UseMutationOptions,
  type UseMutationResult,
} from "@tanstack/react-query";

export interface ScopedMutationConfig<TData, TVariables, TContext = unknown> {
  meta?: MutationMeta;
  mutationFn: (
    variables: TVariables,
    queryClient: QueryClient,
  ) => Promise<TData>;
  mutationKey?: readonly unknown[];
  onError?: (
    error: Error,
    variables: TVariables,
    context: TContext | undefined,
    queryClient: QueryClient,
  ) => unknown;
  onMutate?: (
    variables: TVariables,
    queryClient: QueryClient,
  ) => Promise<TContext> | TContext;
  onSettled?: (
    data: TData | undefined,
    error: Error | null,
    variables: TVariables,
    context: TContext | undefined,
    queryClient: QueryClient,
  ) => unknown;
  onSuccess?: (
    data: TData,
    variables: TVariables,
    context: TContext,
    queryClient: QueryClient,
  ) => unknown;
  retry?: UseMutationOptions<TData, Error, TVariables, TContext>["retry"];
  scope?: UseMutationOptions<TData, Error, TVariables, TContext>["scope"];
}

export function useScopedMutation<TData, TVariables, TContext = unknown>(
  config: ScopedMutationConfig<TData, TVariables, TContext>,
): UseMutationResult<TData, Error, TVariables, TContext> {
  const queryClient = useQueryClient();
  const options: UseMutationOptions<TData, Error, TVariables, TContext> = {
    mutationFn: (variables) => config.mutationFn(variables, queryClient),
  };
  if (config.meta !== undefined) {
    options.meta = config.meta;
  }
  if (config.mutationKey !== undefined) {
    options.mutationKey = config.mutationKey;
  }
  if (config.retry !== undefined) {
    options.retry = config.retry;
  }
  if (config.scope !== undefined) {
    options.scope = config.scope;
  }
  if (config.onMutate !== undefined) {
    const handleMutate = config.onMutate;
    options.onMutate = (variables) => handleMutate(variables, queryClient);
  }
  if (config.onError !== undefined) {
    const handleError = config.onError;
    options.onError = (error, variables, context) =>
      handleError(error, variables, context, queryClient);
  }
  if (config.onSuccess !== undefined) {
    const handleSuccess = config.onSuccess;
    options.onSuccess = (data, variables, context) =>
      handleSuccess(data, variables, context, queryClient);
  }
  if (config.onSettled !== undefined) {
    const handleSettled = config.onSettled;
    options.onSettled = (data, error, variables, context) =>
      handleSettled(data, error, variables, context, queryClient);
  }
  return useMutation(options);
}
