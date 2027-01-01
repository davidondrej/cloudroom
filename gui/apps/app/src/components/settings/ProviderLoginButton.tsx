import { useEffect, useId, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PiSetupEvent, SystemProviderState, TerminalSession } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { PersistentResponsiveDrawerShell } from "@cloudroom/shared-ui/responsive-overlay";
import { AntigravityLoginPlace } from "@/components/AntigravityCloudLogin";
import { refreshLoginModels, reportPiSetup } from "@/components/pickers/ModelUnavailable";
import { appToast } from "@/components/ui/app-toast";
import { ThreadTerminalView } from "@/components/thread/terminal/ThreadTerminalView";
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
} from "@/components/thread/terminal/useThreadTerminalController";
import { COMPUTER } from "@cloudroom/domain/computer-name";
import { useSystemConfig } from "@/hooks/queries/system-queries";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import { sdk } from "@/lib/net/sdk";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";

// A login that just ended may be new: copy it to Cloud now, not at this computer's
// next wake (#1708). An older server answers 404, which changes nothing.
function copyLoginsToCloud(): void {
  void fetchWithAppSurface("/api/v1/cloudroom/mac/logins", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  }).catch(() => undefined);
}

function closeTerminal(terminalId: string | null): void {
  if (terminalId === null) return;
  void sdk.terminals
    .close({ terminalId, mode: "force" })
    .catch(() => undefined);
}

// Antigravity on this computer signs in with the same paste-the-code field as Cloud and added accounts, through the
// Accounts plugin, never a terminal. Another machine keeps the terminal.
const ANTIGRAVITY_PROVIDER_ID = "acp-antigravity";
const PI_LOGIN_TOAST = "pi-login";
// Logins that end by themselves once signed in, so closing one that still runs stops it early (#3475). Pi, `dsh web`,
// an older Claude's `claude /login` and the rest stay open after signing in, or aren't known to end.
const ENDS_ITSELF: Record<string, string> = {
  "acp-antigravity": " acp --login",
  "claude-code": " auth login",
  codex: " login",
  "acp-cursor": " login",
  "acp-grok": " login",
};

type LoginOutcome = PiSetupEvent["outcome"];
type LoginOption = NonNullable<SystemProviderState["loginOptions"]>[number];
export type LoginRefresh = (silent?: boolean) => void | Promise<LoginOutcome>;

const piErrors: Partial<Record<LoginOutcome, string>> = {
  missing_executable: "Install Pi on this machine to continue.",
  unsupported_version: "Update Pi before signing in.",
  host_unavailable: "Reconnect this machine and try again.",
  timeout: "Checking Pi’s models timed out. Try again.",
  empty: "Pi found no available models. Check your provider and try again.",
  auth_required: "Pi still needs a provider login.",
  exit_failed: "Pi exited before sign-in finished. Try again.",
};

