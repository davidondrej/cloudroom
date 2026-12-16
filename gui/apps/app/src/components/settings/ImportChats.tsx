import { COMPUTER } from "@cloudroom/domain";
import { useState, type CSSProperties, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { SettingsSection } from "@/components/ui/settings-section.js";
import { useImportConductorExport, useImportSessions, useNativeSessions } from "@/hooks/queries/cloudroom-queries";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { usePathPickerHost } from "@/hooks/useLocalPathPicker";
import { getProviderIconInfo, getProviderIconTintStyle } from "@/lib/provider-icon";

export const DAY_MS = 86_400_000;
const APPS = [["claude-code", "Claude Code"], ["codex", "Codex"], ["pi", "Pi"], ["acp-hermes-agent", "Hermes"], ["t3code", "T3 Code"], ["conductor", "Conductor"]] as const;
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

export function Chip({ children, menu }: { children: ReactNode; menu: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className={CHIP}>
          {children}
          <Icon name="ChevronDown" className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">{menu}</DropdownMenuContent>
    </DropdownMenu>
  );
}

function reportImport({ imported, skipped }: { imported: unknown[]; skipped: { reason: string }[] }) {
  appToast.success(`Imported ${imported.length} chat${imported.length === 1 ? "" : "s"}`);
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
  const sessions = useNativeSessions();
  const importSessions = useImportSessions();
  const { localHostId } = useHostDaemon();
  const [days, setDays] = useState<number | null>(30);
  const [off, setOff] = useState<Set<Harness>>(new Set());
  const [progress, setProgress] = useState({ done: 0, total: 0 });

  if (sessions.isPending) return <p className="text-sm text-(--ic-muted)" style={PALETTE}>Looking for chats on this {COMPUTER}…</p>;
  if (sessions.error) return <p role="alert" className="text-sm text-destructive">{sessions.error.message}</p>;
  const list = sessions.data.sessions;
  const warning = sessions.data.t3Error && (
    <p role="alert" className="mb-3 max-w-[640px] text-sm text-destructive">
      {sessions.data.t3Error}{" "}
      <button type="button" className="font-medium underline" disabled={sessions.isFetching} onClick={() => void sessions.refetch()}>
        {sessions.isFetching ? "Checking…" : "Try again"}
      </button>
    </p>
  );
  const exportLink = (alwaysOfferExport || sessions.data.conductorApp) && <ConductorExport onStart={onStart} />;
  const apps = APPS.filter(([id]) => list.some((session) => session.harness === id));
  // The list refetches after an import and drops what came over, so keep the outcome instead of "Import 0 chats" or "No new agent chats".
  const last = importSessions.isPending ? undefined : importSessions.data;
  const outcome = last && <p role="status" className="text-sm text-(--ic-muted) not-first:mt-3">Last import: imported {last.imported.length} chat{last.imported.length === 1 ? "" : "s"}{last.skipped.length > 0 && `, ${last.skipped.length} skipped. First reason: ${last.skipped[0]!.reason}`}</p>;
  if (!apps.length) {
    const noChats = !warning && <p className="text-sm text-(--ic-muted)" style={PALETTE}>No new agent chats on this {COMPUTER}.</p>;
    return <>{warning}{outcome ? <div style={PALETTE} className={CARD}>{outcome}</div> : empty ?? noChats}{exportLink}</>;
  }

  const recent = list.filter((session) => days === null || Date.now() - session.updatedAt < days * DAY_MS);
  const picked = apps.filter(([id]) => !off.has(id));
  const chosen = recent.filter((session) => !off.has(session.harness));
  const count = (id: Harness) => recent.filter((session) => session.harness === id).length;
  const toggle = (id: Harness, on: boolean) => setOff((current) => {
    const next = new Set(current);
    if (on) next.delete(id);
    else next.add(id);
    return next;
  });
  const appMenu = apps.map(([id, name]) => (
    <DropdownMenuCheckboxItem key={id} checked={!off.has(id)} disabled={!off.has(id) && picked.length === 1} onCheckedChange={(on) => toggle(id, on === true)}>
      {name} · {count(id)} chats{id === "acp-hermes-agent" && " · text only"}
    </DropdownMenuCheckboxItem>
  ));
  const rangeMenu = RANGES.map(([label, value]) => (
    <DropdownMenuItem key={label} onSelect={() => setDays(value)}>
      <Icon name="Check" className={value === days ? "size-3.5" : "size-3.5 opacity-0"} aria-hidden />
      {label[0]!.toUpperCase() + label.slice(1)}
    </DropdownMenuItem>
  ));
  const start = () => {
    if (!localHostId) return appToast.error(`This ${COMPUTER} is not connected yet. Try again in a moment.`);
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
    <div style={PALETTE} className={CARD}>
      {warning}
      <p className="text-[21px] leading-[1.85] font-medium">
        Import my{" "}
        {picked.map(([id, name], index) => (
          <span key={id}>
            {index > 0 && (index === picked.length - 1 ? " and " : ", ")}
            <Chip menu={appMenu}><AppLogo id={id} />{name}</Chip>
          </span>
        ))}{" "}
        chats
        <br />
        from the <Chip menu={rangeMenu}>{RANGES.find(([, value]) => value === days)![0]}</Chip>
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <button
          type="button"
          disabled={!chosen.length || importSessions.isPending}
          onClick={start}
          className={BUTTON}
        >
          {importSessions.isPending && <Icon name="Loading" className="size-4 animate-spin" aria-hidden />}
          {importSessions.isPending ? `Importing ${progress.done} of ${progress.total} chats…` : `Import ${chosen.length} chat${chosen.length === 1 ? "" : "s"}`}
        </button>
        <span className="text-sm whitespace-nowrap text-(--ic-muted)">
          {importSessions.isPending ? "This keeps going if you leave this screen." : picked.map(([id, name]) => `${count(id)} ${name}`).join(" · ")}
        </span>
      </div>
      {outcome}
      {exportLink}
    </div>
  );
}

export function ImportChatsSettingsSection() {
  return (
    <SettingsSection
      title="Import chats"
      description="Bring your Claude Code, Codex, Pi, Hermes, T3 Code, and Conductor chats over as Local threads. The agent keeps its full memory. Hermes chats, and T3 Code or Conductor chats from agents other than Claude Code and Codex, come over as text. Your originals stay untouched."
    >
      <ImportChats alwaysOfferExport />
    </SettingsSection>
  );
}
