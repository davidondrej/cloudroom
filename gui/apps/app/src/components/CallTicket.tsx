import { useQuery } from "@tanstack/react-query";
import { Icon } from "@cloudroom/shared-ui/icon";
import { useCorner } from "@cloudroom/shared-ui/lib/corner";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useCloudroomAccount } from "@/hooks/queries/cloudroom-queries";
import { fetchWithAppSurface } from "@/lib/app-surface";
import { openUrlInExternalBrowser } from "@/lib/url-open-routing";

// The call ticket at the top right (docs/scopes/calls.md#the-ticket-in-the-app): an account that pays and has no call
// booked sees it until it books one, and again 30 days after a call. The website decides who is owed it and gives the
// booking link. The corner module decides when it may show (docs/scopes/corner-cards.md): closing or clicking it
// hides it for 3 days.
type Ticket = { link: string; plan: string; again: boolean };

export function CallTicket() {
  const plan = useCloudroomAccount().data?.plan;
  // The app's own server answers from memory and asks the website at most once an hour.
  const { data: ticket } = useQuery<Ticket | null>({
    queryKey: ["cloudroom-call-ticket", plan ?? null], enabled: Boolean(plan), retry: false, staleTime: 10 * 60_000,
    queryFn: async ({ signal }) => {
      const response = await fetchWithAppSurface("/api/v1/cloudroom/call-ticket", { signal });
      return response.ok ? (await response.json() as { ticket: Ticket | null }).ticket : null;
    },
  });
  const corner = useCorner("call", ticket ? (ticket.again ? "again" : "first") : null);
  if (!corner || !ticket) return null;
  return (
    <div data-testid="call-ticket" style={{ ...corner.style, filter: "drop-shadow(0 18px 26px rgba(0,0,0,.6)) drop-shadow(0 2px 5px rgba(0,0,0,.5))" }} className={cn(corner.className, "h-[196px] w-[376px]")}>
      {/* A paper ticket: the two notches sit on the tear line between the ticket and its stub. */}
      <div className="relative size-full rounded-[10px] bg-[#F4EFDF] text-[#111]"
        style={{ WebkitMaskImage: "radial-gradient(circle at 272px 0, transparent 9px, #000 9.5px), radial-gradient(circle at 272px 100%, transparent 9px, #000 9.5px)", WebkitMaskComposite: "source-in", maskComposite: "intersect" }}>
        <button type="button" onClick={() => { corner.answer("opened"); openUrlInExternalBrowser(ticket.link); }}
          className="absolute inset-0 grid cursor-pointer grid-cols-[272px_1fr] rounded-[10px] text-left outline-none focus-visible:ring-2 focus-visible:ring-current focus-visible:ring-inset">
          <span className="relative block px-4 pt-[18px]">
            <span className="block font-mono text-[9.5px] leading-none tracking-[0.15em] text-[#555] uppercase">With the Cloudroom team</span>
            <span className="mt-[7px] block text-[24px] leading-none font-extrabold tracking-[-0.04em] whitespace-nowrap">Your 1:1 call.</span>
            <span className="mt-[12px] flex flex-col gap-[5px] text-[12px] leading-[1.3] text-[#333]">
              <span className="flex items-center gap-[6px] whitespace-nowrap">
                <Icon name="Check" className="size-3 shrink-0 text-[#111]" aria-hidden="true" />
                <span>Help with your setup</span>
              </span>
              <span className="flex items-center gap-[6px] whitespace-nowrap">
                <Icon name="Check" className="size-3 shrink-0 text-[#111]" aria-hidden="true" />
                <span>Tell us what to fix next</span>
              </span>
              <span className="flex items-center gap-[6px] whitespace-nowrap">
                <Icon name="Check" className="size-3 shrink-0 text-[#111]" aria-hidden="true" />
                <span><strong className="font-semibold text-[#111]">+20,000 credits</strong> if you show up</span>
              </span>
            </span>
            <span className="absolute bottom-4 left-4 flex h-8 items-center gap-[7px] rounded-[7px] bg-[#111] px-3.5 text-[12.5px] font-semibold text-[#F4EFDF]">
              Pick a time<Icon name="ArrowRight" className="size-3.5" aria-hidden="true" />
            </span>
          </span>
          <span className="flex flex-col justify-between border-l-2 border-dashed border-[#b9b29c] pt-[46px] pr-2 pb-[16px] pl-3 font-mono text-[9px] leading-[1.45] tracking-[0.06em] whitespace-nowrap text-[#555] uppercase">
            <span className="block">
              <span className="block">Show up for</span>
              <b className="mt-0.5 block text-[28px] leading-none font-normal tracking-normal text-[#111] normal-case italic" style={{ fontFamily: "Georgia, serif" }}>+20k</b>
              <span className="mt-1.5 inline-flex items-center rounded-[3px] bg-[#BFFF00] px-1.5 py-[3px] font-mono text-[8.5px] leading-none font-bold tracking-[0.04em] text-[#111]">$20 CREDITS</span>
            </span>
            <span className="block">30 min<br />Google Meet</span>
          </span>
        </button>
        <button type="button" aria-label="Dismiss" onClick={() => corner.answer("closed")}
          className="absolute top-[12px] right-2.5 flex size-6 cursor-pointer items-center justify-center rounded hover:bg-current/10">
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
