import { Component, type ErrorInfo, type ReactNode } from "react";
import { Pill } from "@cloudroom/shared-ui/pill";
import { useRouteAnchorDelegate } from "@/components/ui/app-route-anchor";
import { useSlowRenderSpan } from "@/lib/perf";
import { usePluginCss } from "@/lib/plugins/styles";
import {
  PluginContext,
  PluginSlotOwnershipContext,
  type PluginSlotOwnershipRegistry,
} from "./plugin-context";

/**
 * Tracks crashed plugin slots for the current session and tears down
 * any side effects registered against a crashing slot instance.
 */
function createSlotCrashBook() {
  const crashedKeys = new Map<string, string | undefined>();
  const cleanupsByKey = new Map<string, Map<symbol, () => void>>();

  return {
    isCrashed: (key: string, retryKey: string | undefined): boolean =>
      crashedKeys.has(key) && crashedKeys.get(key) === retryKey,

    bindCleanup(key: string, token: symbol, teardown: () => void): void {
      const bucket = cleanupsByKey.get(key) ?? new Map<symbol, () => void>();
      if (!cleanupsByKey.has(key)) cleanupsByKey.set(key, bucket);
      bucket.set(token, teardown);
    },

    unbindCleanup(key: string, token: symbol): void {
      const bucket = cleanupsByKey.get(key);
      if (!bucket) return;
      bucket.delete(token);
      if (bucket.size === 0) cleanupsByKey.delete(key);
    },

    tripCrash(key: string, retryKey: string | undefined): void {
      const bucket = cleanupsByKey.get(key);
      cleanupsByKey.delete(key);
      crashedKeys.set(key, retryKey);
      if (!bucket) return;
      for (const teardown of bucket.values()) {
        teardown();
      }
    },

    clearForPlugin(pluginId: string): void {
      const prefix = `${pluginId}/`;
      for (const key of [...crashedKeys.keys()]) {
        if (key.startsWith(prefix)) crashedKeys.delete(key);
      }
    },

    clearAll(): void {
      crashedKeys.clear();
    },
  };
}

const slotCrashBook = createSlotCrashBook();

export function resetCrashedPluginSlots(pluginId: string): void {
  slotCrashBook.clearForPlugin(pluginId);
}

export function resetAllCrashedPluginSlotsForTest(): void {
  slotCrashBook.clearAll();
}

interface CrashGuardProps {
  children: ReactNode;
  fallback?: ReactNode;
  onCrash?: (pluginId: string) => void;
  pluginId: string;
  /** A crashed slot gets another try when this changes. */
  retryKey?: string;
  slotKey: string;
}

interface CrashGuardState {
  retryKey: string | undefined;
  tripped: boolean;
}

class SlotCrashGuard extends Component<CrashGuardProps, CrashGuardState> {
  private readonly ownedCleanups = new Map<symbol, () => void>();

  private readonly ownership: PluginSlotOwnershipRegistry = {
    register: (token, teardown) => {
      this.ownedCleanups.set(token, teardown);
      slotCrashBook.bindCleanup(this.props.slotKey, token, teardown);
    },
    unregister: (token) => {
      this.ownedCleanups.delete(token);
      slotCrashBook.unbindCleanup(this.props.slotKey, token);
    },
  };

  override state: CrashGuardState = {
    retryKey: this.props.retryKey,
    tripped: slotCrashBook.isCrashed(this.props.slotKey, this.props.retryKey),
  };

  static getDerivedStateFromError(): Partial<CrashGuardState> {
    return { tripped: true };
  }

  static getDerivedStateFromProps(
    { retryKey }: CrashGuardProps,
    state: CrashGuardState,
  ): CrashGuardState | null {
    return retryKey === state.retryKey ? null : { retryKey, tripped: false };
  }

  override componentDidCatch(err: Error, info: ErrorInfo): void {
    const { onCrash, pluginId, retryKey, slotKey } = this.props;
    this.ownedCleanups.clear();
    slotCrashBook.tripCrash(slotKey, retryKey);
    console.warn(
      `[plugin:${pluginId}] slot "${slotKey}" crashed and is disabled for this session: ${err.message}`,
      info.componentStack,
    );
    if (!onCrash) return;
    try {
      onCrash(pluginId);
    } catch (notifyErr) {
      console.warn(
        `[plugin:${pluginId}] slot crash notifier failed`,
        notifyErr,
      );
    }
  }

  override componentWillUnmount(): void {
    const { slotKey } = this.props;
    const pending = [...this.ownedCleanups.entries()];
    this.ownedCleanups.clear();
    for (const [token, teardown] of pending) {
      slotCrashBook.unbindCleanup(slotKey, token);
      teardown();
    }
  }

  override render(): ReactNode {
    const { children, fallback, pluginId, retryKey, slotKey } = this.props;
    if (this.state.tripped || slotCrashBook.isCrashed(slotKey, retryKey)) {
      return fallback !== undefined ? (
        fallback
      ) : (
        <Pill variant="outline" className="text-muted-foreground">
          plugin {pluginId} crashed
        </Pill>
      );
    }
    return (
      <PluginSlotOwnershipContext.Provider value={this.ownership}>
        {children}
      </PluginSlotOwnershipContext.Provider>
    );
  }
}

export function PluginSlotMount({
  pluginId,
  slotKind,
  slotId,
  children,
  crashFallback,
  instanceId,
  onCrash,
  retryKey,
}: {
  pluginId: string;
  slotKind: string;
  slotId: string;
  children: ReactNode;
  crashFallback?: ReactNode;
  instanceId?: string;
  onCrash?: (pluginId: string) => void;
  retryKey?: string;
}) {
  useSlowRenderSpan(pluginId === "terminal" ? "terminal" : "plugin");
  usePluginCss(pluginId);
  const handleAnchorClick = useRouteAnchorDelegate();
  const slotKey =
    instanceId === undefined
      ? `${pluginId}/${slotKind}/${slotId}`
      : `${pluginId}/${slotKind}/${slotId}/${instanceId}`;

  return (
    <PluginContext.Provider value={pluginId}>
      <SlotCrashGuard
        pluginId={pluginId}
        retryKey={retryKey}
        slotKey={slotKey}
        fallback={crashFallback}
        onCrash={onCrash}
      >
        <div
          className="contents"
          data-room-plugin-root=""
          data-room-plugin={pluginId}
          // Compat: third-party BB plugins scope their CSS to [data-bb-plugin*].
          data-bb-plugin-root=""
          data-bb-plugin={pluginId}
          onClick={handleAnchorClick}
        >
          {children}
        </div>
      </SlotCrashGuard>
    </PluginContext.Provider>
  );
}