/** Runs a provider's login command in a terminal drawer. `start` can be called from any trigger. */
export function useProviderLogin(hostId: string | null, onDone: LoginRefresh) {
  const titleId = useId();
  const [session, setSession] = useState<TerminalSession | null>(null);
  const [{ displayName, isPi, endsItself }, setProvider] = useState({
    displayName: "",
    isPi: false,
    endsItself: false,
  });
  const [chooser, setChooser] = useState<{
    options: LoginOption[];
    select: (option?: LoginOption) => void;
  } | null>(null);
  const [direct, setDirect] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [checkingPi, setCheckingPi] = useState(false);
  const [antigravity, setAntigravity] = useState(false);
  const primaryHostId = useSystemConfig().data?.primaryHostId ?? null;
  const terminalId = useRef<string | null>(null);
  // Each start, close, and unmount ends the attempt before it: a terminal
  // that opens after that is closed, never shown.
  const attempt = useRef<{
    providerId: string;
    checking?: boolean;
    endsItself?: boolean;
  } | null>(null);
  function finish(outcome: LoginOutcome | Promise<LoginOutcome> | void, failedExit = false) {
    const current = attempt.current;
    attempt.current = null;
    if (current?.providerId !== "pi" || current.checking) return;
    if (typeof outcome === "string") return reportPiSetup("login", outcome);
    // Keep the result tied to this drawer if another login starts while models reload.
    current.checking = true;
    attempt.current = current;
    setCheckingPi(true);
    void Promise.resolve(outcome).catch(() => "check_failed" as const).then((checked) => {
      const result = failedExit && (checked === "empty" || checked === "auth_required")
        ? "exit_failed" : checked ?? "check_failed";
      reportPiSetup("login", result);
      if (attempt.current !== current) return;
      attempt.current = null;
      setCheckingPi(false);
      if (result === "ready") appToast.success("Pi is ready", { id: PI_LOGIN_TOAST });
      else appToast.error(piErrors[result] ?? "Couldn’t check Pi’s models. Try again.", { id: PI_LOGIN_TOAST });
    });
  }
  useEffect(
    () => () => {
      finish("cancelled");
      closeTerminal(terminalId.current);
    },
    [],
  );

  const start = (providerId: string, command: string, name: string, onHost = hostId, options?: LoginOption[]) => {
    if (onHost === null) {
      if (providerId === "pi") reportPiSetup("login", "host_unavailable");
      appToast.error(`Couldn't find the machine to log in to ${name}. Try again in a moment.`);
      return;
    }
    finish("cancelled");
    setCheckingPi(false);
    if (providerId === "pi") {
      appToast.dismiss(PI_LOGIN_TOAST);
      reportPiSetup("login", "started");
    }
    const ending = ENDS_ITSELF[providerId];
    const current = {
      providerId,
      endsItself: ending !== undefined && command.endsWith(ending),
    };
    attempt.current = current;
    closeTerminal(terminalId.current);
    terminalId.current = null;
    setSession(null);
    setChooser(null);
    setStarting(false);
    setProvider({
      displayName: name,
      isPi: providerId === "pi",
      endsItself: current.endsItself,
    });
    if (providerId === ANTIGRAVITY_PROVIDER_ID && onHost === primaryHostId) {
      setAntigravity(true);
      return;
    }
    const select = (option?: LoginOption) => {
      if (attempt.current !== current) return;
      setChooser(null);
      setDirect(option?.label);
      setStarting(true);
      sdk.terminals
        .create({
          scope: { kind: "host_path", hostId: onHost, cwd: null },
          cols: DEFAULT_TERMINAL_COLS,
          rows: DEFAULT_TERMINAL_ROWS,
          start: { mode: "command", command: option?.command ?? command },
          title: `Log in to ${name}`,
        })
        .then(
          (created) => {
            if (attempt.current !== current) return closeTerminal(created.id);
            terminalId.current = created.id;
            setSession(created);
            setStarting(false);
          },
          (error: unknown) => {
            if (attempt.current !== current) return;
            finish("start_failed");
            setStarting(false);
            appToast.error(error instanceof Error ? error.message : "Couldn't start the login.");
          },
        );
    };
    if (providerId === "pi" && options?.length) setChooser({ options, select });
    else select();
  };
  const close = (dismissed = false, exited = session?.status === "exited") => {
    if (chooser) {
      setChooser(null);
      finish("cancelled");
      return;
    }
    if (terminalId.current === null) return;
    closeTerminal(terminalId.current);
    terminalId.current = null;
    setSession(null);
    setStarting(false);
    if (attempt.current === null) return;
    if (attempt.current.endsItself && !exited)
      appToast.message(
        `${displayName} sign-in was closed before it finished. If you're still signed out, sign in again and keep this window open until it closes by itself.`,
      );
    copyLoginsToCloud();
    if (isPi && dismissed) {
      finish("cancelled");
      void Promise.resolve(onDone(true)).catch(() => {});
    } else {
      finish(onDone(), session?.status === "exited" && session.exitCode !== 0);
    }
  };

  const autoClosing = endsItself && session?.status !== "exited";
  const drawer = antigravity ? (
    <AntigravityMacSignIn
      onClose={(signedIn) => {
        setAntigravity(false);
        if (signedIn) appToast.success(`Logged in to ${displayName}`);
        onDone();
      }}
    />
  ) : (
    <PersistentResponsiveDrawerShell
      open={chooser !== null || session !== null}
      onOpenChange={(open) => {
        if (!open) close(true);
      }}
      labelledBy={titleId}
      backdropClassName="bg-black/25 backdrop-blur-xs"
      contentClassName="inset-0 m-auto h-fit w-[calc(100%-2rem)] max-w-2xl overflow-y-auto rounded-xl p-6 shadow-2xl data-[state=closed]:invisible [&>[data-persistent-drawer-handle]]:hidden"
    >
      {chooser ? (
        <div className="space-y-4">
          <h2 id={titleId} className="text-lg font-semibold">Choose a provider for Pi</h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {chooser.options.map((option) => (
              <Button key={option.label} variant="outline" onClick={() => chooser.select(option)}>
                {option.label}
              </Button>
            ))}
            <Button variant="outline" onClick={() => chooser.select()}>Other provider</Button>
          </div>
          <Button variant="ghost" className="w-full" onClick={() => close(true)}>Cancel</Button>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="space-y-1">
            <h2 id={titleId} className="text-lg font-semibold">
              {direct ? `Connect ${direct}` : `Log in to ${displayName}`}
            </h2>
            <p className="text-sm text-muted-foreground">
              {isPi && !direct
                ? <>Type <code>/login</code> below, choose a provider, then click Done after signing in.</>
                : direct ? "Follow Pi’s prompts below. Cloudroom will check your models when you finish."
                : autoClosing
                  ? "Follow the steps below. This window closes automatically once you finish signing in."
                  : "Follow the steps below. Your browser may open to finish signing in."}
            </p>
          </div>
          <div className="h-80 overflow-hidden rounded-md border border-border bg-sidebar">
            {session ? (
              <ThreadTerminalView
                autoFocus
                isPanelOpen
                session={session}
                onSessionChange={(next) => {
                  if (next.id !== terminalId.current) return;
                  setSession(next);
                  // The exit arrives twice (session update, then exit message).
                  if (next.status !== "exited" || attempt.current === null) return;
                  if (next.exitCode === 0) {
                    if (!isPi) appToast.success(`Logged in to ${displayName}`);
                    close(false, true);
                    return;
                  }
                  // Keep Pi's Done action alive even after an unsuccessful exit.
                  if (isPi) return;
                  finish("exit_failed");
                  copyLoginsToCloud();
                  onDone();
                }}
              />
            ) : null}
          </div>
          <Button
            variant={autoClosing ? "outline" : "default"}
            className="w-full"
            onClick={() => close()}
          >
            {autoClosing ? "Cancel" : "Done"}
          </Button>
        </div>
      )}
    </PersistentResponsiveDrawerShell>
  );
  return { start, starting, checkingPi, drawer };
}

