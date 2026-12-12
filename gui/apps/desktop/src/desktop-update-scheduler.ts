import type {
  RoomDesktopInfo,
  RoomDesktopInfoChangeHandler,
  RoomDesktopInfoUnsubscribe,
} from "@cloudroom/desktop-contract";

const DESKTOP_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const DESKTOP_UPDATE_ACTIVE_MIN_INTERVAL_MS = 60 * 1000;

export interface DesktopUpdateService {
  checkAfterActive(): Promise<RoomDesktopInfo | null>;
  checkForUpdates(): Promise<RoomDesktopInfo>;
  getInfo(): RoomDesktopInfo;
  start(): void;
  stop(): void;
  subscribe(listener: RoomDesktopInfoChangeHandler): RoomDesktopInfoUnsubscribe;
}

interface DesktopUpdateScheduler extends DesktopUpdateService {
  updateInfo(nextInfo: RoomDesktopInfo): void;
}

interface CreateDesktopUpdateSchedulerArgs {
  enabled: boolean;
  initialInfo: RoomDesktopInfo;
  now: () => number;
  runCheck(checkedAt: string): Promise<void>;
}

function areDesktopInfoValuesEqual(
  left: RoomDesktopInfo,
  right: RoomDesktopInfo,
): boolean {
  return (
    left.lastCheckedAt === right.lastCheckedAt &&
    left.downloadState === right.downloadState &&
    left.installFailed === right.installFailed &&
    left.installFailureReason === right.installFailureReason &&
    left.latestVersion === right.latestVersion &&
    left.pendingVersion === right.pendingVersion &&
    left.platform === right.platform &&
    left.updateAvailable === right.updateAvailable &&
    left.updateDownloaded === right.updateDownloaded &&
    left.version === right.version
  );
}

export function createDesktopUpdateScheduler(
  args: CreateDesktopUpdateSchedulerArgs,
): DesktopUpdateScheduler {
  let currentInfo = args.initialInfo;
  let inflight: Promise<RoomDesktopInfo> | null = null;
  let intervalHandle: ReturnType<typeof setInterval> | null = null;
  let lastAttemptedAt: number | null = null;
  const listeners = new Set<RoomDesktopInfoChangeHandler>();

  function updateInfo(nextInfo: RoomDesktopInfo): void {
    if (areDesktopInfoValuesEqual(currentInfo, nextInfo)) {
      return;
    }
    currentInfo = nextInfo;
    for (const listener of listeners) {
      listener(currentInfo);
    }
  }

  async function checkForUpdates(): Promise<RoomDesktopInfo> {
    if (!args.enabled) {
      return currentInfo;
    }
    if (inflight !== null) {
      return inflight;
    }

    const requestPromise = (async () => {
      lastAttemptedAt = args.now();
      await args.runCheck(new Date(lastAttemptedAt).toISOString());
      return currentInfo;
    })();

    inflight = requestPromise;
    try {
      return await requestPromise;
    } finally {
      if (inflight === requestPromise) {
        inflight = null;
      }
    }
  }

  return {
    async checkAfterActive(): Promise<RoomDesktopInfo | null> {
      if (!args.enabled) {
        return null;
      }
      const currentTime = args.now();
      if (
        lastAttemptedAt !== null &&
        currentTime - lastAttemptedAt < DESKTOP_UPDATE_ACTIVE_MIN_INTERVAL_MS
      ) {
        return currentInfo;
      }
      return checkForUpdates();
    },
    checkForUpdates,
    getInfo(): RoomDesktopInfo {
      return currentInfo;
    },
    start(): void {
      if (!args.enabled || intervalHandle !== null) {
        return;
      }
      void checkForUpdates();
      intervalHandle = setInterval(() => {
        void checkForUpdates();
      }, DESKTOP_UPDATE_CHECK_INTERVAL_MS);
    },
    stop(): void {
      if (intervalHandle === null) {
        return;
      }
      clearInterval(intervalHandle);
      intervalHandle = null;
    },
    subscribe(listener: RoomDesktopInfoChangeHandler): RoomDesktopInfoUnsubscribe {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateInfo,
  };
}
