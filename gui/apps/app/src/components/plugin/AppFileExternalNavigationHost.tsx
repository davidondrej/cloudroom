import {
  lazy,
  Suspense,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk";
import { AppNavigationHostProvider } from "@/lib/app-navigation-host";

const PENDING_INTENT_LIMIT = 32;

const DeferredExternalFileDispatcher = lazy(() =>
  import("./AppFileExternalNavigationDispatcher").then((mod) => ({
    default: mod.AppFileExternalNavigationDispatcher,
  })),
);

interface QueuedExternalFileIntent {
  readonly ticket: number;
  readonly intent: ExperimentalFileOpenOptions;
}

export function AppFileExternalNavigationHost({
  children,
}: {
  children: ReactNode;
}) {
  const [pending, setPending] = useState<QueuedExternalFileIntent[]>([]);
  const pendingRef = useRef(pending);
  const ticketCounterRef = useRef(0);

  const commitQueue = useCallback((updated: QueuedExternalFileIntent[]) => {
    pendingRef.current = updated;
    setPending(updated);
  }, []);

  const openFileExternally = useCallback(
    (intent: ExperimentalFileOpenOptions): boolean => {
      if (pendingRef.current.length >= PENDING_INTENT_LIMIT) {
        return false;
      }
      const ticket = ticketCounterRef.current;
      ticketCounterRef.current += 1;
      commitQueue([...pendingRef.current, { ticket, intent }]);
      return true;
    },
    [commitQueue],
  );

  const popHead = useCallback(() => {
    commitQueue(pendingRef.current.slice(1));
  }, [commitQueue]);

  const capabilities = useMemo(
    () => ({ openFileExternally }),
    [openFileExternally],
  );

  const head = pending[0] ?? null;

  return (
    <AppNavigationHostProvider capabilities={capabilities}>
      {children}
      {head ? (
        <Suspense fallback={null}>
          <DeferredExternalFileDispatcher
            key={head.ticket}
            intent={head.intent}
            onSettled={popHead}
          />
        </Suspense>
      ) : null}
    </AppNavigationHostProvider>
  );
}
