import { computerName } from "@cloudroom/domain/computer-name";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type TransitionStartFunction,
} from "react";
import {
  definePluginApp,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders as useProviders,
  useRoomNavigate,
  useRealtime,
  useRpc,
  useSdk,
} from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { hideEmail, useStreamerMode, useStreamerModeOffered } from "@cloudroom/shared-ui/lib/streamer-mode";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Switch } from "@cloudroom/shared-ui/switch";
import {
  ACCOUNTS_CHANGED,
  LOCAL,
  MAX_ACCOUNTS,
  USAGE_STALE_MS,
  type AccountView,
  type Provider,
  type accountsRpcContract,
} from "./src/contract.js";

type Rpc = ReturnType<typeof useRpc<typeof accountsRpcContract>>;
// What the rows call the computer Cloudroom runs on, by its own OS.
type Computer = ReturnType<typeof computerName>;

// Agents Cloudroom can Disconnect (ADR 0327). Their last account is removed that way.
const SIGNS_OUT: ReadonlySet<Provider> = new Set(["claude-code", "codex", "acp-cursor"]);

// Claude's OAuth callback returns to localhost on the computer running Cloudroom, so a phone or remote browser can't finish it.
function isRemoteBrowser(): boolean {
  if (typeof window === "undefined") return false;
  if (window.location.protocol === "file:" || !window.location.hostname) return false;
  const host = window.location.hostname.toLowerCase().replace(/^\[|\]$|\.$/gu, "");
  return !(
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(host)
  );
}

