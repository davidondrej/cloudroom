import { COMPUTER } from "@cloudroom/domain";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { SettingsSection } from "@/components/ui/settings-section.js";
import { useImportConductorExport, useImportSessions, useNativeSessions } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { usePathPickerHost } from "@/hooks/useLocalPathPicker";
import { getProviderIconInfo, getProviderIconTintStyle } from "@/lib/provider-icon";

export const DAY_MS = 86_400_000;
const APPS = [
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["pi", "Pi"],
  ["acp-antigravity", "Antigravity"],
  ["acp-opencode", "OpenCode"],
  ["acp-cursor", "Cursor"],
  ["acp-hermes-agent", "Hermes"],
  ["t3code", "T3 Code"],
  ["conductor", "Conductor"],
] as const;
const TEXT_ONLY_APPS = new Set<Harness>(["acp-hermes-agent", "acp-antigravity", "acp-cursor"]);
export const RANGES = [["last 7 days", 7], ["last 30 days", 30], ["all time", null]] as const;
export const PALETTE = {
  "--ic-ink": "var(--ob-ink, var(--foreground))",
  "--ic-card": "var(--ob-card, var(--card))",
  "--ic-muted": "var(--ob-muted, var(--muted-foreground))",
  "--ic-lime": "var(--ob-lime, var(--primary))",
  "--ic-bg": "var(--ob-bg, var(--background))",
} as CSSProperties;
export const CARD = "border-[1.5px] border-(--ic-ink) bg-(--ic-card) px-6 py-5 text-(--ic-ink) shadow-[6px_6px_0_var(--ic-lime)]";
export const BUTTON = "inline-flex h-[46px] items-center justify-center gap-2 bg-(--ic-ink) px-6 text-[15px] font-semibold whitespace-nowrap text-(--ic-bg) transition-opacity hover:opacity-90 disabled:opacity-40";
const CHIP = "mx-0.5 my-1 inline-flex items-center gap-2 border-[1.5px] border-(--ic-ink) bg-(--ic-card) px-3 py-0.5 align-middle font-semibold whitespace-nowrap shadow-[inset_0_-5px_0_var(--ic-lime)] hover:bg-(--ic-bg)";

type Harness = (typeof APPS)[number][0];

// Conductor is not an agent in Cloudroom, so it has no provider icon to look up.
const ConductorLogo = ({ className }: { className?: string }) => (
  <svg viewBox="0 0 410 410" fill="currentColor" fillRule="evenodd" className={className} aria-hidden>
    <path d="M53 25h302a28 28 0 0 1 28 28v302a28 28 0 0 1-28 28H53a28 28 0 0 1-28-28V53a28 28 0 0 1 28-28zM155 88v34h123V88zM131 137v34h50v-34zM228 137v34h50v-34zM131 185v34h50v-34zM131 234v34h50v-34zM228 234v34h50v-34zM155 284v34h98v-34z" />
  </svg>
);

function AppLogo({ id }: { id: Harness }) {
  const provider = useSystemProviders().data?.find((entry) => entry.id === id);
  if (id === "conductor") return <span className="flex shrink-0"><ConductorLogo className="size-5" /></span>;
  const Logo = getProviderIconInfo("agent", id, provider ?? null).icon;
  return <span className="flex shrink-0" style={provider && getProviderIconTintStyle(provider)}><Logo className="size-5" /></span>;
}

export function Chip({ children, menu, className = CHIP, disabled }: { children: ReactNode; menu: ReactNode; className?: string; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={className} disabled={disabled}>
          {children}
          <Icon name="ChevronDown" className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">{menu}</DropdownMenuContent>
    </DropdownMenu>
  );
}

const chatCount = (n: number) => `${n} chat${n === 1 ? "" : "s"}`;

function reportImport({ imported, skipped }: { imported: unknown[]; skipped: { reason: string }[] }) {
  appToast.success(`Imported ${chatCount(imported.length)}`);
  if (skipped.length) appToast.error(`${skipped.length} skipped. First reason: ${skipped[0]!.reason}`);
}

