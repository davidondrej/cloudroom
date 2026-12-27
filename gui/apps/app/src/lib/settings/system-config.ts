import type { SystemConfigResponse } from "@cloudroom/server-contract";
import { hashKey } from "@tanstack/react-query";
import { atom } from "jotai";
import { markSystemConfigStale } from "@/hooks/cache-owners/system-config-cache-owner";
import { systemConfigQueryKey } from "@/hooks/queries/query-keys";
import { systemConfigQueryOptions } from "@/hooks/queries/system-queries";
import { appQueryClient } from "@/lib/net/app-query";
import {
  fetchHostStatus,
  fetchWorkspaceOpenTargets,
  getBrowserLocalNetworkPermissionQuery,
  resolveLocalHostDaemonAccess,
  resolveLocalHostDaemonProbePorts,
  type HostDaemonStatusSnapshot,
} from "@/lib/net/local-helper";
import { wsManager } from "@/lib/net/socket";
import { getRoomDesktopInfo } from "@/lib/room-desktop";

interface LocalHelper {
  port: number;
  status: HostDaemonStatusSnapshot;
}

const STATUS_RETRY_DELAYS_MS = [1_000, 1_000];

/** What the atoms last got from the config query: null after a failed load. */
let served: SystemConfigResponse | null = null;
let loads = 0;

/** A new object here makes everything below load again. */
const sessionAtom = atom({ accessGranted: false });
sessionAtom.onMount = (setSession) => {
  const queryHash = hashKey(systemConfigQueryKey());
  const reload = () => setSession((session) => ({ ...session }));
  const reloadFresh = () => {
    markSystemConfigStale(appQueryClient);
    reload();
  };
  const unsubscribes = [
    wsManager.onConnected(({ reconnected }) => {
      if (reconnected || (served === null && loads === 0)) reloadFresh();
    }),
    wsManager.onChanged((message) => {
      if (message.entity === "host") {
        const { changes } = message;
        if (
          changes.includes("host-connected") ||
          changes.includes("host-disconnected")
        ) {
          reloadFresh();
        }
      } else if (
        message.entity === "system" &&
        message.changes.includes("config-changed")
      ) {
        reload();
      }
    }),
    // Our own load already delivers its result; only somebody else's new answer needs a reload.
    appQueryClient.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.action.type === "success" &&
        event.query.queryHash === queryHash &&
        loads === 0 &&
        event.query.state.data !== served
      ) {
        reload();
      }
    }),
  ];
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
};

/** Empty when the config can't load: the app still renders, without a local helper. */
const helperPortsAtom = atom(async (get): Promise<readonly number[]> => {
  get(sessionAtom);
  loads += 1;
  try {
    served = await appQueryClient.fetchQuery(systemConfigQueryOptions());
  } catch {
    served = null;
  } finally {
    loads -= 1;
  }
  return served?.localHelperPorts ?? [];
});

export const localHostDaemonAccessStateAtom = atom(async (get) => {
  const { accessGranted } = get(sessionAtom);
  return resolveLocalHostDaemonAccess({
    configuredPorts: await get(helperPortsAtom),
    hostname: typeof window === "undefined" ? null : window.location.hostname,
    isDesktop: getRoomDesktopInfo() !== null,
    permissions: getBrowserLocalNetworkPermissionQuery(),
    sessionAccessGranted: accessGranted,
  });
});

function servesThisPage({ status }: LocalHelper): boolean {
  try {
    return new URL(status.serverUrl).origin === window.location.origin;
  } catch {
    return false;
  }
}

/** Asks all ports at once. Several apps can run side by side, so the one behind this page wins. */
async function findHelper(
  ports: readonly number[],
): Promise<LocalHelper | null> {
  const answers = await Promise.all(
    ports.map(async (port) => ({ port, status: await fetchHostStatus(port) })),
  );
  const helpers = answers.flatMap(({ port, status }) =>
    status ? [{ port, status }] : [],
  );
  return helpers.find(servesThisPage) ?? helpers[0] ?? null;
}

const localHelperAtom = atom(async (get, { signal }) => {
  const ports = resolveLocalHostDaemonProbePorts(
    await get(helperPortsAtom),
    await get(localHostDaemonAccessStateAtom),
  );
  if (ports.length === 0) return null;
  let helper = await findHelper(ports);
  for (const delay of STATUS_RETRY_DELAYS_MS) {
    if (helper || signal.aborted) break;
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (!signal.aborted) helper = await findHelper(ports);
  }
  return helper;
});

/** The user clicked, so ask now: the browser may show its permission prompt. */
export const requestLocalHostDaemonAccessAtom = atom(
  null,
  async (get, set): Promise<boolean> => {
    const found = (await findHelper(await get(helperPortsAtom))) !== null;
    set(sessionAtom, ({ accessGranted }) => ({
      accessGranted: accessGranted || found,
    }));
    return found;
  },
);

export const localHostStatusAtom = atom(
  async (get) => (await get(localHelperAtom))?.status ?? null,
);
export const localHostDaemonReachableAtom = atom(
  async (get) => (await get(localHelperAtom)) !== null,
);
export const localHostDaemonHostIdAtom = atom(
  async (get) => (await get(localHostStatusAtom))?.hostId ?? null,
);
/** Only while the helper is connected to its server. */
export const localHostIdAtom = atom(async (get) => {
  const status = await get(localHostStatusAtom);
  return status?.connected ? status.hostId : null;
});
export const hostDaemonPortAtom = atom(
  async (get) => (await get(localHelperAtom))?.port ?? null,
);
export const localWorkspaceOpenTargetsAtom = atom(async (get) => {
  const helper = await get(localHelperAtom);
  return helper ? fetchWorkspaceOpenTargets(helper.port) : [];
});
