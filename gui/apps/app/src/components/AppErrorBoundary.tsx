import { Component, Suspense, type ErrorInfo, type ReactNode } from "react";
import { FixPrompt } from "@/components/ui/fix-prompt";
import { isPhoneRelay, macIsOff } from "@/cloud/cloud-mode";
import { crashFixPrompt, phoneCrashFixPrompt } from "@/lib/fix-prompts";
import { recordCrash } from "@/lib/perf";

// A saved module that doesn't fit the build importing it, in WebKit's, Chromium's and Firefox's words. index.html
// has the same rule for errors before React mounts.
const MISMATCHED_CODE =
  /Importing binding name .+ (?:is not found|cannot be resolved)|does(?:n't| not) provide an export named|conflicting star exports|import not found|ambiguous indirect export/i;
const MISSING_CODE =
  /Importing a module script failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Unable to preload CSS/i;
const isMissingCode = (message: string) =>
  MISSING_CODE.test(message) || MISMATCHED_CODE.test(message);
const CHUNK_RELOAD_KEY = "cloudroom:chunk-reload";
const AUTO_RELOAD_DELAY_MS = 600;

// On a mismatch the phone's service worker (public/sw.js) would serve the same saved module again on every load, so
// its saved code goes first: the app's files, plugin bundles and saved page. Not saved answers or the Mac marker.
// Offline, nothing could replace them, so it only reloads. With the Mac off only the app's files come back (from the
// relay), so plugin bundles and the saved page stay until the Mac answers again.
function reloadFresh(message: string): void {
  if (
    !MISMATCHED_CODE.test(message) ||
    navigator.onLine === false ||
    typeof caches === "undefined"
  ) {
    window.location.reload();
    return;
  }
  const macCode = macIsOff()
    ? []
    : [
        caches.delete("cloudroom-plugins"),
        caches.open("cloudroom-shell").then((shell) => shell.delete("/")),
      ];
  void Promise.race([
    Promise.allSettled([
      caches.delete("cloudroom-assets"),
      ...macCode,
      navigator.serviceWorker
        ?.getRegistration()
        .then((worker) => worker?.update()),
    ]),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]).then(() => window.location.reload());
}

// A page left open across an app update asks for old chunk names that no
// longer exist, or a saved chunk doesn't fit the new build. Reload to pick up
// the new build. The preload handler in main.tsx, index.html's boot check and
// this boundary share one limit, at most once per minute, so a truly missing
// file can't cause a reload loop.
export function reloadForMissingCode(message = ""): void {
  try {
    const lastReload = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY));
    if (Date.now() - lastReload < 60_000) return;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    return; // No storage (private mode): no limit, so no auto-reload.
  }
  window.setTimeout(() => reloadFresh(message), AUTO_RELOAD_DELAY_MS);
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
    if (error instanceof Error && isMissingCode(error.message)) {
      reloadForMissingCode(error.message);
    } else {
      recordCrash(error);
    }
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) {
      return this.props.children;
    }
    if (isMissingCode(error.message)) {
      return (
        <div
          data-app-error-boundary="true"
          className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground"
        >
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
              onClick={() => reloadFresh(error.message)}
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
      <div
        data-app-error-boundary="true"
        className="flex h-dvh w-full items-center justify-center bg-background p-6 text-foreground"
      >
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

class OptionalErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: Error): void {
    console.warn("[Cloudroom] optional UI failed to load", error);
  }

  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** Isolates non-essential lazy widgets so a dropped chunk never crashes the whole screen. */
export function OptionalLazy({ children }: { children: ReactNode }) {
  return (
    <OptionalErrorBoundary>
      <Suspense fallback={null}>{children}</Suspense>
    </OptionalErrorBoundary>
  );
}
