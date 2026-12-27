import { COMPUTER } from "@cloudroom/domain";
import { useCallback } from "react";
import { useSetAtom } from "jotai";
import {
  localHostDaemonAccessStateAtom,
  localHostDaemonHostIdAtom,
  localHostDaemonReachableAtom,
  localHostIdAtom,
  localHostStatusAtom,
  requestLocalHostDaemonAccessAtom,
} from "@/lib/settings/system-config";
import { useAsyncAtomValue } from "@/lib/settings/async-atom";

export function useHostDaemon() {
  const localHostDaemonReachable = useAsyncAtomValue(
    localHostDaemonReachableAtom,
    false,
  );
  const localDaemonHostId = useAsyncAtomValue(localHostDaemonHostIdAtom, null);
  const localHostStatus = useAsyncAtomValue(localHostStatusAtom, null);
  const localHostId = useAsyncAtomValue(localHostIdAtom, null);

  const hasDaemon = localHostDaemonReachable;
  const supportsNativeFolderPicker =
    localHostStatus?.supportsNativeFolderPicker ?? false;
  const platform = localHostStatus?.platform ?? null;

  const isLocalDaemonHost = useCallback(
    (hostId: string | null | undefined) => {
      if (!localDaemonHostId || !hostId) return false;
      return hostId === localDaemonHostId;
    },
    [localDaemonHostId],
  );

  return {
    localDaemonHostId,
    localHostId,
    hasDaemon,
    supportsNativeFolderPicker,
    platform,
    isLocalDaemonHost,
  };
}

export function useThisComputer(): string {
  const status = useAsyncAtomValue(localHostStatusAtom, null);
  return status?.platform === "win32" ? "this PC" : `this ${COMPUTER}`;
}

// The app that "Open in ..." reveals local paths in: Finder until the platform is known.
export function useFileManagerName(): string {
  const platform = useAsyncAtomValue(localHostStatusAtom, null)?.platform;
  if (platform === "win32") return "File Explorer";
  return platform === "linux" || platform === "wsl" ? "File Manager" : "Finder";
}

export function useLocalHostDaemonAccess() {
  const accessState = useAsyncAtomValue(
    localHostDaemonAccessStateAtom,
    "unavailable",
  );
  const requestAccess = useSetAtom(requestLocalHostDaemonAccessAtom);

  return { accessState, requestAccess };
}
