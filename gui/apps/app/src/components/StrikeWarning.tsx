import { useRef, useState, type ReactNode } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { emptyPromptDraftState } from "@cloudroom/client-core";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { usePortalScopeProps } from "@cloudroom/shared-ui/lib/portal-scope";
import { canTeleportLocalThread, CURSOR_ONE_WAY, oneWayToLocal } from "@/components/thread/ThreadActionsMenu";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { useTeleportDirection, useTeleportLocal } from "@/hooks/queries/cloudroom-queries";
import { useThread } from "@/hooks/queries/thread-queries";
import { useBrowserDimmingModal } from "@/hooks/useBrowserDimmingModal";
import { useThisComputer } from "@/hooks/useHostDaemon";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import { useLocalHandoff, usePopupSlot, useStrikeWarning, type LocalHandoff } from "@/lib/popups";
import { useSetRootComposeProjectId } from "@/lib/root-compose-selection";
import { getRootComposeRoutePath, getThreadRoutePath } from "@/lib/route-paths";
import { sdk } from "@/lib/sdk";
import { getThreadDisplayTitle } from "@/lib/thread-title";

const TERMS_URL = "https://www.cloudroom.dev/terms";

// The Uncensored harness icon (gui/plugins/provider-uncensored/icons/uncensored.svg).
const UncensoredIcon = () => (
  <svg viewBox="2 1.7 20 20" fill="currentColor" className="size-[18px]" aria-hidden="true">
    <path fillRule="evenodd" d="M12 6.2a7.4 7.4 0 1 0 0 14.8a7.4 7.4 0 1 0 0-14.8ZM7.3 11.2L11 13C10.9 14.6 9.9 15.3 8.9 15.1C7.6 14.9 7 13.3 7.3 11.2ZM16.7 11.2L13 13C13.1 14.6 14.1 15.3 15.1 15.1C16.4 14.9 17 13.3 16.7 11.2ZM7.5 16.2C9 20 15 20 16.5 16.2C13.6 17.5 10.4 17.5 7.5 16.2Z" />
    <path d="M3.6 2.4C3.5 5.6 4.3 8.2 6 10.2L9.8 6.9C7.3 6.4 5 5 3.6 2.4Z" />
    <path d="M20.4 2.4C20.5 5.6 19.7 8.2 18 10.2L14.2 6.9C16.7 6.4 19 5 20.4 2.4Z" />
  </svg>
);

// What a ban takes away (hard strike) vs what a soft-strike block affects.
const LOSSES: [ReactNode, string, string][] = [
  [<Icon key="cloud" name="Cloud" className="size-[18px]" aria-hidden />, "Cloud", "every thread stops"],
  [<UncensoredIcon key="uncensored" />, "Uncensored", "every model"],
  [<Icon key="money" name="CreditCard" className="size-[18px]" aria-hidden />, "Your money", "no refund"],
];
const SOFT_EFFECTS: [ReactNode, string, string][] = [
  [<UncensoredIcon key="uncensored" />, "Uncensored", "turned off on next violation"],
  [<Icon key="cloud" name="Cloud" className="size-[18px]" aria-hidden />, "Account & Cloud", "stay active"],
];

const when = (at: number) => new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const stay = (event: Event) => event.preventDefault();

async function lastUserPrompt(threadId: string): Promise<string> {
  const timeline = await sdk.threads.timeline({ threadId }).catch(() => null);
  const rows = timeline?.rows ?? [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (row?.kind === "conversation" && row.role === "user" && row.text.trim()) return row.text.trim();
  }
  return "";
}

