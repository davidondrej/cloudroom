import { useQuery } from "@tanstack/react-query";
import type { SystemMachineProvider } from "@cloudroom/server-contract";
import { sdk } from "@/lib/net/sdk";
import { systemMachineProvidersQueryKey } from "./query-keys";
import { SERVER_SESSION_QUERY_POLICY } from "./query-policies";

const EMPTY_LIST: readonly SystemMachineProvider[] = Object.freeze([]);

export function useSystemMachineProviders(): {
  providers: readonly SystemMachineProvider[] | undefined;
} {
  const query = useQuery({
    ...SERVER_SESSION_QUERY_POLICY,
    queryFn: () => sdk.hosts.experimental_listProviders(),
    queryKey: systemMachineProvidersQueryKey(),
  });
  return { providers: query.isError ? EMPTY_LIST : query.data };
}
