import { Component, type ErrorInfo, type ReactNode } from "react";
import { FixPrompt } from "@/components/ui/fix-prompt";
import { isPhoneRelay, macIsOff } from "@/cloud/cloud-mode";
import { crashFixPrompt, phoneCrashFixPrompt } from "@/lib/fix-prompts";

const MISSING_CODE =
  /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS/i;
const CHUNK_RELOAD_KEY = "cloudroom:chunk-reload";

// A page left open across an app update asks for old chunk names that no
// longer exist. Reload to pick up the new build. The preload handler in
// main.tsx and this boundary share one limit, at most once per minute, so a
// truly missing file can't cause a reload loop.
export function reloadForMissingCode(): void {
  try {
    const lastReload = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY));
    if (Date.now() - lastReload < 60_000) return;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return; // No storage (private mode): no limit, so no auto-reload.
  }
  window.location.reload();
}

interface AppErrorBoundaryProps {
  children: ReactNode;
}

interface AppErrorBoundaryState {
  error: Error | null;
}

export class AppErrorBoundary extends Component<
  AppErrorBoundaryProps,
  AppErrorBoundaryState
> {
  override state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): AppErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Cloudroom] the app crashed", error, info.componentStack);
    if (error instanceof Error && MISSING_CODE.test(error.message)) {
      reloadForMissingCode();
    }
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    if (MISSING_CODE.test(error.message)) {
      return (
        <div className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground">
          <div className="w-full max-w-md rounded-lg border border-border bg-card p-6">
            <h1 className="text-base font-medium">
              Couldn&apos;t load this screen
            </h1>
            <p className="mt-2 text-sm text-muted-foreground">
              The app updated or your connection dropped. Reload to get the
              latest version.
            </p>
            <button
              type="button"
              className="mt-4 w-full cursor-pointer rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground"
              onClick={() => window.location.reload()}
            >
              Reload Cloudroom
            </button>
            <button
              type="button"
              className="mt-2 w-full cursor-pointer rounded-md border border-border px-3 py-2 text-sm text-foreground"
              onClick={() => {
                // Reload at "/" instead of navigating there: the desktop
                // window's guard sends any other navigation to the browser.
                window.history.replaceState(null, "", "/");
                window.location.reload();
              }}
            >
              Back to threads
            </button>
          </div>
        </div>
      );
    }
    const prompt = isPhoneRelay()
      ? phoneCrashFixPrompt(
          error.message,
          window.location.hostname,
          window.location.pathname,
          macIsOff(),
        )
      : crashFixPrompt(error.message);
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground">
        <div className="w-full max-w-md rounded-lg border border-border bg-card p-6">
          <h1 className="text-base font-medium">
            Cloudroom hit an error and stopped
          </h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Reloading is safe. Your threads and drafts are kept.
          </p>
          <details className="mt-4">
            <summary className="cursor-pointer text-sm text-muted-foreground">
              Error details
            </summary>
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border p-3 text-xs">
              {error.stack ?? error.message}
            </pre>
          </details>
          <button
            type="button"
            className="mt-4 w-full cursor-pointer rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground"
            onClick={() => window.location.reload()}
          >
            Reload Cloudroom
          </button>
          <div className="mt-3 flex justify-center">
            <FixPrompt prompt={prompt} />
          </div>
        </div>
      </div>
    );
  }
}