function LocalHandoffBand({ handoff, dismiss }: { handoff: LocalHandoff; dismiss: () => void }) {
  const scope = usePortalScopeProps();
  const navigate = useRouteNavigate();
  const setRootComposeProjectId = useSetRootComposeProjectId();
  const computer = useThisComputer();
  const machine = computer.replace(/^this\s+/i, "");
  const threadId = handoff.threadId ?? "";
  const threadQuery = useThread(threadId);
  const thread = threadQuery.data ?? null;
  const canTeleport = Boolean(thread && canTeleportLocalThread(thread));
  const movingToLocal = useTeleportDirection(thread ?? { id: threadId }) === "local";
  const openThread = () => {
    if (thread) navigate(getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id }));
  };
  const teleport = useTeleportLocal(threadId, thread ? {
    threadName: getThreadDisplayTitle(thread),
    computer,
    openThread,
  } : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const switchToLocal = async () => {
    if (!thread) { dismiss(); return; }
    if (thread.executionTarget === "local") {
      dismiss();
      openThread();
      return;
    }
    if (canTeleport) {
      if (!movingToLocal) teleport.mutate();
      dismiss();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const text = await lastUserPrompt(thread.id);
      if (text) getPromptDraftAccessor({ kind: "new-thread" }).setDraft({ ...emptyPromptDraftState(), text });
      setRootComposeProjectId(thread.projectId);
      dismiss();
      navigate(getRootComposeRoutePath());
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : "Could not switch this thread to Local.");
    } finally {
      setBusy(false);
    }
  };

  const title = handoff.kind === "firewall"
    ? `This network task needs to run on your ${machine}.`
    : `This test needs to run on your ${machine}.`;
  const detail = handoff.kind === "firewall"
    ? `Cloudroom's firewall paused this sandbox after repeated blocked network attempts (${handoff.reason}). Your account isn't banned or limited — move this thread to Local and keep going.`
    : "Live security tests against external URLs can't run from Cloudroom's shared servers. Your account isn't banned or limited — move this thread to Local and keep going.";

  return (
    <DialogPrimitive.Root open onOpenChange={(next) => { if (!next && !busy) dismiss(); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay {...scope} className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[7px] duration-200 animate-in fade-in-0" />
        <DialogPrimitive.Content {...scope} role="dialog" data-testid="local-handoff-band"
          className="fixed inset-x-0 top-1/2 z-[70] max-h-full -translate-y-1/2 overflow-y-auto bg-composer shadow-[0_40px_120px_rgba(0,0,0,.75)] outline-none duration-200 animate-in fade-in-0">
          <div className="h-[3px] bg-amber-400" />
          <div className="mx-auto grid max-w-[1160px] items-center gap-10 px-6 py-10 md:grid-cols-[1.3fr_1fr] md:gap-20 md:px-12 md:py-[60px]">
            <div>
              <p className="text-[12.5px] font-semibold tracking-[0.16em] text-amber-400 uppercase">Run locally instead</p>
              <DialogPrimitive.Title className="mt-4 text-[34px] leading-[1.03] font-semibold tracking-[-0.03em] text-foreground md:text-[54px]">{title}</DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-6 max-w-[540px] text-[17px] leading-[1.55] text-muted-foreground">{detail}</DialogPrimitive.Description>
            </div>
            <div>
              <p className="text-[17px] leading-snug font-medium text-foreground">
                {canTeleport ? "Switch in one click — nothing is lost." : `Continue on your ${machine} in one click.`}
              </p>
              <ul className="mt-5 flex flex-col gap-2">
                <li className="flex h-[52px] items-center gap-3.5 rounded-xl bg-surface-recessed px-4 text-[15px]">
                  <span className="text-muted-foreground"><Icon name="Cloud" className="size-[18px]" aria-hidden /></span>
                  <span className="font-medium text-foreground">Cloud sandbox</span>
                  <span className="ml-auto text-[13px] text-muted-foreground">paused cleanly</span>
                </li>
                <li className="flex h-[52px] items-center gap-3.5 rounded-xl bg-surface-recessed px-4 text-[15px]">
                  <span className="text-amber-400"><Icon name="Laptop" className="size-[18px]" aria-hidden /></span>
                  <span className="font-medium text-foreground">This {machine}</span>
                  <span className="ml-auto text-[13px] text-muted-foreground">{canTeleport ? "keeps chat & files" : "new Local thread"}</span>
                </li>
              </ul>
              {canTeleport && thread && oneWayToLocal(thread) && <p className="mt-4 text-[13px] text-muted-foreground">{CURSOR_ONE_WAY}</p>}
              {error && <p className="mt-4 text-[13px] text-destructive-text">{error}</p>}
              <div className="mt-7 flex items-center gap-6">
                <Button type="button" className="h-11 gap-2 px-6 text-[15px] font-semibold" disabled={busy || (Boolean(handoff.threadId) && threadQuery.isLoading)} onClick={() => void switchToLocal()}>
                  <Icon name="Laptop" className="size-4" aria-hidden />
                  {busy ? "Switching..." : "Switch to Local"}
                </Button>
                <button type="button" disabled={busy} onClick={dismiss} className="text-[14px] text-muted-foreground hover:text-foreground disabled:opacity-50">
                  Stay in Cloud
                </button>
              </div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

// The strike warning banner and calm Cloud-to-Local handoff band (docs/scopes/uncensored.md): full-width band over a
// blurred app. Priority: hard strike > soft-strike 3 warning > handoff band.
export function StrikeWarning() {
  const { strike, softStrike, confirm } = useStrikeWarning();
  const { handoff, dismiss } = useLocalHandoff();
  const active = strike ?? softStrike;
  const isSoft = !strike && Boolean(softStrike);
  const open = active !== null || handoff !== null;
  const banner = useRef<HTMLDivElement>(null);
  const scope = usePortalScopeProps();
  // Takes the one pop-up slot so nothing else opens while it shows. It never waits for the slot itself.
  usePopupSlot("strike", open);
  useBrowserDimmingModal(open);
  if (!active) return handoff ? <LocalHandoffBand handoff={handoff} dismiss={dismiss} /> : null;
  const items = isSoft ? SOFT_EFFECTS : LOSSES;
  return (
    <DialogPrimitive.Root open>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay {...scope} className="fixed inset-0 z-[70] bg-black/45 backdrop-blur-[7px] duration-200 animate-in fade-in-0" />
        {/* Focus lands on the banner, not the button: Enter from someone mid-typing must not confirm it unread. */}
        <DialogPrimitive.Content {...scope} ref={banner} role="alertdialog" data-testid={isSoft ? "soft-strike-warning" : "strike-warning"}
          onEscapeKeyDown={stay} onPointerDownOutside={stay} onInteractOutside={stay}
          onOpenAutoFocus={(event) => { event.preventDefault(); banner.current?.focus(); }}
          className="fixed inset-x-0 top-1/2 z-[70] max-h-full -translate-y-1/2 overflow-y-auto bg-composer shadow-[0_40px_120px_rgba(0,0,0,.75)] outline-none duration-200 animate-in fade-in-0">
          <div className={isSoft ? "h-[3px] bg-amber-400" : "h-[3px] bg-destructive"} />
          <div className="mx-auto grid max-w-[1160px] items-center gap-10 px-6 py-10 md:grid-cols-[1.3fr_1fr] md:gap-20 md:px-12 md:py-[60px]">
            <div>
              <p className={`text-[12.5px] font-semibold tracking-[0.16em] uppercase ${isSoft ? "text-amber-400" : "text-destructive-text"}`}>
                {isSoft ? `Uncensored warning · ${active.step ?? "3 of 4"}` : "Strike 1 of 2"}
              </p>
              <DialogPrimitive.Title className="mt-4 text-[34px] leading-[1.03] font-semibold tracking-[-0.03em] text-foreground md:text-[54px]">
                {isSoft ? "This breaks our Uncensored rules." : "This broke our Terms of Service."}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description className="mt-6 max-w-[540px] text-[17px] leading-[1.55] text-muted-foreground">
                <span className="font-medium text-foreground">{active.label}.</span> On {when(active.at)} {active.detail}.
              </DialogPrimitive.Description>
            </div>
            <div>
              <p className="text-[17px] leading-snug font-medium text-foreground">
                {isSoft ? "One more turns off Uncensored on this account." : "Do it again and this account is banned."}
              </p>
              <ul className="mt-5 flex flex-col gap-2">
                {items.map(([icon, label, note], idx) => (
                  <li key={label} className="flex h-[52px] items-center gap-3.5 rounded-xl bg-surface-recessed px-4 text-[15px]">
                    <span className={isSoft ? (idx === 0 ? "text-amber-400" : "text-muted-foreground") : "text-destructive-text"}>{icon}</span>
                    <span className="font-medium text-foreground">{label}</span>
                    <span className="ml-auto text-[13px] text-muted-foreground">{note}</span>
                  </li>
                ))}
              </ul>
              <div className="mt-7 flex items-center gap-6">
                <Button type="button" variant={isSoft ? "default" : "destructive"} className="h-11 px-6 text-[15px] font-semibold" onClick={confirm}>I understand</Button>
                <a href={TERMS_URL} target="_blank" rel="noreferrer" className="text-[13px] text-muted-foreground underline underline-offset-4 hover:text-foreground">Read the Terms</a>
              </div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
