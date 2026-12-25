import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { atom, useAtom } from "jotai";
import { Icon } from "@cloudroom/shared-ui/icon";
import { appToast } from "@/components/ui/app-toast";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { sendCorner } from "@/lib/popups";
import { inNativeApp } from "@/lib/upgrade-prompt";

// The friend invite ticket (docs/scopes/invites.md): right above the sidebar's credits, while they run low. The website
// decides who gets it and what it pays. Its showings and answers are saved on the account, as the corner card `friend`.
const PATH = "/api/v1/cloudroom/invite";
/** What each side gets, in Cloud Credits, once the friend first pays. */
type Offer = { credits: number; friendCredits: number };
/** "asking": the account is deciding. "copied": the link was copied, and the ticket stays until it's closed. */
type Step = "asking" | "open" | "copied" | "done";
// Kept outside the sidebar, which can unmount. Per account, so another account on this computer starts fresh.
const ticketAtom = atom<{ account: string; step: Step } | null>(null);

function useTicketStep() {
  const account = useCloudroomAccount().data?.account?.id ?? null;
  const [saved, setSaved] = useAtom(ticketAtom);
  return { account, step: saved && saved.account === account ? saved.step : null, setSaved };
}

/** The offer while its ticket shows, or null. `low`: this account's credits run low. */
export function useInviteOffer(low: boolean): Offer | null {
  const { account, step, setSaved } = useTicketStep();
  // The app's own server answers from memory and asks the website at most once a day.
  const { data: offer } = useQuery<Offer | null>({
    queryKey: ["cloudroom-invite", account], enabled: low && account !== null && !inNativeApp(), retry: false, staleTime: 10 * 60_000,
    queryFn: async ({ signal }) => {
      const response = await fetchWithAppSurface(PATH, { signal });
      return response.ok ? (await response.json() as { ticket: Offer | null }).ticket : null;
    },
  });
  const wants = low && Boolean(offer) && step === null;
  useEffect(() => {
    if (!wants || !account) return;
    setSaved({ account, step: "asking" });
    void sendCorner("friend", "", "shown").then((ok) => setSaved({ account, step: ok ? "open" : "done" }));
  }, [wants, account, setSaved]);
  return low && offer && (step === "open" || step === "copied") ? offer : null;
}

/** David's pick (2026-12-21): the paper ticket, "Invite a friend" first, the condition at 16px. The type follows the
 *  ticket's own width, so a narrow sidebar shrinks it. */
export function InviteTicket({ credits, friendCredits }: Offer) {
  const { account, step, setSaved } = useTicketStep();
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const copy = async () => {
    setBusy(true);
    try {
      let url = link;
      if (!url) {
        const response = await fetchWithAppSurface(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
        if (!response.ok) throw new Error();
        url = (await response.json() as { url: string }).url;
        setLink(url);
      }
      if (await copyToClipboardWithToast(url, { successMessage: "Invite link copied" }) && account && step === "open") {
        setSaved({ account, step: "copied" });
        void sendCorner("friend", "", "opened");
      }
    } catch {
      appToast.error("Your invite link could not be made. Please try again.");
    } finally {
      setBusy(false);
    }
  };
  const close = () => {
    if (step === "open") void sendCorner("friend", "", "closed");
    if (account) setSaved({ account, step: "done" });
  };
  // Two notches on the tear line, which sits right above the stub with the buttons.
  const notch = (x: string) => `radial-gradient(circle at ${x} calc(100% - var(--stub)), transparent 8px, #000 8.5px)`;
  return (
    <section data-testid="invite-ticket" aria-label="Invite a friend" className="@container mb-2 duration-300 animate-in fade-in-0 slide-in-from-bottom-2 [filter:drop-shadow(0_4px_10px_rgba(0,0,0,.18))] dark:[filter:drop-shadow(0_10px_18px_rgba(0,0,0,.45))]">
      <div className="rounded-[10px] bg-[#F4EFDF] text-[#111] [--stub:62px] @max-[230px]:[--stub:90px]"
        style={{ WebkitMaskImage: `${notch("0")}, ${notch("100%")}`, WebkitMaskComposite: "source-in", maskComposite: "intersect" }}>
        <div className="px-4 pt-[15px] pb-3">
          <p className="text-[min(36px,12.42cqi)] leading-[1.02] font-extrabold tracking-[-0.06em] whitespace-nowrap">Invite a friend.</p>
          <p className="mt-[3px] text-[min(25.5px,8.8cqi)] leading-[1.15] font-extrabold tracking-[-0.052em] whitespace-nowrap">
            Get <span className="bg-[linear-gradient(transparent_56%,#bfff00_56%,#bfff00_92%,transparent_92%)]">{credits.toLocaleString("en-US")} credits</span>.
          </p>
          <p className="mt-2 text-[clamp(13px,5.52cqi,16px)] leading-[1.375] tracking-[-0.022em] text-pretty text-[#444]">
            When they buy Cloud Credits or any paid plan. <span className="whitespace-nowrap">They get {friendCredits.toLocaleString("en-US")} too.</span>
          </p>
        </div>
        <div className="mx-3 border-t-2 border-dashed border-[#b9b29c]" />
        <div className="flex items-center gap-3 px-4 pt-3 pb-3.5 @max-[230px]:flex-col @max-[230px]:items-stretch @max-[230px]:gap-2">
          <button type="button" disabled={busy} onClick={() => void copy()}
            className="flex h-[34px] min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-[8px] bg-[#111] px-2 text-[13px] font-semibold whitespace-nowrap text-[#F4EFDF] transition-colors outline-none hover:bg-[#2e2e2e] focus-visible:ring-2 focus-visible:ring-[#111] focus-visible:ring-offset-2 focus-visible:ring-offset-[#F4EFDF] disabled:cursor-default @max-[230px]:flex-none">
            {step === "copied" ? <><Icon name="Check" className="size-3.5" aria-hidden />Link copied</> : busy ? "Making your link…" : "Copy invite link"}
          </button>
          <button type="button" onClick={close}
            className="shrink-0 cursor-pointer rounded px-1 text-[12.5px] leading-[18px] text-[#6f6655] underline underline-offset-4 transition-colors outline-none hover:text-[#111] focus-visible:ring-2 focus-visible:ring-[#111]">
            {step === "copied" ? "Done" : "Not now"}
          </button>
        </div>
      </div>
    </section>
  );
}
