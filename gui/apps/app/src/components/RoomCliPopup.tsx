import { useEffect, useState } from "react";
import { useLocation } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@cloudroom/shared-ui/dialog";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { SUBAGENTS_PROMPT } from "@/components/ActivationChecklist";
import { getPromptDraftAccessor, usePromptDraftHasInput } from "@/hooks/usePromptDraftStorage";
import { getAppSurface } from "@/lib/shell/surface";
import { requestComposerFocus } from "@/lib/composer/registry";
import { useOnboardingOpen, usePlanLoopsPopup, usePopup, usePopupState } from "@/lib/popups";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import { getRootComposeRoutePath } from "@cloudroom/client-core";
import { isVoiceInputBusy } from "@/lib/voice-recording-backup";

/** The new-thread screen stays empty this long first, so it never opens over someone typing or talking. The Loops pop-up
 *  goes first: with an offer, it gets 10 seconds to load. */
const WAIT_MS = 1_000, LOOPS_WAIT_MS = 10_000;

/** Shows people who start agents by hand that agents can control Cloudroom (docs/scopes/onboarding.md#room-cli-pop-up). */
export function RoomCliPopup() {
  const { data, refetch } = usePopupState();
  const { offer } = usePlanLoopsPopup();
  const typed = usePromptDraftHasInput({ kind: "new-thread" });
  const composing = useLocation().pathname === getRootComposeRoutePath() && getAppSurface() === "desktop";
  const onboarding = useOnboardingOpen(), compact = useIsCompactViewport(), byHand = data?.byHand;
  const quiet = composing && !onboarding && !compact && !typed;
  const [waited, setWaited] = useState(false);
  useEffect(() => { if (composing) void refetch(); }, [composing, refetch]);
  useEffect(() => {
    if (!quiet || !byHand) return;
    const timer = setTimeout(() => setWaited(!isVoiceInputBusy()), offer ? LOOPS_WAIT_MS : WAIT_MS);
    return () => { clearTimeout(timer); setWaited(false); };
  }, [quiet, byHand, offer]);
  const popup = usePopup("room_cli", quiet && byHand !== false && (waited || null));
  // Fills the box in place: the project and the Local or Cloud choice stay.
  const close = (tryIt: boolean) => {
    const box = getPromptDraftAccessor({ kind: "new-thread" });
    popup.close(tryIt ? "opened" : undefined);
    if (tryIt) box.setDraft({ text: SUBAGENTS_PROMPT, mentions: [], attachments: [] });
    requestComposerFocus(box.storageKey);
  };
  return (
    <Dialog open={popup.open} onOpenChange={() => close(false)}>
      <DialogContent data-testid="room-cli-popup" overlayClassName="bg-black/45 backdrop-blur-[4px]"
        onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
        className="dark block max-h-[calc(100vh-16px)] w-[960px] max-w-[calc(100vw-72px)] overflow-y-auto rounded-2xl border-foreground/10 bg-composer p-0 text-foreground shadow-[0_40px_120px_rgba(0,0,0,.6)] outline-none sm:rounded-2xl">
        <div className="grid h-[500px] grid-cols-[410px_1fr]">
          <div className="flex flex-col p-9 pb-7">
            <DialogTitle className="-mr-4 text-[41px] leading-[1.06] tracking-[-0.045em] text-[#F5F0E1]/50">
              Let agents control<br />Cloudroom with<br /><span className="text-[#F5F0E1]">room-cli</span>
            </DialogTitle>
            <DialogDescription className="mt-4 text-[15px] leading-[1.55]">You ask. Your agent runs the command.</DialogDescription>
            <div className="mt-3 divide-y divide-foreground/10 rounded-[12px] border border-foreground/10 bg-foreground/[0.03]">
              {EXAMPLES.map(([ask, run]) => (
                <div key={run} className="px-4 pt-[6px] pb-[7px]">
                  <p className="text-[14.5px] leading-[1.45] text-[#F5F0E1]">“{ask}”</p>
                  <p className="mt-0.5 font-mono text-[12px] leading-[1.4] text-muted-foreground/75"><span className="text-foreground/35">&gt;</span> room-cli {run}</p>
                </div>
              ))}
            </div>
            <Button variant="contrast" onClick={() => close(true)} className="mt-auto h-10 w-full rounded-[9px] text-[14px] font-semibold hover:border-transparent hover:bg-foreground/90 hover:text-background">Try it</Button>
            <p className="mt-2.5 text-center text-[11.5px] text-muted-foreground/70">Nothing runs until you press send.</p>
          </div>
          <Stack />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The three things agents do most with room-cli. "Try it" puts a longer version of the first one in the box. */
const EXAMPLES = [["Start 3 agents to check this repo.", "thread spawn"], ["Ask the login thread what’s left.", "thread tell"], ["Check my site every morning at 9.", "loop create"]];
const AGENTS = [
  { id: "acp-antigravity", name: "Antigravity", look: "bg-white text-[#16181d]",
    logo: "text-[#3186FF] [&_[data-provider-logo]]:bg-[radial-gradient(52%_40%_at_36%_4%,#FFD21F_20%,transparent),radial-gradient(48%_46%_at_74%_14%,#FC413D_30%,transparent),radial-gradient(34%_40%_at_20%_46%,#00B95C_25%,transparent),radial-gradient(30%_26%_at_82%_56%,#749BFF_20%,transparent)]" },
  { id: "codex", name: "Codex", look: "bg-black text-white ring-1 ring-white/20 ring-inset" },
  { id: "claude-code", name: "Claude Code", look: "bg-[#D97757] text-[#FFF6EA]" },
  // The app's own copy of each logo: it needs no agent installed.
].map((agent) => ({ ...agent, Logo: getProviderIconInfo("agent", agent.id, { pluginId: agent.id, logoUrl: null }).icon }));

/** The picture: a terminal, and the three agents it started stacked behind it, back to front. */
function Stack() {
  return (
    <div aria-hidden className="relative overflow-hidden bg-background">
      <div className="absolute inset-0 bg-[radial-gradient(300px_260px_at_22%_30%,rgba(217,119,87,.20),transparent_70%),radial-gradient(320px_260px_at_78%_30%,rgba(49,134,255,.20),transparent_70%),radial-gradient(420px_200px_at_40%_100%,rgba(191,255,0,.09),transparent_70%)]" />
      <div className="absolute inset-0 perspective-[1500px] perspective-origin-[50%_40%]">
        <div className="absolute top-[272px] left-[48px] h-[184px] w-[420px] transform-3d" style={{ transform: "rotateX(10deg) rotateY(-19deg) rotateZ(2.5deg)" }}>
          {AGENTS.map(({ id, name, look, logo, Logo }, i) => (
            <div key={id} className={cn("absolute inset-0 rounded-[16px] shadow-[0_24px_50px_rgba(0,0,0,.55)]", look)} style={{ transform: `translate3d(${(3 - i) * 12}px, ${(3 - i) * -90}px, ${(3 - i) * -56}px)` }}>
              <p className="flex h-[79px] items-center gap-4 pl-5 text-[32px] font-semibold tracking-[-0.045em]"><Logo className={cn("size-[52px]", logo)} />{name}</p>
            </div>
          ))}
          <div className="absolute inset-0 overflow-hidden rounded-[10px] bg-[#0b0b0b] font-mono text-[13.5px] whitespace-nowrap shadow-[0_-6px_26px_rgba(0,0,0,.4),0_40px_80px_rgba(0,0,0,.7),0_0_0_1px_rgba(191,255,0,.4)]">
            <div className="flex h-7 items-center gap-1.5 border-b border-foreground/8 px-3.5">{AGENTS.map(({ id }) => <span key={id} className="size-[7px] rounded-full bg-foreground/20" />)}</div>
            <div className="space-y-3 px-3.5 pt-5">
              {["claude-code", "antigravity", "codex"].map((id) => <p key={id}><span className="text-foreground/40">&gt;</span> <b className="font-semibold text-primary">room-cli</b> thread spawn <span className="text-muted-foreground">--provider {id}</span>{id === "codex" && <span className="ml-0.5 inline-block h-[13px] w-[7px] translate-y-[2px] rounded-[1px] bg-foreground/80" />}</p>)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
