import { useEffect, useMemo, type ReactNode } from "react";
import { WorkerPoolContextProvider } from "@pierre/diffs/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Provider as JotaiProvider, createStore } from "jotai";
import { MemoryRouter } from "react-router";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { AppToaster } from "../src/components/AppToaster";
import { RouteNavigationProvider } from "../src/components/ui/app-route-anchor";
import { setPreferredTheme } from "../src/hooks/useTheme";
import {
  createDiffWorker,
  getDiffWorkerPoolSize,
} from "../src/lib/diff-worker-pool";
import { createAppQueryClient } from "../src/lib/query-client";
import "./ladle.css";

function syncThemeQueryParam(): void {
  if (typeof window === "undefined") return;
  const query = new URLSearchParams(window.location.search);
  if (query.has("theme")) return;
  const saved = window.localStorage.getItem("room.theme");
  if (saved !== "light" && saved !== "dark") return;
  query.set("theme", saved);
  window.history.replaceState(
    null,
    "",
    `${window.location.pathname}?${query}${window.location.hash}`,
  );
}

syncThemeQueryParam();

export function Provider({
  theme,
  children,
}: {
  theme: "light" | "dark";
  children: ReactNode;
}) {
  useEffect(() => {
    setPreferredTheme(theme);
  }, [theme]);

  const jotaiStore = useMemo(() => createStore(), []);
  const client = useMemo(
    () =>
      createAppQueryClient({
        showMutationErrorToasts: false,
        defaultOptions: {
          mutations: { retry: false },
          queries: { gcTime: Infinity, retry: false },
        },
      }),
    [],
  );

  return (
    <MemoryRouter initialEntries={["/"]}>
      <RouteNavigationProvider>
        <JotaiProvider store={jotaiStore}>
          <QueryClientProvider client={client}>
            <WorkerPoolContextProvider
              poolOptions={{
                workerFactory: createDiffWorker,
                poolSize: getDiffWorkerPoolSize(),
              }}
              highlighterOptions={{}}
            >
              <TooltipProvider delayDuration={300} disableHoverableContent>
                <div className="min-h-screen text-foreground">
                  {children}
                  <AppToaster />
                </div>
              </TooltipProvider>
            </WorkerPoolContextProvider>
          </QueryClientProvider>
        </JotaiProvider>
      </RouteNavigationProvider>
    </MemoryRouter>
  );
}
