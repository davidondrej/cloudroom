import { atom, useAtom, useAtomValue } from "jotai";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { Thread } from "@cloudroom/domain";
import type { ThreadMcpServer } from "@cloudroom/sdk";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useMcpSignIn } from "@/components/CloudMcpSignIn";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { threadDefaultExecutionOptionsQueryKey } from "@/hooks/queries/query-keys";
import { useSidebarProjects } from "@/hooks/queries/sidebar-navigation-query";
import { useSystemProviderUsageLimits, useSystemProviders } from "@/hooks/queries/system-queries";
import { formatModelLabel } from "@/hooks/useThreadCreationOptions";
import { copyToClipboardWithToast } from "@/lib/clipboard";
import { getSettingsRoutePath } from "@/lib/route-paths";
import { sdk } from "@/lib/sdk";

/** The card a "/" row opened in this thread's Thread info: `/mcp`, or `/status` and `/usage`. Nothing opens one on its
 *  own (docs/scopes/skills.md). */
export type ThreadCardKind = "mcp" | "status";
/** `threadId` is the thread's, or NEW_THREAD_CARD for the new-thread view's card. */
export const threadCardAtom = atom<{ threadId: string; kind: ThreadCardKind } | null>(null);
export const NEW_THREAD_CARD = "new-thread";

/** What the new-thread composer has picked so far, for `/status` before a thread exists. */
export interface DraftSession {
  providerId: string;
  model: string | null;
  cloud: boolean;
  projectId: string | null;
}
export const draftSessionAtom = atom<DraftSession | null>(null);

/** The harness's own name, as the provider list gives it (ACP agents included). */
function useHarnessName(providerId: string, fallback: string): string {
  return useSystemProviders().data?.find(({ id }) => id === providerId)?.displayName ?? fallback;
}

const MCP_STATUS: Record<ThreadMcpServer["status"], { dot: string; label: string }> = {
  connected: { dot: "bg-green-500", label: "Connected" },
  pending: { dot: "bg-amber-500", label: "Starting" },
  "needs-auth": { dot: "bg-amber-500", label: "Needs sign-in" },
  failed: { dot: "bg-red-500", label: "Failed to start" },
  disabled: { dot: "bg-subtle-foreground/40", label: "Off" },
  configured: { dot: "bg-subtle-foreground/60", label: "Set up" },
};

const NOTE = "border-t border-border px-3 py-2.5 text-xs text-subtle-foreground";

/** A failed read as one short line, never the raw error: the sandbox or its Core may just not be ready yet. */
function RetryLine({ cloud, retrying, onRetry }: { cloud: boolean; retrying: boolean; onRetry: () => void }) {
  return (
    <div role="alert" className={cn(NOTE, "flex items-center justify-between gap-3")}>
      <span>{cloud ? "Cloud computer not ready — try again." : "Couldn't read this — try again."}</span>
      <Button size="sm" variant="outline" disabled={retrying} onClick={onRetry}>
        {retrying ? "Trying…" : "Retry"}
      </Button>
    </div>
  );
}

/** "claude-opus-5-5" → "Opus 5.5"; other ids as the model picker's fallback writes them. */
const modelName = (id: string) => {
  const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/u.exec(id);
  return claude ? `${claude[1]!.charAt(0).toUpperCase()}${claude[1]!.slice(1)} ${claude[2]!.replaceAll("-", ".")}` : formatModelLabel(id);
};
/** "xhigh" → "Extra High", "ultra" → "Ultra". */
const effortName = (level: string) => (level === "xhigh" ? "Extra High" : `${level.charAt(0).toUpperCase()}${level.slice(1)}`);

/** The open card for this thread, in the Thread info panel. */
export function ThreadCards({ thread, directory }: { thread: Thread; directory: string | null }) {
  const [open, setOpen] = useAtom(threadCardAtom);
  if (open?.threadId !== thread.id) return null;
  const close = () => setOpen(null);
  return open.kind === "mcp" ? <McpCard thread={thread} onClose={close} /> : <ThreadStatusCard thread={thread} directory={directory} onClose={close} />;
}

/** The new-thread view's card: what is known before the thread exists. */
export function NewThreadCards({ onClose }: { onClose: () => void }) {
  const open = useAtomValue(threadCardAtom);
  const draft = useAtomValue(draftSessionAtom);
  if (open?.threadId !== NEW_THREAD_CARD || !draft) return null;
  return <StatusCard subject={{ ...draft, threadId: null, directory: null }} onClose={onClose} />;
}