const accountsRpc = (method: string, input: unknown) => callPluginRpc(fetch, "accounts", method, input);

/** This computer's Antigravity login: open Google, paste the code back. Cloud and added accounts sign in apart. */
function AntigravityMacSignIn({ onClose }: { onClose: (signedIn: boolean) => void }) {
  const titleId = useId();
  const [attempt, setAttempt] = useState<{ sessionId: string; url: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tries, setTries] = useState(0);
  const open = useRef<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const closed = useRef(false);
  useEffect(() => {
    if (attempt) input.current?.focus();
  }, [attempt]);
  useEffect(() => {
    let cancelled = false;
    accountsRpc("antigravity.start", { mac: true }).then(
      (result) => {
        const next = result as { sessionId: string; authorizeUrl: string };
        if (cancelled) {
          void accountsRpc("antigravity.cancel", { sessionId: next.sessionId }).catch(() => {});
          return;
        }
        open.current = next.sessionId;
        setAttempt({ sessionId: next.sessionId, url: next.authorizeUrl });
        openUrlInExternalBrowser(next.authorizeUrl);
      },
      (cause: unknown) => !cancelled && setError(cause instanceof Error ? cause.message : "Sign-in didn't start."),
    );
    return () => {
      cancelled = true;
      if (open.current) void accountsRpc("antigravity.cancel", { sessionId: open.current }).catch(() => {});
      open.current = null;
    };
  }, [tries]);
  const submit = () => {
    if (!attempt || !code.trim() || busy) return;
    setBusy(true);
    setError(null);
    accountsRpc("antigravity.complete", { sessionId: attempt.sessionId, code: code.trim() }).then(
      () => {
        open.current = null;
        if (!closed.current) onClose(true);
      },
      (cause: unknown) => {
        if (closed.current) return;
        const message = cause instanceof Error ? cause.message : "Sign-in failed.";
        // A mistyped code keeps the sign-in open; any other error ends it.
        if (!message.startsWith("Paste the code")) {
          open.current = null;
          setAttempt(null);
        }
        setError(message);
        setBusy(false);
      },
    );
  };
  // Cancel works even while connecting: the effect's cleanup ends the sign-in.
  const cancel = () => {
    closed.current = true;
    onClose(false);
  };
  const again = () => {
    setAttempt(null);
    setCode("");
    setError(null);
    setTries((count) => count + 1);
  };
  return (
    <PersistentResponsiveDrawerShell
      open
      onOpenChange={(next) => {
        if (!next) cancel();
      }}
      labelledBy={titleId}
      backdropClassName="bg-black/25 backdrop-blur-xs"
      contentClassName="inset-0 m-auto h-fit w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-xl p-8 shadow-2xl data-[state=closed]:invisible [&>[data-persistent-drawer-handle]]:hidden"
    >
      <div className="space-y-5">
        <div className="space-y-2">
          <AntigravityLoginPlace cloud={false} />
          <h2 id={titleId} className="text-xl font-semibold">
            Sign in to Antigravity on this {COMPUTER}
          </h2>
          <p className="text-sm text-muted-foreground">
            Sign in with Google in your browser, then paste the code Google shows. This login runs{" "}
            <strong className="font-semibold text-foreground">Local threads only</strong>.{" "}
            <strong className="font-semibold text-foreground">Cloud threads</strong> sign in separately.
          </p>
        </div>
        {error ? (
          <p role="alert" className="text-sm text-destructive-text">
            {error}
          </p>
        ) : null}
        <div className="space-y-3">
          <input
            ref={input}
            autoFocus
            type="password"
            autoComplete="off"
            spellCheck={false}
            aria-label="Google sign-in code"
            placeholder={attempt ? "Paste the Google code" : error ? "Sign-in ended" : "Opening Google sign-in…"}
            value={code}
            disabled={busy || !attempt}
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.stopPropagation();
              submit();
            }}
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
          {attempt || busy ? (
            <Button type="button" className="w-full" disabled={busy || !code.trim()} onClick={submit}>
              {busy ? "Connecting…" : "Connect"}
            </Button>
          ) : error ? (
            <Button type="button" className="w-full" onClick={again}>
              Start sign-in again
            </Button>
          ) : null}
          {attempt ? (
            <Button type="button" variant="outline" className="w-full" onClick={() => openUrlInExternalBrowser(attempt.url)}>
              Open Google
            </Button>
          ) : null}
          <Button type="button" variant="ghost" className="w-full" onClick={cancel}>
            Cancel
          </Button>
        </div>
      </div>
    </PersistentResponsiveDrawerShell>
  );
}

