import { cn } from "@cloudroom/shared-ui/lib/utils";
import { formatModelId } from "@/cloud/cloud-api";
import { useLockedModels } from "@/hooks/queries/cloudroom-queries";
import { getProviderIconInfo } from "@/lib/display/provider-icons";

export const CARD_NOISE_BG =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='180' height='180'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.95' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .85 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")";

const card = (glow: string, shine: string, haze: string, shade: string, from: string, mid: string, low: string, to: string) =>
  `radial-gradient(70% 85% at 100% -6%,${glow} 0%,${shine} 15%,${haze} 39%,transparent 71%),radial-gradient(90% 90% at -6% 112%,${shade} 0%,transparent 78%),linear-gradient(155deg,${from},${mid} 40%,${low} 74%,${to})`;
/** Labs by the first word of their models. `logo`: the agent with the same logo. */
const LABS: Record<string, { name: string; logo?: string; background: string }> = {
  GPT: { name: "OpenAI", logo: "codex", background: card("#fff", "#c9ccd4", "rgba(140,146,160,0.5)", "#08090c", "#6d7380", "#474c58", "#2a2e37", "#16181e") },
  Claude: { name: "Anthropic", logo: "claude-code", background: card("#ffe3d4", "#f2a688", "rgba(217,119,87,0.6)", "#2a0f06", "#d97757", "#b85a3b", "#7d3820", "#481d0f") },
  Gemini: { name: "Google", background: card("#e3e9ff", "#a9b8ff", "rgba(112,132,245,0.55)", "#0a0c2e", "#5b74f0", "#4553c9", "#2f3590", "#1a1c55") },
  Kimi: { name: "Moonshot AI", logo: "acp-kimi", background: card("#d2f5ff", "#83ddf8", "rgba(40,176,222,0.6)", "#011824", "#169fcb", "#0c7fa9", "#07587a", "#043850") },
};
const OTHER_LAB = { name: "", background: card("#ece4ff", "#b7a3ee", "rgba(134,108,214,0.5)", "#0f0a20", "#6f58b8", "#503d8e", "#362963", "#1e1639") };
/** The Gemini mark from web/public/logos/gemini.svg. */
const GEMINI = "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81";

/** As the picker lists it: "Claude Opus 5.5", not "Opus 5.5". */
export const lockedModelName = (model: string) => {
  const id = model.replace(/^cloudroom\//u, "");
  return `${id.startsWith("claude-") ? "Claude " : ""}${formatModelId(id)}`;
};
const familyOf = (model: string) => lockedModelName(model).split(/[\s-]/u)[0]!;

function LabLogo({ family }: { family: string }) {
  const agent = LABS[family]?.logo;
  if (agent) {
    const { icon: Logo } = getProviderIconInfo("agent", agent, { logoUrl: null, pluginId: agent });
    return <Logo className="size-[25px] text-white" />;
  }
  if (family === "Gemini") return <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden className="size-[25px]"><path d={GEMINI} /></svg>;
  return <span className="text-[21px] font-[690]">{family.charAt(0)}</span>;
}

/** The right side of the pop-up: the model they picked, one of another lab, and what else they get. */
export function LockedModelCards({ model }: { model: string }) {
  const locked = useLockedModels();
  const models = locked.includes(model) ? locked : [model, ...locked];
  const cards = [model, ...models.filter((entry) => familyOf(entry) !== familyOf(model)).slice(0, 1)];
  const rest = models.filter((entry) => !cards.includes(entry));
  const families = [...new Set(rest.map(familyOf))].filter((name) => !cards.some((entry) => familyOf(entry) === name)).slice(0, 3);
  const more = rest.length - families.length;
  return (
    <>
      <p className="absolute left-[22px] top-[14px] flex h-8 items-center text-[13px] font-[550] tracking-[-0.004em] text-[#b1b3bd]">
        {models.length} more models
      </p>
      {cards.map((entry) => {
        const lab = LABS[familyOf(entry)] ?? OTHER_LAB;
        return (
          <article
            key={entry}
            className="relative min-h-[188px] overflow-hidden rounded-[18px] px-[18px] py-[17px] text-white md:min-h-0"
            style={{ background: lab.background, boxShadow: "inset 0 1px 0 rgba(255,255,255,0.4),inset 0 0 0 1px rgba(255,255,255,0.15)" }}
          >
            <div aria-hidden className="pointer-events-none absolute inset-0 opacity-[0.09] mix-blend-overlay" style={{ backgroundImage: CARD_NOISE_BG }} />
            <span
              className="relative grid size-11 place-items-center rounded-[13px] bg-white/[0.17]"
              style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.22),inset 0 1px 0 rgba(255,255,255,0.25)" }}
            >
              <LabLogo family={familyOf(entry)} />
            </span>
            <h3 className={cn("absolute left-4 m-0 whitespace-nowrap text-[32px] leading-[40px] font-[690] tracking-[-0.045em] text-white", lab.name ? "bottom-[43px]" : "bottom-[18px]")}>
              {lockedModelName(entry)}
            </h3>
            <p className="absolute bottom-[18px] left-[18px] m-0 text-[13.5px] leading-[18px] font-[560] text-white/80">{lab.name}</p>
          </article>
        );
      })}
      {families.length > 0 && (
        <article
          className="flex h-[52px] items-center gap-[9px] rounded-[16px] px-4"
          style={{ background: "linear-gradient(90deg,#15161c,#0d0e13 70%)", boxShadow: "inset 0 2px 8px rgba(0,0,0,0.7),inset 0 0 0 1px rgba(255,255,255,0.055)" }}
        >
          <h4 className="m-0 text-[13.5px] font-[590] tracking-[-0.012em] text-[#d2d3da]">{families.join(", ")}</h4>
          {more > 0 && <small className="ml-auto text-[12.5px] text-[#8b8a97]">+ {more} more</small>}
        </article>
      )}
    </>
  );
}