function ThreadStatusCard({ thread, directory, onClose }: { thread: Thread; directory: string | null; onClose: () => void }) {
  const query = useQuery({
    queryKey: threadDefaultExecutionOptionsQueryKey(thread.id),
    queryFn: ({ signal }) => sdk.threads.defaultExecutionOptions({ threadId: thread.id, signal }),
    staleTime: 30_000,
    retry: false,
  });
  const options = query.data;
  return (
    <StatusCard
      failed={query.isError ? <RetryLine cloud={thread.executionTarget === "cloud"} retrying={query.isFetching} onRetry={() => void query.refetch()} /> : null}
      subject={{
        providerId: thread.providerId,
        model: options
          ? [modelName(options.model), options.reasoningLevel ? effortName(options.reasoningLevel) : null].filter(Boolean).join(" · ")
          : null,
        cloud: thread.executionTarget === "cloud",
        projectId: thread.projectId,
        threadId: thread.id,
        directory,
      }}
      onClose={onClose}
    />
  );
}

/** One card's frame: icon, title and subtitle, then Settings, any extra action, and close. */
function ThreadCard({ icon, title, subtitle, settings, action, onClose, children }: {
  icon: IconName;
  title: string;
  subtitle: string;
  settings: string;
  action?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const navigate = useRouteNavigate();
  return (
    <section aria-label={title} className="mx-3 mb-3 overflow-hidden rounded-lg border border-border bg-surface">
      <header className="flex items-start gap-3 px-3 py-2.5">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md border border-border">
          <Icon name={icon} className="size-3.5 text-subtle-foreground" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm text-foreground">{title}</p>
          <p className="truncate text-xs text-subtle-foreground">{subtitle}</p>
        </div>
        {action}
        <Button size="sm" variant="ghost" className="text-subtle-foreground" onClick={() => void navigate(settings)}>
          <Icon name="Settings" className="size-3.5" aria-hidden />
          Settings
        </Button>
        <Button size="icon" variant="ghost" className="size-7 text-subtle-foreground" aria-label="Close" onClick={onClose}>
          <Icon name="X" className="size-3.5" aria-hidden />
        </Button>
      </header>
      {children}
    </section>
  );
}

/** `/mcp`: this thread's MCP servers, live from its harness. Same servers as Settings → Cloud environment. */
function McpCard({ thread, onClose }: { thread: Thread; onClose: () => void }) {
  const signIn = useMcpSignIn();
  const query = useQuery({
    queryKey: ["thread-mcp", thread.id],
    queryFn: ({ signal }) => sdk.cloudroom.threadMcpServers(thread.id, signal),
    staleTime: 30_000,
    retry: false,
  });
  const harness = useHarnessName(thread.providerId, "the agent");
  const servers = query.data?.servers;
  const ready = servers?.filter((server) => server.status === "connected").length ?? 0;
  return (
    <ThreadCard icon="Plug02" title="MCP servers · this thread" subtitle={query.data?.configured ? `${harness} doesn't report live MCP status here; showing configured servers.` : `Live from ${harness} in this thread.`} settings={getSettingsRoutePath("cloud-environment")} onClose={onClose}>
      {query.isPending || (query.isFetching && !servers?.length) ? (
        <p role="status" className={NOTE}>Checking {harness}'s MCP servers…</p>
      ) : query.isError ? (
        <RetryLine cloud={thread.executionTarget === "cloud"} retrying={query.isFetching} onRetry={() => void query.refetch()} />
      ) : servers === null ? (
        <p className={NOTE}>{harness} doesn't report its MCP servers.</p>
      ) : query.data?.asleep ? (
        <p className={NOTE}>The sandbox is asleep. Send a message to wake it, then open /mcp again.</p>
      ) : !servers?.length ? (
        <p className={NOTE}>No MCP servers in this thread.</p>
      ) : (
        <>
          {servers.map((server) => (
            <div key={server.name} title={server.error ?? undefined} className="flex min-h-9 items-center gap-2.5 border-t border-border px-3 py-1.5 text-xs">
              <span className={cn("size-2 shrink-0 rounded-full", MCP_STATUS[server.status].dot)} aria-hidden />
              <span className="min-w-0 truncate font-mono text-foreground">{server.name}</span>
              <span className="min-w-0 flex-1 truncate text-subtle-foreground">
                {MCP_STATUS[server.status].label}
                {server.status === "connected" && server.toolCount !== null ? ` · ${server.toolCount} ${server.toolCount === 1 ? "tool" : "tools"}` : ""}
              </span>
              {server.status === "needs-auth" && thread.executionTarget === "cloud" ? (
                <Button size="sm" variant="outline" disabled={signIn.waitingFor === server.name} onClick={() => signIn.start(server.name)}>
                  {signIn.waitingFor === server.name ? "Waiting…" : "Sign in"}
                </Button>
              ) : server.status === "failed" ? (
                <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>
                  Retry
                </Button>
              ) : null}
            </div>
          ))}
          {signIn.error && <p role="alert" className={cn(NOTE, "py-2 text-destructive-text")}>{signIn.error}</p>}
          <footer className="flex items-center justify-between border-t border-border bg-surface-recessed/40 px-3 py-1.5 text-xs text-subtle-foreground">
            <span>{query.data?.configured ? `${servers.length} set up` : `${ready} of ${servers.length} ready`}</span>
            <Button size="sm" variant="ghost" className="text-subtle-foreground" disabled={query.isFetching} onClick={() => void query.refetch()}>
              {query.isFetching ? "Checking…" : "Refresh"}
            </Button>
          </footer>
        </>
      )}
    </ThreadCard>
  );
}

function Section({ title, rows }: { title: string; rows: readonly (readonly [string, ReactNode] | null)[] }) {
  const shown = rows.filter((row) => row !== null);
  if (!shown.length) return null;
  return (
    <div className="border-t border-border px-3 py-2 text-xs">
      <p className="mb-1 text-subtle-foreground">{title}</p>
      {shown.map(([label, value]) => (
        <div key={label} className="flex min-h-6 items-center justify-between gap-3">
          <span className="shrink-0 text-subtle-foreground">{label}</span>
          <span className="flex min-w-0 items-center gap-1 truncate text-right text-foreground">{value}</span>
        </div>
      ))}
    </div>
  );
}

/** `/status` and `/usage`: the session, where it runs, who is signed in, and how much is left. It reads what the app
 *  already loads (the account status, the harness's own usage on this computer), only while open. Before a thread
 *  exists there is no thread ID or directory yet. */
function StatusCard({ subject, failed = null, onClose }: {
  subject: DraftSession & { threadId: string | null; directory: string | null };
  failed?: ReactNode;
  onClose: () => void;
}) {
  const { providerId, threadId, directory } = subject;
  const harness = useHarnessName(providerId, providerId);
  const status = useCloudroomAccount().data;
  const local = !subject.cloud;
  // Cloud threads sign in with the logins copied from this computer, so its harness usage is theirs too.
  const usage = useSystemProviderUsageLimits({ providerIds: [providerId] }).usage[providerId];
  const project = useSidebarProjects().find(({ id }) => id === subject.projectId);
  const plan = status?.planUsage;
  const creditsLeft = plan && plan.credits !== null ? Math.max(0, Math.floor(plan.creditsLimit - plan.credits)) + Math.floor(plan.extraCredits ?? 0) : null;
  const copyId = threadId && (
    <Button size="icon" variant="ghost" className="size-5 text-subtle-foreground" aria-label="Copy thread ID" onClick={() => void copyToClipboardWithToast(threadId, { successMessage: "Copied thread ID" })}>
      <Icon name="Copy" className="size-3" aria-hidden />
    </Button>
  );
  const ok = usage?.status === "ok" ? usage : null;
  return (
    <ThreadCard icon="Info" title={threadId ? "Status · this thread" : "Status · new thread"} subtitle={`${harness} · ${local ? "Local" : "Cloud"}`} settings="/settings/plugins/accounts" onClose={onClose}>
      {failed}
      <Section title="Session" rows={[
        subject.model ? ["Model", subject.model] : null,
        threadId ? ["Thread ID", <><span className="truncate font-mono">{threadId}</span>{copyId}</>] : null,
      ]} />
      <Section title="Environment" rows={[
        ["Runs", local ? "Local" : "Cloud"],
        ["Project", project?.name ?? "None"],
        directory ? ["Directory", <span className="truncate font-mono" title={directory}>{directory}</span>] : null,
        project?.gitRemoteUrl ? ["Repository", project.gitRemoteUrl] : null,
      ]} />
      <Section title="Account" rows={[
        ["Cloudroom", status?.account ? `${status.account.email}${status.plan ? ` · ${effortName(status.plan)}` : ""}` : "Not signed in"],
        ok?.accountEmail || ok?.planLabel ? [harness, [ok.accountEmail, ok.planLabel].filter(Boolean).join(" · ")] : null,
      ]} />
      <Section title="Usage" rows={[
        ...(ok?.windows ?? []).map((window) => [window.label, `${Math.round(window.usedPercent)}% used`] as const),
        creditsLeft !== null ? ["Cloud Credits", `${creditsLeft.toLocaleString("en-US")} left`] : null,
      ]} />
    </ThreadCard>
  );
}