export function ProviderLoginButton({
  className,
  providerId,
  command,
  options,
  displayName,
  hostId,
  onDone,
}: {
  className?: string;
  providerId: string;
  command: string;
  options?: LoginOption[] | undefined;
  displayName: string;
  hostId: string;
  onDone: LoginRefresh;
}) {
  const login = useProviderLogin(hostId, onDone);
  return (
    <>
      <Button
        variant={providerId === "pi" ? "default" : "outline"}
        size="sm"
        className={className}
        aria-label={providerId === "pi" ? "Sign in to Pi" : `Log in to ${displayName}`}
        disabled={login.starting || login.checkingPi}
        onClick={() => login.start(providerId, command, displayName, hostId, options)}
      >
        {login.starting ? "Starting…" : login.checkingPi ? "Checking…" : providerId === "pi" ? "Sign in to Pi" : "Log in"}
      </Button>
      {login.drawer}
    </>
  );
}

/** Plugins ask for a sign-in with `cloudroom:provider-login` (detail: providerId, hostId, onDone), like the
 *  Usage popup's "sign in". It runs that machine's own login command here, the same as the model picker's. */
export const PROVIDER_LOGIN_EVENT = "cloudroom:provider-login";
type ProviderLoginRequest = { providerId: string; hostId: string; onDone?: () => void };

export function ProviderLoginListener() {
  const queryClient = useQueryClient();
  const request = useRef<ProviderLoginRequest | null>(null);
  const login = useProviderLogin(null, () => {
    const done = request.current;
    if (done === null) return;
    const refresh = refreshLoginModels(queryClient, done.providerId, { hostId: done.hostId });
    done.onDone?.();
    return refresh;
  });
  const start = useRef(login.start);
  start.current = login.start;
  useEffect(() => {
    const onRequest = (event: Event) => {
      const next = (event as CustomEvent<ProviderLoginRequest>).detail;
      sdk.system.providerStates({ hostId: next.hostId, providerId: next.providerId }).then(
        ({ providers }) => {
          const state = providers.find((provider) => provider.providerId === next.providerId);
          if (!state?.loginCommand) {
            appToast.error("Couldn't find how to sign in to this agent. Try Settings → Agents.");
            return;
          }
          request.current = next;
          start.current(next.providerId, state.loginCommand, state.displayName, next.hostId, state.loginOptions);
        },
        () => appToast.error("Couldn't start the login. Try again."),
      );
    };
    window.addEventListener(PROVIDER_LOGIN_EVENT, onRequest);
    return () => window.removeEventListener(PROVIDER_LOGIN_EVENT, onRequest);
  }, []);
  return login.drawer;
}