function ConductorExport({ onStart }: { onStart?: () => void }) {
  const { canUseNativeFolderPicker, clientHostId, hostId } = usePathPickerHost();
  const importExport = useImportConductorExport();
  if (!canUseNativeFolderPicker || !hostId || !clientHostId) return null;
  const start = () => importExport.mutateAsync({ hostId, clientHostId, onPicked: onStart }).then(
    (result) => { if (result) reportImport(result); },
    (error: Error) => appToast.error(error.message),
  );
  return (
    <button type="button" style={PALETTE} disabled={importExport.isPending} onClick={start} className="mt-4 block text-sm text-(--ic-muted) underline-offset-4 hover:underline disabled:opacity-60">
      {importExport.isPending ? "Importing your Conductor Cloud export… This can take minutes, and it keeps going if you leave this screen." : "Import a Conductor Cloud export (the unzipped folder)"}
    </button>
  );
}

export function ImportChats({ onStart, empty, alwaysOfferExport }: { onStart?: () => void; empty?: ReactNode; alwaysOfferExport?: boolean }) {
  const scan = useNativeSessions();
  const importSessions = useImportSessions();
  const { localHostId } = useHostDaemon();
  const [days, setDays] = useState<number | null>(30);
  const [off, setOff] = useState<Set<Harness>>(new Set());
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [showSearch, setShowSearch] = useState(false);
  useEffect(() => {
    if (scan.end) return;
    const timer = setTimeout(() => setShowSearch(true), 150);
    return () => clearTimeout(timer);
  }, [scan.end]);

  const retry = <button type="button" className="font-medium underline" disabled={scan.isFetching} onClick={() => void scan.refetch()}>
    {scan.isFetching ? "Checking…" : "Retry"}
  </button>;
  if (scan.error && (!scan.end || scan.empty)) return <p role="alert" className="text-sm text-destructive">{scan.error.message} {retry}</p>;
  const exportLink = (alwaysOfferExport || scan.end?.conductorApp) && <ConductorExport onStart={onStart} />;
  // The list refetches after an import and drops what came over, so keep the outcome instead of "Import 0 chats" or "No new agent chats".
  const last = importSessions.isPending ? undefined : importSessions.data;
  const outcome = last && <p role="status" className="text-sm text-(--ic-muted) not-first:mt-3">Last import: imported {chatCount(last.imported.length)}{last.skipped.length > 0 && `, ${last.skipped.length} skipped. First reason: ${last.skipped[0]!.reason}`}</p>;
  if (scan.empty) {
    return <>{outcome ?? empty ?? <p className="text-sm text-(--ic-muted)" style={PALETTE}>No new agent chats on this {COMPUTER}.</p>}{exportLink}</>;
  }

  const cutoff = days === null ? -Infinity : Date.now() - days * DAY_MS;
  const rows = APPS.flatMap(([id, name]) => {
    const source = scan.sources.find(s => s.harness === id);
    if (!source && (scan.end || !showSearch)) return [];
    if (source && !source.sessions.length && !source.error) return [];
    return [{ id, name, error: source?.error, chats: source?.sessions.filter(s => s.updatedAt > cutoff) }];
  });
  const selected = rows.filter(row => !off.has(row.id));
  const count = selected.reduce((sum, row) => sum + (row.chats?.length ?? 0), 0);
  const toggle = (id: Harness) => setOff(current => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const searching = !scan.end;
  const importing = importSessions.isPending;
  const rangeMenu = RANGES.map(([label, value]) => (
    <DropdownMenuItem key={label} onSelect={() => setDays(value)}>
      <Icon name="Check" className={value === days ? "size-3.5" : "size-3.5 opacity-0"} aria-hidden />
      {label[0]!.toUpperCase() + label.slice(1)}
    </DropdownMenuItem>
  ));
  const start = () => {
    if (!localHostId) return appToast.error(`This ${COMPUTER} is not connected yet. Try again in a moment.`);
    const chosen = selected.flatMap(row => (row.chats ?? []).map(chat => ({ ...chat, harness: row.id }))).sort((a, b) => b.updatedAt - a.updatedAt);
    setProgress({ done: 0, total: chosen.length });
    // mutateAsync, not mutate callbacks: the toasts still show after this screen closes.
    importSessions.mutateAsync({ hostId: localHostId, sessions: chosen.map(({ harness, id }) => ({ harness, id })), onProgress: (done) => setProgress((current) => ({ ...current, done })) }).then(
      reportImport,
      (error: Error) => appToast.error(error.message),
    );
    // Big imports take minutes, so the caller can move on while it runs.
    onStart?.();
  };

  return (
    <div style={PALETTE} className="@container/import text-sm text-(--ic-ink)">
      <div className="mb-2 flex flex-wrap items-center gap-2 py-1">
        <span role="status" className="mr-auto flex items-center gap-2 text-[17px] font-semibold tracking-tight tabular-nums @max-[33rem]/import:w-full">
          {searching ? showSearch && <span aria-hidden className="size-[22px] rounded-full border-2 border-foreground/25 border-t-primary motion-safe:animate-spin" />
            : <Icon name="CircleCheck" className="size-6 text-primary" aria-hidden />}
          {searching && !count ? `Searching this ${COMPUTER}` : `${chatCount(count)} ${off.size ? "selected" : "found"}`}
        </span>
        <Chip menu={rangeMenu} disabled={importing} className="flex h-8 items-center gap-2 rounded-md border border-foreground/10 bg-accent px-2.5 font-medium">
          <Icon name="Calendar" className="size-4 text-subtle-foreground" aria-hidden />
          <span className="first-letter:uppercase">{RANGES.find(([, value]) => value === days)![0]}</span>
        </Chip>
        <button type="button" disabled={searching || !count || importing || scan.isFetching || !!scan.error} onClick={start}
          className="h-8 min-w-[132px] rounded-md @max-[33rem]/import:flex-1 bg-primary px-3 font-semibold text-primary-foreground tabular-nums hover:opacity-90 disabled:bg-muted disabled:text-subtle-foreground">
          {importing ? `Importing ${progress.done} of ${progress.total}…` : searching || !count ? "Import chats" : `Import ${chatCount(count)}`}
        </button>
      </div>
      {rows.map(({ id, name, chats, error }, i) => (
        <div key={id} className="flex min-h-[49px] items-center gap-3 border-t border-foreground/10">
          <button type="button" aria-pressed={!off.has(id)} disabled={!chats || !!error || importing} onClick={() => toggle(id)}
            className="flex min-h-12 flex-1 items-center gap-3 text-left text-sm font-medium enabled:hover:text-primary aria-[pressed=false]:opacity-60">
            <AppLogo id={id} />
            <span className="mr-auto">{name}{TEXT_ONLY_APPS.has(id) && <span className="text-xs text-subtle-foreground"> · text only</span>}</span>
            {!chats ? <>
              <span aria-hidden className="import-chat-scan" style={{ animationDelay: `-${i * 0.42}s` }} />
              <span className="text-subtle-foreground @min-[30rem]/import:ml-4">Searching</span>
            </> : !error && <>
              <span className="tabular-nums">{chatCount(chats.length)}</span>
              <span className="grid size-5 place-items-center rounded-full bg-primary/10 text-primary empty:border empty:border-foreground/70 empty:bg-transparent">
                {!off.has(id) && <Icon name="Check" className="size-3.5" aria-hidden />}
              </span>
            </>}
          </button>
          {error && <span role="alert" className="max-w-[65%] text-destructive-text">{error} {retry}</span>}
        </div>
      ))}
      {scan.error && <p role="alert" className="text-destructive-text">{scan.error.message} {retry}</p>}
      {importing && <p className="text-(--ic-muted)">This keeps going if you leave this screen.</p>}
      {outcome}
      {exportLink}
    </div>
  );
}

export function ImportChatsSettingsSection() {
  return (
    <SettingsSection
      title="Import chats"
      description="Bring your Claude Code, Codex, Pi, Antigravity, OpenCode, Cursor, Hermes, T3 Code, and Conductor chats over as Local threads. Claude Code, Codex, Pi, and OpenCode keep their full memory. Antigravity, Cursor, Hermes, and other agents come over as text. Your originals stay untouched."
    >
      <ImportChats alwaysOfferExport />
    </SettingsSection>
  );
}