// The small buttons in a row: Sign in again, Try again, and a sign-in's own.
const SMALL_BUTTON = "h-6 gap-1 px-2 text-xs [&_[data-icon-root]]:size-3";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// A time span: "5m", "2h 10m", "1d 6h".
function span(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? `${hours}h ${minutes % 60}m`
    : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
const until = (timestamp: number) => span(timestamp - Date.now());

function windowLabel(label: string): string {
  return label
    .replace("Five-hour limit", "5h")
    .replace("Five-hour · ", "5h ")
    .replace("Weekly limit", "7d")
    .replace("Weekly · ", "7d ")
    .replace("Weekly", "7d")
    .replace("Plan usage", "Plan")
    .replace("Plan · ", "Plan ")
    .replace("On-demand spend", "Spend");
}

// One line of an account's limits. `usedPercent` is null for a limit that was not read: it is unknown, not 0%.
type Limit = {
  label: string;
  usedPercent: number | null;
  resetsAt: number | null;
  checkedAt?: number | null;
};

// The line: the limit's name, bar, percent used, and the time until it resets. Greyed when no read confirmed it lately.
// An old bar is a floor until its reset. Past it, or at 0%, nothing is known: it shows "–", not a guessed 0%.
function Meter({ label, usedPercent, resetsAt, checkedAt }: Limit) {
  const used = usedPercent ?? 0;
  const hot = used >= 90;
  const old = checkedAt != null && Date.now() - checkedAt > USAGE_STALE_MS;
  const unknown = usedPercent === null || (old && used === 0 && resetsAt === null);
  return (
    <div
      className={cn("contents", old && "*:opacity-40")}
      title={old ? (checkedAt ? `Last checked ${span(Date.now() - checkedAt)} ago` : "Last known usage") : undefined}
    >
      <span>{windowLabel(label)}</span>
      <span className="h-[3px] overflow-hidden rounded-full bg-foreground/[0.12]">
        <span
          className={cn("block h-full rounded-full", hot ? "bg-warning-text" : "bg-muted-foreground")}
          style={{ width: `${Math.min(100, used)}%` }}
        />
      </span>
      <span
        className={cn("text-right", hot && "text-warning-text")}
        title={usedPercent === null ? "Not read yet" : unknown ? "Not checked lately" : undefined}
      >
        {unknown ? "–" : `${Math.round(used)}%`}
      </span>
      <span
        className="whitespace-nowrap pl-1 text-subtle-foreground/75"
        title={
          resetsAt === null
            ? undefined
            : `Resets ${new Date(resetsAt).toLocaleString(undefined, {
                weekday: "short",
                month: "short",
                day: "numeric",
                hour: "numeric",
                minute: "2-digit",
              })}`
        }
      >
        {resetsAt === null ? null : until(resetsAt)}
      </span>
    </div>
  );
}

function fallbackName(
  account: AccountView,
  index: number,
  computer: Computer,
): string {
  return account.id === LOCAL
    ? `This ${computer.title}`
    : (account.email ?? `Account ${index + 1}`);
}

function AccountRow({
  provider,
  account: loaded,
  limits,
  index,
  computer,
  picking,
  locked,
  onUse,
  onRename,
  onRemove,
  onSignInAgain,
  signingIn,
  children,
  onSignOut,
}: {
  provider: Provider;
  account: AccountView;
  // The limits every row of this agent shows, in order, each as it looks when the account doesn't report it.
  limits: Limit[];
  index: number;
  computer: Computer;
  // This row is being switched to.
  picking: boolean;
  // A switch is running: no row can be picked.
  locked: boolean;
  onUse: () => void;
  onRename: (name: string) => void;
  // Missing: this row can't be removed here.
  onRemove: (() => void) | undefined;
  onSignInAgain?: () => void;
  // A sign-in is already running in this list: Sign in again waits for it.
  signingIn: boolean;
  // This account's own running sign-in. It shows under the row, in place of "Signed out".
  children?: ReactNode;
  // Antigravity's one Google login on this computer.
  onSignOut?: (() => void) | undefined;
}) {
  // The page can stay open past a reset, so a limit or a bar whose reset has passed clears here.
  const now = Date.now();
  const account = {
    ...loaded,
    limitedUntil:
      loaded.limitedUntil !== null && loaded.limitedUntil > now
        ? loaded.limitedUntil
        : null,
    windows: loaded.windows.map((window) =>
      window.resetsAt !== null && window.resetsAt <= now
        ? { ...window, usedPercent: 0, resetsAt: null }
        : window,
    ),
  };
  // Every limit gets its own line, with the time until it resets. A limit this account doesn't report shows empty,
  // so every row has the same lines. An account with no usage read shows none.
  // "Resets in" alone shows only for a limit that lasts longer than every full bar.
  // A 0% Claude left out was confirmed by the row's latest read, so it greys with the rest.
  const newest = Math.max(...account.windows.map((window) => window.checkedAt ?? -1));
  const shown: Limit[] =
    account.windows.length === 0
      ? []
      : limits.map(
          (empty) =>
            account.windows.find((window) => window.label === empty.label) ??
            (empty.usedPercent === 0 && newest >= 0 ? { ...empty, checkedAt: newest } : empty),
        );
  // How long ago this row's bars were last read, once that's too long; 0 for bars saved before reads were timed.
  const checkedAgo = newest >= 0 && now - newest > USAGE_STALE_MS ? (newest ? now - newest : 0) : null;
  const full = shown.some(
    (window) =>
      Math.round(window.usedPercent ?? 0) >= 100 &&
      window.resetsAt !== null &&
      window.resetsAt >= (account.limitedUntil ?? 0) - 60_000,
  );
  const [editing, setEditing] = useState(false);
  const [privacy] = useStreamerMode();
  const local = account.id === LOCAL;
  // A name belongs to a login, so "This Mac" needs one to be named.
  const renamable = !local || account.email !== null;
  // Only Claude reads this computer's login directly from `~/.claude.json`; Cursor offline and Codex API-key logins can have no email.
  const localSignedOut = local && provider === "claude-code" && account.email === null;
  // Streamer mode hides emails. A name the user wrote stays.
  const real = account.name ?? fallbackName(account, index, computer);
  const fallback = hideEmail(fallbackName(account, index, computer), privacy);
  const name = hideEmail(real, privacy);
  const detail = [
    real === account.email ? null : hideEmail(account.email ?? "", privacy),
    localSignedOut ? "Not signed in" : null,
    account.plan,
    local && account.name ? fallback : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const pickable = !account.inUse && !locked && !editing;
  // During a switch the highlight is already on the picked row, so the old row drops its mark.
  const marked = account.inUse && !locked;
  // The whole row picks the account. The name field, links, buttons, and the ⋯ menu keep their own clicks.
  // A click that only closes the name field must not switch accounts too.
  const closing = useRef(false);
  const pick = (event: MouseEvent) => {
    const control = (event.target as Element).closest("button, input, [role=menu]");
    const closed = closing.current;
    closing.current = false;
    if (
      pickable &&
      !closed &&
      (control === null || control.getAttribute("role") === "radio")
    )
      onUse();
  };
  return (
    <div
      onMouseDown={() => {
        closing.current = editing;
      }}
      onClick={pick}
      className={cn(
        "group/account flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 pl-3.5 pr-2 text-sm transition-colors duration-200",
        pickable && "cursor-pointer hover:bg-foreground/[0.055]",
      )}
    >
      <button
        type="button"
        role="radio"
        aria-checked={account.inUse}
        aria-busy={picking}
        aria-label={`Use ${name}`}
        className={cn(
          "-m-1.5 grid size-7 shrink-0 place-items-center rounded-full",
          !pickable && "cursor-default",
        )}
      >
        {picking ? (
          <Icon name="Spinner" className="size-4 animate-spin text-foreground" />
        ) : (
          <span
            className={cn(
              "grid size-4 place-items-center rounded-full border-[1.5px] transition-colors duration-200",
              marked ? "border-foreground" : "border-subtle-foreground/60",
              pickable && "group-hover/account:border-foreground",
            )}
          >
            {marked ? (
              <span className="size-2 rounded-full bg-foreground" />
            ) : pickable ? (
              // On hover a faint dot previews the pick.
              <span className="size-1.5 scale-0 rounded-full bg-foreground/35 opacity-0 transition duration-200 ease-out group-hover/account:scale-100 group-hover/account:opacity-100" />
            ) : null}
          </span>
        )}
      </button>
      <div className="min-w-0 flex-1">
        {editing ? (
          <input
            autoFocus
            aria-label="Account name"
            defaultValue={account.name ?? ""}
            placeholder={fallback}
            maxLength={60}
            className="w-full rounded border border-border bg-transparent px-1.5 py-0.5 text-sm text-foreground outline-none focus:border-foreground/50"
            onKeyDown={(event) => {
              if (event.key === "Escape")
                event.currentTarget.value = account.name ?? "";
              if (event.key === "Enter" || event.key === "Escape")
                event.currentTarget.blur();
            }}
            onBlur={(event) => {
              setEditing(false);
              if (event.currentTarget.value.trim() !== (account.name ?? ""))
                onRename(event.currentTarget.value);
            }}
          />
        ) : (
          <div className="flex items-center gap-2 font-medium text-foreground">
            <span className="truncate" title={name}>
              {name}
            </span>
            {marked ? (
              <span className="shrink-0 rounded bg-foreground/10 px-1.5 text-xs font-semibold leading-4">
                In use
              </span>
            ) : null}
            {checkedAgo !== null ? (
              <span
                className="flex shrink-0 items-center gap-1 rounded bg-foreground/10 px-1.5 text-xs font-medium leading-4 text-subtle-foreground"
                title={checkedAgo ? `Usage last checked ${span(checkedAgo)} ago` : "Last known usage"}
              >
                <Icon name="Clock" className="size-3" />
                {checkedAgo ? `${span(checkedAgo).split(" ")[0]} ago` : "Not recent"}
              </span>
            ) : null}
          </div>
        )}
        {detail ? (
          <div className="truncate text-xs text-subtle-foreground" title={detail}>
            {detail}
          </div>
        ) : null}
        {/* A dead login shows even at a limit: the limit only hides usage-read errors. One click opens the sign-in page. */}
        {children ? null : account.signedOut && onSignInAgain ? (
          // Clicks here never pick the row: a greyed-out button lets clicks through to it.
          <div
            className="mt-1.5 flex w-fit items-center gap-2"
            onClick={(event) => event.stopPropagation()}
          >
            <span className="text-xs text-warning-text" title={account.error ?? undefined}>
              Signed out
            </span>
            <Button
              variant="outline"
              size="sm"
              className={SMALL_BUTTON}
              disabled={signingIn}
              onClick={onSignInAgain}
            >
              <Icon name="RotateCcw" />
              Sign in again
            </Button>
          </div>
        ) : account.error && !account.limitedUntil ? (
          <div className="truncate text-xs text-warning-text" title={account.error}>
            {account.error}
          </div>
        ) : null}
        {account.limitedLogin && onSignInAgain ? (
          <button
            type="button"
            disabled={signingIn}
            onClick={onSignInAgain}
            className="block max-w-full truncate text-left text-xs text-primary-text hover:underline"
          >
            Sign in again for claude.ai connectors
          </button>
        ) : null}
      </div>
      {/* On a narrow screen the usage drops to its own line, under the name. */}
      <div className="order-last flex basis-full flex-wrap items-center gap-x-5 gap-y-1 pl-7 sm:order-none sm:basis-auto sm:justify-end sm:pl-0">
        {account.limitedUntil && !full ? (
          <span className="whitespace-nowrap text-xs text-subtle-foreground">
            Resets in {until(account.limitedUntil)}
          </span>
        ) : null}
        {shown.length > 0 ? (
          <div className="grid grid-cols-[auto_6rem_2rem_3.25rem] items-center gap-x-2 text-xs leading-[18px] tabular-nums text-subtle-foreground">
            {shown.map((window) => (
              <Meter
                key={window.label}
                label={window.label}
                usedPercent={window.usedPercent}
                resetsAt={window.resetsAt}
                checkedAt={window.checkedAt}
              />
            ))}
          </div>
        ) : null}
        {account.inUse && account.needsSignIn ? (
          <Button variant="outline" size="sm" onClick={onUse}>
            Approve for Cloud
          </Button>
        ) : null}
      </div>
      {/* "This Mac" signed out has nothing to do: keep ⋯ visibly disabled with a tooltip and no hover highlight. */}
      {renamable || onSignOut ? (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-7 shrink-0 text-muted-foreground opacity-50 transition-opacity duration-200 focus-visible:opacity-100 group-hover/account:opacity-100 data-[state=open]:opacity-100"
              aria-label="Account actions"
            >
              <Icon name="MoreHorizontal" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            // Keep focus on the rename field instead of the menu button.
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            {renamable ? (
              <DropdownMenuItem onSelect={() => setEditing(true)}>
                <Icon name="Edit" /> Rename
              </DropdownMenuItem>
            ) : null}
            {onSignOut ? (
              <DropdownMenuItem onSelect={onSignOut}>
                <Icon name="LogOut" /> Sign out
              </DropdownMenuItem>
            ) : null}
            {onSignInAgain ? (
              <DropdownMenuItem disabled={signingIn} onSelect={onSignInAgain}>
                <Icon name="RotateCcw" /> Sign in again
              </DropdownMenuItem>
            ) : null}
            {/* Removing This Mac signs the computer out, so it asks first. */}
            {onRemove ? (
              <DropdownMenuItem
                onSelect={onRemove}
                className="text-destructive-text focus:text-destructive-text"
              >
                <Icon name="Trash2" /> Remove
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <span
          className="shrink-0"
          onClick={(event) => event.stopPropagation()}
          title={
            localSignedOut
              ? `Sign in to Claude Code on this ${computer.name} first`
              : "No account actions available"
          }
        >
          <Button
            variant="ghost"
            size="icon"
            disabled
            className="size-7 text-muted-foreground disabled:opacity-25"
            aria-label="Account actions"
          >
            <Icon name="MoreHorizontal" />
          </Button>
        </span>
      )}
      {children ? (
        <div
          className="order-last basis-full cursor-default pb-1 pl-7 pr-1.5"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="rounded-lg bg-foreground/[0.06] px-3">{children}</div>
        </div>
      ) : null}
    </div>
  );
}

const EMAIL_PART = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g;
const EMAIL_PILL =
  "mx-0.5 inline-block rounded bg-foreground/[0.10] px-1.5 py-px font-medium text-foreground";

// Splits an error message on email addresses so each email stands out in a subtle pill and still respects Streamer mode.
function EmailPills({ text, privacy }: { text: string; privacy: boolean }) {
  return text.split(EMAIL_PART).map((part, index) =>
    index % 2 === 1 ? (
      <span key={index} className={EMAIL_PILL}>
        {hideEmail(part, privacy)}
      </span>
    ) : (
      part
    ),
  );
}

function SignInRow({
  provider,
  mac,
  computer,
  remote,
  id,
  email,
  onRetry,
  rpc,
  close,
}: {
  provider: Provider;
  mac: boolean;
  computer: Computer;
  remote: boolean;
  id: string | null;
  email?: string | null;
  onRetry?: () => void;
  rpc: Rpc;
  close: () => void;
}) {
  const navigate = useRoomNavigate();
  const closeRef = useRef(close);
  const navigateRef = useRef(navigate);
  useEffect(() => {
    closeRef.current = close;
    navigateRef.current = navigate;
  }, [close, navigate]);
  const remoteBlocked = remote && provider === "claude-code";
  const [step, setStep] = useState<{
    sessionId: string;
    url: string | null;
    userCode: string | null;
    second: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(
    remoteBlocked ? `Open Cloudroom on your ${computer.name} to sign in to Claude.` : null,
  );
  const [copied, setCopied] = useState(false);
  const [privacy] = useStreamerMode();

  useEffect(() => {
    if (remoteBlocked) return;
    let cancelled = false;
    const start =
      provider === "claude-code"
        ? rpc
            .call("claude.start", mac || id ? { mac, id: id ?? undefined } : null)
            .then((started) => ({
              sessionId: started.sessionId,
              url: started.authorizeUrl,
              userCode: null,
              second: false,
            }))
        : rpc.call("codex.start", null).then((started) => ({
            sessionId: started.sessionId,
            url: started.verificationUri,
            userCode: started.userCode,
            second: false,
          }));
    start.then(
      (next) => {
        if (cancelled) return;
        setStep(next);
        if (next.url) navigateRef.current.openUrl(next.url);
      },
      (cause: unknown) => !cancelled && setError(errorText(cause)),
    );
    return () => {
      cancelled = true;
    };
  }, [provider, mac, id, rpc, remoteBlocked]);

  useEffect(() => {
    if (step === null || error !== null) return;
    let cancelled = false;
    let inFlight = false;
    const timer = window.setInterval(
      () => {
        if (cancelled || inFlight) return;
        inFlight = true;
        void rpc
          .call(provider === "codex" ? "codex.poll" : "claude.poll", {
            sessionId: step.sessionId,
          })
          .then((result) => {
            if (cancelled) return;
            if (result.status === "complete") closeRef.current();
            if (result.status === "error") setError(result.message);
            if (result.authorizeUrl && result.authorizeUrl !== step.url) {
              setStep({ ...step, url: result.authorizeUrl, second: step.url !== null });
              navigateRef.current.openUrl(result.authorizeUrl);
            }
          })
          .catch(() => {})
          .finally(() => {
            inFlight = false;
          });
      },
      step.url === null ? 500 : 3_000,
    );
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [provider, step, error, rpc]);

  const copy = () => {
    if (!step?.url) return;
    void navigator.clipboard.writeText(step.url).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_500);
    });
  };

  if (error)
    return (
      <div className={cn("flex gap-3 py-2.5 text-sm", onRetry && !remoteBlocked ? "items-start" : "items-center")}>
        <Icon
          name="AlertCircle"
          className={cn("size-4 shrink-0 text-destructive-text", onRetry && !remoteBlocked && "mt-0.5")}
        />
        {/* Errors wrap so the next step is never cut off. */}
        <div className="min-w-0 flex-1 space-y-2 break-words">
          <span className="leading-relaxed text-destructive-text">
            <EmailPills text={error} privacy={privacy} />
          </span>
          {onRetry && !remoteBlocked ? (
            <div>
              <Button type="button" variant="outline" size="sm" className={SMALL_BUTTON} onClick={onRetry}>
                <Icon name="RotateCcw" />
                Try again
              </Button>
            </div>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground"
          aria-label="Cancel"
          onClick={close}
        >
          <Icon name="X" />
        </Button>
      </div>
    );

  // Every step of this sign-in, in order: Claude signs in, then approves once more for Cloud.
  const steps: ReactNode[] =
    provider === "codex"
      ? [
          step?.userCode ? (
            <>
              Enter code <span className="font-mono">{step.userCode}</span>
            </>
          ) : (
            "Sign in to Codex"
          ),
        ]
      : mac
        ? [`Approve this ${computer.name}'s account for Cloud`]
        : [email ? `Sign in as ${hideEmail(email, privacy)}` : "Sign in to Claude", "Approve for Cloud"];
  const current = step?.second ? 1 : 0;
  const url = step?.url ?? null;
  return (
    <div className="space-y-2.5 py-3 text-xs">
      {steps.map((title, index) => (
        <div key={index} className="flex items-center gap-2.5">
          {index < current ? (
            <Icon name="CircleCheck" className="size-4 shrink-0 text-primary-text" />
          ) : index === current ? (
            <Icon name="Spinner" className="size-4 shrink-0 animate-spin text-primary" />
          ) : (
            <Icon name="Circle" className="size-4 shrink-0 text-subtle-foreground/50" />
          )}
          <span className={cn("min-w-0 truncate", index > current ? "text-subtle-foreground" : "font-medium text-foreground")}>
            {title}
          </span>
          <span className="ml-auto hidden shrink-0 text-subtle-foreground sm:block">
            {index < current
              ? "Done"
              : index > current
                ? "Next"
                : url
                  ? "Waiting for you in the browser"
                  : "Opening your browser…"}
          </span>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-1.5 pl-6.5 pt-0.5">
        <Button
          variant="outline"
          size="sm"
          className={SMALL_BUTTON}
          disabled={!url}
          onClick={() => url && navigate.openUrl(url)}
        >
          <Icon name="ExternalLink" />
          Open page again
        </Button>
        <Button variant="outline" size="sm" className={SMALL_BUTTON} disabled={!url} onClick={copy}>
          <Icon name="Copy" />
          {copied ? "Copied" : "Copy link"}
        </Button>
        <Button variant="ghost" size="sm" className={cn(SMALL_BUTTON, "ml-auto text-muted-foreground")} onClick={close}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Cursor accounts are added with a user API key, Cursor's own way to use a second account. */
function KeyRow({ rpc, close }: { rpc: Rpc; close: () => void }) {
  const navigate = useRoomNavigate();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    setBusy(true);
    setError(null);
    rpc.call("cursor.add", { apiKey: key }).then(close, (cause: unknown) => {
      setError(errorText(cause));
      setBusy(false);
    });
  };
  return (
    <div className="space-y-2 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          type="password"
          aria-label="Cursor API key"
          placeholder="Cursor API key"
          value={key}
          disabled={busy}
          onChange={(event) => setKey(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && key.trim()) add();
            if (event.key === "Escape") close();
          }}
          className="min-w-0 flex-1 rounded border border-border bg-transparent px-2 py-1 text-sm text-foreground outline-none focus:border-foreground/50"
        />
        <Button size="sm" disabled={busy || !key.trim()} onClick={add}>
          {busy ? "Checking…" : "Add"}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground"
          aria-label="Cancel"
          onClick={close}
        >
          <Icon name="X" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {error ? (
          <span className="text-destructive-text">{error}</span>
        ) : (
          <>
            Sign in to the other Cursor account and create a key in{" "}
            <button
              type="button"
              onClick={() =>
                navigate.openUrl("https://cursor.com/dashboard?tab=integrations")
              }
              className="text-primary-text hover:underline"
            >
              Cursor's dashboard
            </button>
            .
          </>
        )}
      </p>
    </div>
  );
}

/** Antigravity accounts sign in with Google like Cloud does: the link opens, and Google shows a code to paste back. */
function CodeRow({
  rpc,
  mac,
  computer,
  close,
}: {
  rpc: Rpc;
  mac?: boolean;
  computer: Computer;
  close: () => void;
}) {
  const navigate = useRoomNavigate();
  const [privacy] = useStreamerMode();
  const [session, setSession] = useState<{ id: string; url: string } | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each try is a new sign-in; leaving the row cancels the open one.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let started: string | null = null;
    rpc.call("antigravity.start", mac ? { mac: true, cloud: true } : null).then(
      (next) => {
        started = next.sessionId;
        if (cancelled) {
          void rpc.call("antigravity.cancel", { sessionId: next.sessionId });
          return;
        }
        setSession({ id: next.sessionId, url: next.authorizeUrl });
        navigate.openUrl(next.authorizeUrl);
      },
      (cause: unknown) => !cancelled && setError(errorText(cause)),
    );
    return () => {
      cancelled = true;
      if (started) void rpc.call("antigravity.cancel", { sessionId: started });
    };
  }, [rpc, mac, attempt]);
  const retry = () => {
    setSession(null);
    setCode("");
    setError(null);
    setAttempt((count) => count + 1);
  };
  const add = () => {
    if (!session) return;
    setBusy(true);
    setError(null);
    rpc.call("antigravity.complete", { sessionId: session.id, code }).then(close, (cause: unknown) => {
      const message = errorText(cause);
      // A mistyped code keeps the sign-in open; any other error ends it.
      if (!message.startsWith("Paste the code")) setSession(null);
      setError(message);
      setBusy(false);
    });
  };
  return (
    <div className="space-y-2 py-2.5 text-sm">
      <div className="flex items-center gap-2">
        <input
          autoFocus
          aria-label="Google sign-in code"
          placeholder={session ? "Paste the code Google shows" : error ? "Sign-in ended" : "Starting sign-in…"}
          value={code}
          disabled={busy || !session}
          onChange={(event) => setCode(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && code.trim()) add();
            if (event.key === "Escape" && !busy) close();
          }}
          className="min-w-0 flex-1 rounded border border-border bg-transparent px-2 py-1 text-sm text-foreground outline-none focus:border-foreground/50"
        />
        {session || busy ? (
          <Button size="sm" disabled={busy || !code.trim()} onClick={add}>
            {busy ? "Signing in…" : mac ? "Approve" : "Add"}
          </Button>
        ) : error ? (
          <Button size="sm" onClick={retry}>
            Try again
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="icon"
          className="size-7 text-muted-foreground"
          aria-label="Cancel"
          disabled={busy}
          onClick={close}
        >
          <Icon name="X" />
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {error ? (
          <span className="leading-relaxed text-destructive-text">
            <EmailPills text={error} privacy={privacy} />
          </span>
        ) : session ? (
          <>
            {mac
              ? `Approve this ${computer.name}'s Google account for Cloud, then paste the code here.`
              : "Sign in with another Google account, then paste the code here."}{" "}
            <button
              type="button"
              onClick={() => navigate.openUrl(session.url)}
              className="text-primary-text hover:underline"
            >
              Open sign-in again
            </button>
          </>
        ) : (
          "Opening Google sign-in…"
        )}
      </p>
    </div>
  );
}

type AccountCheck = { mode: "stale" | "manual" } | null;

type GoogleLogin = {
  state: "missing" | "waiting" | "connecting" | "connected" | "unavailable" | "error" | "expired";
  message: string | null;
  login_id: string | null;
  verification_url: string | null;
};
type GoogleLoginInput = {
  action: "status" | "login" | "complete" | "cancel" | "logout";
  requestId?: string;
  code?: string;
};

/** The ACP plugin runs Antigravity's Google sign-in (`agy acp --login`) on this computer. */
async function antigravityAccount(input: GoogleLoginInput): Promise<GoogleLogin> {
  const response = await fetch("/api/v1/plugins/provider-acp/rpc/antigravityAccount", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  const body = (await response.json().catch(() => null)) as {
    ok?: boolean;
    result?: GoogleLogin;
  } | null;
  if (!response.ok || body?.ok !== true || !body.result)
    throw new Error("Antigravity could not be reached.");
  return body.result;
}

/** Antigravity's Google login on this computer: null while it's checked, or when the ACP plugin is off. */
function useGoogleLogin(enabled: boolean, rpc: Rpc) {
  const [login, setLogin] = useState<GoogleLogin | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    antigravityAccount({ action: "status" }).then(
      (next) => {
        if (!cancelled) setLogin(next);
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [enabled]);
  const requestId = login?.login_id;
  useEffect(() => {
    if (!requestId || busy) return;
    let cancelled = false;
    let timer: number;
    const poll = async () => {
      try {
        const next = await antigravityAccount({ action: "status", requestId });
        if (cancelled) return;
        setLogin(next);
        if (!next.login_id) {
          setError(next.message);
          return;
        }
      } catch {
        // The exchange continues on the host if the connection drops.
      }
      if (!cancelled) timer = window.setTimeout(poll, 1500);
    };
    timer = window.setTimeout(poll, 1500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [requestId, busy]);
  const run = useCallback(async (input: GoogleLoginInput) => {
    setBusy(true);
    setError(null);
    try {
      let next: GoogleLogin;
      if (input.action === "logout") {
        await rpc.call("antigravity.logout", null);
        next = { state: "missing", message: null, login_id: null, verification_url: null };
      } else {
        next = await antigravityAccount(input);
      }
      setLogin(next);
      if (next.message && next.state !== "unavailable") setError(next.message);
      return next;
    } catch (cause) {
      setError(errorText(cause));
      return null;
    } finally {
      setBusy(false);
    }
  }, [rpc]);
  return { login, busy, error, run };
}
type Google = ReturnType<typeof useGoogleLogin>;

/** Signs Antigravity in with Google here: Google's page opens, then its code goes in the box. */
function GoogleSignIn({ google }: { google: Google }) {
  const navigate = useRoomNavigate();
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const { login, busy, run } = google;
  if (!login) return null;
  const waiting = login.state === "waiting" && login.login_id ? login : null;
  if (login.state === "connecting" && login.login_id)
    return (
      <div className="flex items-center gap-3 text-sm text-muted-foreground">
        <span role="status">Connecting to Antigravity…</span>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => void run({ action: "cancel", requestId: login.login_id! })}
        >
          Cancel
        </Button>
      </div>
    );
  if (!waiting)
    return (
      <div className="flex items-center gap-3 rounded-lg border border-dashed border-border py-2 pl-3.5 pr-2 text-sm">
        <span className="min-w-0 flex-1 text-muted-foreground">
          {login.state === "connected"
            ? "Signed in. Reading your plan…"
            : "Signed out on this computer."}
        </span>
        {login.state === "connected" ? null : (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              void run({ action: "login", requestId: crypto.randomUUID() }).then((next) => {
                if (next?.state === "waiting" && next.verification_url)
                  navigate.openUrl(next.verification_url);
              })
            }
          >
            {busy ? "Opening Google…" : "Sign in with Google"}
          </Button>
        )}
      </div>
    );
  return (
    <form
      className="flex flex-wrap items-center gap-2 rounded-lg border border-dashed border-border py-2 pl-3.5 pr-2 text-sm text-muted-foreground"
      onSubmit={(event) => {
        event.preventDefault();
        const entered = code.trim();
        setCode("");
        if (entered)
          void run({ action: "complete", requestId: waiting.login_id!, code: entered });
      }}
    >
      <span className="min-w-0 flex-1">
        Paste the code Google shows
        {waiting.verification_url ? (
          <>
            {" · "}
            <button
              type="button"
              className="text-primary-text hover:underline"
              onClick={() => {
                void navigator.clipboard.writeText(waiting.verification_url!);
                setCopied(true);
              }}
            >
              {copied ? "Copied" : "Copy link"}
            </button>
          </>
        ) : null}
      </span>
      <input
        type="password"
        maxLength={4096}
        autoComplete="off"
        spellCheck={false}
        placeholder="Code from Google"
        aria-label="Google sign-in code"
        value={code}
        onChange={(event) => setCode(event.target.value)}
        className="h-7 w-44 rounded border border-border bg-transparent px-1.5 text-sm text-foreground outline-none focus:border-foreground/50"
      />
      <Button type="submit" size="sm" disabled={busy || !code.trim()}>
        {busy ? "Connecting…" : "Connect"}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="size-7 text-muted-foreground"
        aria-label="Cancel sign-in"
        disabled={busy}
        onClick={() => void run({ action: "cancel", requestId: waiting.login_id! })}
      >
        <Icon name="X" />
      </Button>
    </form>
  );
}

function AccountsSection({
  provider,
  name,
  check,
  startCheck,
  computer,
  windows,
  hideWhenEmpty = false,
  style,
  lifted,
  onGrab,
}: {
  provider: Provider;
  name: string;
  check: AccountCheck;
  startCheck: TransitionStartFunction;
  computer: Computer;
  // Cloudroom runs on Windows, where agy's sign-in for added Antigravity accounts can't run yet (#3437).
  windows: boolean;
  hideWhenEmpty?: boolean;
  // Dragging the grip next to the name moves the section: where it is drawn, whether it is the one held, and the grab.
  style: CSSProperties | undefined;
  lifted: boolean;
  onGrab: (y: number) => void;
}) {
  const rpc = useRpc<typeof accountsRpcContract>();
  const sdk = useSdk();
  const { providers } = useProviders();
  // Removing This Mac or a Disconnect agent's last account asks first: both sign the computer out.
  const [confirming, setConfirming] = useState<{ name: string; last: boolean; alone: boolean; inUse: boolean } | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [accounts, setAccounts] = useState<AccountView[] | null>(null);
  const antigravity = provider === "acp-antigravity";
  const google = useGoogleLogin(antigravity, rpc);
  const [adding, setAdding] = useState<{
    mac: boolean;
    id: string | null;
    attempt?: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The account being switched to, and the one a finished switch names for a few seconds.
  const [picking, setPicking] = useState<string | null>(null);
  const [switched, setSwitched] = useState<string | null>(null);
  const [privacy] = useStreamerMode();
  const [loadError, setLoadError] = useState<string | null>(null);
  const latest = useRef(0);
  const load = useCallback(async (mode?: "stale" | "manual") => {
    const request = ++latest.current;
    try {
      const list = await rpc.call("accounts.list", { provider, check: mode });
      if (request !== latest.current) return;
      setAccounts(list);
      setLoadError(null);
    } catch (cause) {
      if (request === latest.current) setLoadError(errorText(cause));
    }
  }, [provider, rpc]);
  useEffect(() => {
    let cancelled = false;
    startCheck(async () => {
      // Show saved rows first. Codex already checks usage on every list.
      if (navigator.onLine === false) return load();
      if (!check && provider !== "codex") await load();
      if (!cancelled) await load(check?.mode ?? "stale");
    });
    return () => {
      cancelled = true;
      latest.current++;
    };
  }, [check, load, provider, startCheck]);
  useRealtime(ACCOUNTS_CHANGED, (payload) => {
    const changed = (payload as { provider?: Provider } | null)?.provider;
    if (!changed || changed === provider) void load();
  });
  useEffect(() => {
    if (switched === null) return;
    const timer = window.setTimeout(() => setSwitched(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [switched]);

  // The highlight moves to the picked row at once, and back if the switch fails. Rows never move.
  const use = async (id: string, name: string) => {
    setPicking(id);
    setSwitched(null);
    setError(null);
    try {
      await rpc.call("accounts.use", { provider, id, where: "settings" });
      await load();
      setSwitched(name);
    } catch (cause) {
      setError(errorText(cause));
      load();
    }
    setPicking(null);
  };
  // One highlight per list, placed over the row in use: it slides instead of jumping.
  const rows = useRef<HTMLDivElement>(null);
  const [highlight, setHighlight] = useState<{ top: number; height: number } | null>(null);
  const marked = accounts?.findIndex((account) =>
    picking === null ? account.inUse : account.id === picking,
  );
  useLayoutEffect(() => {
    const list = rows.current;
    if (!list) return;
    const place = () => {
      const row = list.children[marked ?? -1];
      const next =
        row instanceof HTMLElement
          ? { top: row.offsetTop, height: row.offsetHeight }
          : null;
      setHighlight((before) =>
        before?.top === next?.top && before?.height === next?.height ? before : next,
      );
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(list);
    return () => observer.disconnect();
  }, [marked, accounts]);

  const run = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
    }
    load();
  };

  // The usage box's "+" links here with ?agent=<provider>.
  const section = useRef<HTMLElement>(null);
  const loaded = accounts !== null;
  useEffect(() => {
    if (
      loaded &&
      new URLSearchParams(window.location.search).get("agent") === provider
    )
      section.current?.scrollIntoView({ block: "nearest" });
  }, [loaded, provider]);

  // A sign-in for an account in the list shows under its row, and ends if the account leaves the list.
  // A new account's shows below the list.
  const target = adding ? (adding.id ?? (adding.mac ? LOCAL : null)) : null;
  const gone = target !== null && !(accounts ?? []).some((account) => account.id === target);
  useEffect(() => {
    if (gone) setAdding(null);
  }, [gone]);

  const remote = isRemoteBrowser();
  const count = accounts?.filter((account) => account.id !== LOCAL).length ?? 0;
  const listed = (accounts?.length ?? 0) > 0;
  // This computer's own agy login shows as the Local row; added accounts are separate logins.
  const signedInHere = accounts?.some((account) => account.id === LOCAL) ?? false;
  // agy's usage reader keeps its answer a minute, so after a sign-in or out the row catches up within one.
  const loginState = google.login?.state;
  useEffect(() => {
    if (!antigravity || (loginState !== "connected" && loginState !== "missing")) return;
    if ((loginState === "connected") === signedInHere) return;
    let tries = 0;
    const check = () =>
      void rpc.call("accounts.list", { provider, refresh: true }).then(setAccounts, () => undefined);
    check();
    const timer = window.setInterval(() => {
      tries += 1;
      if (tries > 6) window.clearInterval(timer);
      else check();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [antigravity, loginState, signedInHere, provider, rpc]);
  // Optional subscriptions (Antigravity) stay hidden unless connected, or installed and ready to sign in, here.
  const visible =
    !hideWhenEmpty ||
    listed ||
    (antigravity && loginState !== undefined && loginState !== "unavailable");
  if (!visible) return null;
  // Every account shows the same limits, so the lines match from row to row.
  // Claude leaves out 5h and 7d while they have no use, so those show 0%. Any other limit an account leaves out
  // was not read (the reply check can't read a model's limit): it shows as unknown.
  const unused = provider === "claude-code" ? ["Five-hour limit", "Weekly limit"] : [];
  const limits: Limit[] = [
    ...new Set([
      ...unused,
      ...(accounts ?? []).flatMap((account) =>
        account.windows.map((window) => window.label),
      ),
    ]),
  ].map((label) => ({
    label,
    usedPercent: unused.includes(label) ? 0 : null,
    resetsAt: null,
  }));
  const closeSignIn = () => {
    setAdding(null);
    load();
  };
  const signIn = !adding ? null : provider === "acp-cursor" ? (
    <KeyRow rpc={rpc} close={closeSignIn} />
  ) : provider === "acp-antigravity" ? (
    <CodeRow rpc={rpc} mac={adding.mac} computer={computer} close={closeSignIn} />
  ) : (
    <SignInRow
      key={`${adding.id ?? "new"}-${adding.attempt ?? 0}`}
      provider={provider}
      mac={adding.mac}
      computer={computer}
      remote={remote}
      id={adding.id}
      email={accounts?.find((entry) => entry.id === adding.id)?.email ?? null}
      onRetry={() => setAdding((prev) => (prev ? { ...prev, attempt: (prev.attempt ?? 0) + 1 } : null))}
      rpc={rpc}
      close={closeSignIn}
    />
  );
  return (
    <section
      ref={section}
      data-provider={provider}
      style={style}
      className={cn(
        "space-y-2",
        // The held section floats on its own card, so nothing shows through it.
        lifted &&
          "relative z-10 rounded-md bg-card shadow-[0_0_0_10px_var(--card),0_0_0_11px_var(--border),0_12px_32px_rgb(0_0_0/0.35)]",
      )}
    >
      <div className="flex items-center gap-2 pl-0.5">
        <div className="group/harness mr-auto flex items-center gap-2">
          <ProviderIcon
            providerKind="agent"
            provider={
              providers.find((info) => info.id === provider) ?? { id: provider }
            }
            fallback="Bot"
            className="size-4 shrink-0"
            aria-hidden
          />
          <h2 className="text-sm font-semibold text-foreground">{name}</h2>
          <span
            title="Drag to reorder"
            onPointerDown={(event) => {
              event.preventDefault();
              onGrab(event.clientY);
            }}
            className={cn(
              "grid size-5 cursor-grab touch-none place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground active:cursor-grabbing",
              lifted ? "opacity-100" : "opacity-0 group-hover/harness:opacity-100",
            )}
          >
            <Icon name="DragDropVertical" className="size-4" />
          </span>
        </div>
        <p
          role="status"
          className="hidden min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground sm:flex"
        >
          {switched ? (
            <>
              <Icon name="Check" className="size-3.5 shrink-0" />
              All threads now use
              <span className="truncate font-medium text-foreground">
                {hideEmail(switched, privacy)}
              </span>
            </>
          ) : null}
        </p>
        {windows && provider === "acp-antigravity" ? (
          <span className="flex h-8 items-center text-xs text-muted-foreground">Adding works on macOS and Linux</span>
        ) : remote && provider === "claude-code" ? (
          <span className="flex h-8 items-center text-xs text-muted-foreground">Add on your {computer.name}</span>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            aria-label={`Add ${name} account`}
            disabled={adding !== null || count >= MAX_ACCOUNTS}
            onClick={() => setAdding({ mac: false, id: null })}
          >
            <Icon name="Plus" /> Add
          </Button>
        )}
      </div>
      {accounts === null ? (
        <p className="py-2.5 text-xs text-muted-foreground" title={loadError ?? undefined}>
          {loadError ? "Couldn't load accounts. Try refreshing." : "Loading…"}
        </p>
      ) : accounts.length > 0 ? (
        <div
          role="radiogroup"
          aria-label={`${name} accounts`}
          className="relative overflow-hidden rounded-xl bg-foreground/[0.04]"
        >
          {highlight ? (
            <div
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-0 bg-foreground/[0.08] transition-[transform,height] duration-300 ease-out motion-reduce:transition-none"
              style={{
                transform: `translateY(${highlight.top}px)`,
                height: highlight.height,
              }}
            />
          ) : null}
          <div ref={rows} className="relative divide-y divide-foreground/[0.07]">
            {accounts.map((account, index) => (
              <AccountRow
                key={account.id}
                provider={provider}
                account={account}
                limits={limits}
                index={index}
                computer={computer}
                picking={account.id === picking}
                locked={picking !== null}
                onUse={() =>
                  // The Mac's own Claude login needs one approval before Cloud can follow it.
                  account.needsSignIn
                    ? setAdding({ mac: true, id: null })
                    : void use(
                        account.id,
                        account.name ?? fallbackName(account, index, computer),
                      )
                }
                onRename={(name) =>
                  void run(() =>
                    rpc.call("accounts.rename", {
                      provider,
                      id: account.id,
                      name,
                    }),
                  )
                }
                onRemove={
                  // This Mac and a Disconnect agent's last account sign the computer out, so they ask first.
                  account.id === LOCAL || (accounts.length === 1 && SIGNS_OUT.has(provider))
                    ? () =>
                        setConfirming({
                          name: hideEmail(
                            account.name ??
                              fallbackName(account, index, computer),
                            privacy,
                          ),
                          last: accounts.length === 1 && SIGNS_OUT.has(provider),
                          alone: accounts.length === 1,
                          inUse: account.inUse,
                        })
                    : () =>
                        void run(() =>
                          rpc.call("accounts.remove", { provider, id: account.id }),
                        )
                }
                onSignInAgain={
                  provider === "claude-code" && account.id !== LOCAL
                    ? () => setAdding({ mac: false, id: account.id })
                    : undefined
                }
                signingIn={adding !== null}
                onSignOut={
                  antigravity && account.id === LOCAL && google.login !== null
                    ? () =>
                        void google.run({ action: "logout" }).then((next) => {
                          if (next?.state === "missing") load();
                        })
                    : undefined
                }
              >
                {account.id === target ? signIn : null}
              </AccountRow>
            ))}
          </div>
        </div>
      ) : null}
      {signIn && target === null ? (
        <div className="rounded-xl border border-dashed border-foreground/15 px-3.5">{signIn}</div>
      ) : null}
      {antigravity && !signedInHere ? <GoogleSignIn google={google} /> : null}
      {error ? <p className="text-xs text-destructive-text">{error}</p> : null}
      {google.error ? <p className="text-xs text-destructive-text">{google.error}</p> : null}
      <Dialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open && !signingOut) setConfirming(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {confirming?.name}?</DialogTitle>
            <DialogDescription>
              {confirming?.last
                ? `It's your last ${name} account, so this signs ${name} out on this ${computer.name}, including in Terminal, and removes its Cloud login. Sign in again anytime.`
                : confirming?.alone
                  ? `Signs ${name} out on this ${computer.name}, including in Terminal. Cloud keeps its own ${name} login. Sign in again anytime.`
                  : `Signs ${name} out on this ${computer.name}, including in Terminal. Your other accounts stay${
                      confirming?.inUse ? ", and the next one takes over" : ""
                    }. Sign in again anytime.`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={signingOut}
              onClick={() => setConfirming(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={signingOut}
              onClick={() => {
                setSigningOut(true);
                void run(() =>
                  confirming?.last
                    ? sdk.cloudroom.disconnectAgent(provider)
                    : rpc.call("accounts.remove", { provider, id: LOCAL }),
                ).then(() => {
                  setSigningOut(false);
                  setConfirming(null);
                });
              }}
            >
              {signingOut ? "Removing…" : "Remove"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

const AGENTS: readonly {
  provider: Provider;
  name: string;
  hideWhenEmpty?: boolean;
}[] = [
  { provider: "claude-code", name: "Claude Code" },
  { provider: "codex", name: "Codex" },
  { provider: "acp-cursor", name: "Cursor" },
  { provider: "acp-antigravity", name: "Antigravity", hideWhenEmpty: true },
];

const ORDER_KEY = "cloudroom.accounts-order";

/** Settings → Agents → Accounts: every agent's accounts on one page. All threads use the one picked. */
function AccountsPage() {
  const [checking, startCheck] = useTransition();
  const [check, setCheck] = useState<AccountCheck>(null);
  useEffect(() => {
    const online = () => setCheck({ mode: "stale" });
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);
  // Draws the page again every minute, so the countdowns move and passed resets clear. It loads nothing.
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((count) => count + 1), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const [privacy, setPrivacy] = useStreamerMode();
  const streamerMode = useStreamerModeOffered();
  // Rows name the computer Cloudroom runs on by its own OS, not this browser's: a Mac can show a Windows PC's page.
  // A failed read keeps this browser's guess; the next visit asks again.
  const sdk = useSdk();
  const [host, setHost] = useState<Parameters<typeof computerName>[0]>(null);
  const computer = computerName(host);
  useEffect(() => {
    const abort = new AbortController();
    sdk.system.config({ signal: abort.signal }).then(
      (config) => setHost(config.primaryHostPlatform),
      () => {},
    );
    return () => abort.abort();
  }, [sdk]);
  // The user's own order of the harnesses, kept in the app's storage like Streamer mode.
  const [order, setOrder] = useState<string[]>(() => {
    try {
      return window.localStorage.getItem(ORDER_KEY)?.split(",") ?? [];
    } catch {
      return [];
    }
  });
  // A harness that was never dragged, or was hidden at the time, comes after the rest, in its usual order.
  const rank = (provider: string) => order.indexOf(provider) + 1 || AGENTS.length + 1;
  const list = useRef<HTMLDivElement>(null);
  // The section being held, and how far each one is drawn from its place: the held one follows the pointer, and the
  // ones it passed step aside.
  const [drag, setDrag] = useState<{ id: string; dropped: boolean; offsets: Record<string, number> } | null>(null);
  const grab = (id: string, startY: number) => {
    const sections = [...list.current!.children] as HTMLElement[];
    const ids = sections.map((section) => section.dataset.provider!);
    const from = ids.indexOf(id);
    const held = sections[from]!;
    const middles = sections.map((section) => section.offsetTop + section.offsetHeight / 2);
    // A passed section steps aside by the held one's height plus the gap between sections (space-y-6).
    const step = held.offsetHeight + 24;
    // Measured from the list, so the held section stays under the pointer when the page scrolls.
    const top = () => list.current!.getBoundingClientRect().top;
    const start = startY - top();
    let to = from;
    // The held section is drawn `dy` from its place; the ones between its old and new place step aside.
    const place = (dy: number, dropped = false) => {
      const aside = (index: number) => (index >= to && index < from ? step : index <= to && index > from ? -step : 0);
      const offsets = ids.map((other, index) => [other, index === from ? dy : aside(index)]);
      setDrag({ id, dropped, offsets: Object.fromEntries(offsets) });
    };
    const move = (event: PointerEvent) => {
      const dy = event.clientY - top() - start;
      // It lands below every section whose middle its own middle has passed.
      to = middles.filter((middle, index) => index !== from && middle < middles[from]! + dy).length;
      place(dy);
    };
    const drop = () => {
      window.removeEventListener("pointermove", move);
      // It slides into its new place, then the order is saved.
      const target = sections[to]!;
      place(target.offsetTop - held.offsetTop + (to > from ? target.offsetHeight - held.offsetHeight : 0), true);
      window.setTimeout(() => {
        ids.splice(to, 0, ...ids.splice(from, 1));
        setOrder(ids);
        setDrag(null);
        try {
          window.localStorage.setItem(ORDER_KEY, ids.join(","));
        } catch {}
      }, 200);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", drop, { once: true });
    place(0);
  };
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-end gap-2 text-xs text-muted-foreground">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-6"
          aria-label="Refresh accounts"
          aria-busy={checking}
          disabled={checking}
          onClick={() => setCheck({ mode: "manual" })}
        >
          <Icon name="RotateCcw" className={checking ? "motion-safe:animate-spin" : undefined} />
        </Button>
        {streamerMode ? (
          <label className="flex cursor-pointer items-center gap-2">
            Streamer mode
            <Switch checked={privacy} onCheckedChange={setPrivacy} />
          </label>
        ) : null}
      </div>
      <div ref={list} className="space-y-6">
        {[...AGENTS].sort((a, b) => rank(a.provider) - rank(b.provider)).map((agent) => (
          <AccountsSection
            key={agent.provider}
            {...agent}
            check={check}
            startCheck={startCheck}
            computer={computer}
            windows={host === "win32"}
            style={
              drag
                ? {
                    transform: `translateY(${drag.offsets[agent.provider] ?? 0}px)`,
                    transition: drag.id === agent.provider && !drag.dropped ? undefined : "transform 200ms",
                  }
                : undefined
            }
            lifted={drag?.id === agent.provider}
            onGrab={(y) => grab(agent.provider, y)}
          />
        ))}
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  // Settings → Agents → Accounts, the one place for every agent's accounts.
  app.slots.settingsSection({
    id: "accounts",
    // Not shown on the page (the tab names it). Settings search finds the page by these.
    title: "Agent accounts",
    description: "Add and switch Claude Code, Codex, Cursor, and Antigravity subscriptions.",
    component: AccountsPage,
  });
});
