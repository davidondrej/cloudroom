import { useEffect, useMemo, useState, type ReactElement } from "react";
import { definePluginApp, experimental_Icon as Icon, type PluginPendingInteractionProps } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@cloudroom/shared-ui/tooltip";
import { GPU_ART } from "./gpu-art.js";
import { MAC_STUDIO } from "./mac-studio.js";
import { APPROVAL_RENDERER_ID, SANDBOX_RESIZE_RENDERER_ID, approvalPayloadSchema, sandboxResizeApprovalPayloadSchema } from "./contract.js";

// Rough cost, two significant digits: 698 → "~700", 20,522 → "~21,000".
const roughly = (value: number) => `~${Number(value.toPrecision(2)).toLocaleString("en-US")}`;
// Shorter, for phones: 20,522 → "~21K".
const compact = (value: number) => `~${new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 2 }).format(value)}`;
const LIME = "var(--primary)";
const PINS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const GRID = [1, 2, 3, 4, 5, 6, 7];
const TRACES = [40, 52, 64, 76, 88, 100, 112, 124];
const EDGE = [584, 602, 620, 638, 656];

// A GPU chip with circuit traces, drawn on the card's right side and faded out under the text.
function ChipArt() {
  return (
    <svg viewBox="0 0 728 168" preserveAspectRatio="xMaxYMid slice" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", maskImage: "linear-gradient(90deg, transparent 38%, black 62%)" }} aria-hidden>
      <g stroke={LIME} strokeWidth={1.4} fill="none" opacity={0.45}>
        {TRACES.map((y, i) => {
          const bend = 548 - i * 9;
          const end = 84 + (y - 84) * 1.9;
          return <path key={`l${y}`} d={`M566 ${y} H${bend} L${bend - Math.abs(end - y)} ${end} H${300 + i * 22}`} />;
        })}
        {TRACES.map((y, i) => <path key={`r${y}`} d={`M674 ${y} H${700 + (i % 3) * 6} L728 ${y + (i - 3.5) * 6}`} />)}
        {EDGE.map((x, i) => <path key={`t${x}`} d={`M${x} 32 V${18 - (i % 2) * 6} L${x + (i - 2) * 10} 0`} />)}
        {EDGE.map((x, i) => <path key={`b${x}`} d={`M${x} 136 V${150 + (i % 2) * 6} L${x + (i - 2) * 10} 168`} />)}
      </g>
      <g fill={LIME}>
        {TRACES.map((y, i) => <circle key={y} cx={300 + i * 22} cy={84 + (y - 84) * 1.9} r={3} />)}
      </g>
      <rect x="566" y="32" width="108" height="104" rx="10" fill="#161616" stroke="rgba(255,255,255,0.18)" />
      {PINS.map((i) => <rect key={`pl${i}`} x={560} y={38 + i * 11} width={6} height={4} fill="#c9a24a" />)}
      {PINS.map((i) => <rect key={`pr${i}`} x={674} y={38 + i * 11} width={6} height={4} fill="#c9a24a" />)}
      <rect x="588" y="52" width="64" height="64" rx="4" fill="color-mix(in oklab, var(--primary) 18%, #0b0b0b)" stroke={LIME} strokeWidth={1.5} />
      <g stroke={LIME} strokeWidth={0.6} opacity={0.5}>
        {GRID.map((k) => <line key={`v${k}`} x1={588 + k * 8} y1={52} x2={588 + k * 8} y2={116} />)}
        {GRID.map((k) => <line key={`h${k}`} x1={588} y1={52 + k * 8} x2={652} y2={52 + k * 8} />)}
      </g>
    </svg>
  );
}

// The real product, on the card's right side. In narrow cards it shrinks, so it never sits under the buttons. "lighten"
// turns the pictures' black into the card's.
function ProductArt({ src }: { src: string }) {
  return (
    <div
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: "min(460px, calc(100% - 250px))", background: `url(${src}) right center / contain no-repeat`, mixBlendMode: "lighten" }}
      aria-hidden
    />
  );
}

// Small print the card has no room for.
function Tip({ text, side, children }: { text: string | undefined; side: "right" | "bottom"; children: ReactElement }) {
  if (!text) return children;
  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>{children}</TooltipTrigger>
        <TooltipContent side={side} align="start" className="border border-border bg-popover text-popover-foreground shadow-md">
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

// Phones get two buttons instead of the card, which filled half their screen (David, 2026-11-13). Same breakpoint as
// the app's own phone layout (Tailwind's md).
const PHONE = "(max-width: 767px)";
function usePhone() {
  const [phone, setPhone] = useState(() => typeof window !== "undefined" && Boolean(window.matchMedia?.(PHONE).matches));
  useEffect(() => {
    const query = window.matchMedia?.(PHONE);
    if (!query) return;
    const change = () => setPhone(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return phone;
}

// Every GPU session asks first and shows what it costs (ADR 0331). Never names the vendor (ADR 0332). The app shows it
// as a card at the end of the chat (isChatCardPluginInteraction): which GPU, what for, and roughly how many credits, on
// the button. Almost no text (David, 2026-12-25): the website keeps the reason to 40 characters, and small print is in
// tooltips.
// Always dark, like hardware, in both themes. Inline styles: the app's Tailwind build doesn't scan plugins, so only
// its shared classes are safe here.
function ApprovalCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(() => approvalPayloadSchema.safeParse(interaction.payload), [interaction.payload]);
  const [busy, setBusy] = useState(false);
  const [submitError, setError] = useState<string | null>(null);
  const phone = usePhone();
  if (!parsed.success)
    return (
      <Button variant="outline" onClick={() => void cancel().catch(() => undefined)}>
        Dismiss invalid request
      </Button>
    );
  const p = parsed.data;
  const error = submitError ?? p.error;
  const mac = p.gpu === "Mac";
  const name = p.name ?? p.gpu;
  const gpu = (p.count ?? 1) > 1 ? `${p.count}× ${name}` : name;
  const decide = async (approve: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await submit({ approve, ...(approve && p.volume ? { volume: p.volume } : {}) });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send your answer. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const escape = (event: { key: string }) => {
    if (event.key === "Escape") void decide(false);
  };
  if (phone && !p.volume && !error)
    return (
      // inline-size containment: the app's slot is a fieldset, which would otherwise widen to fit the whole label.
      <div onKeyDown={escape} style={{ margin: "0 8px", display: "flex", gap: 8, contain: "inline-size" }}>
        <Button type="button" disabled={busy} onClick={() => void decide(true)} style={{ minWidth: 0, flexShrink: 1 }}>
          <Icon name={mac ? "AppleLogo" : "Cpu"} aria-hidden style={{ width: 16, height: 16, flexShrink: 0 }} />
          {/* On narrow phones the GPU name shortens first; the cost always shows. */}
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Approve {gpu}</span>
          <span style={{ flexShrink: 0, marginLeft: -4 }}>· {compact(p.max_credits)} credits</span>
        </Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void decide(false)} style={{ flexShrink: 0 }}>
          Deny
        </Button>
      </div>
    );
  const art = mac ? MAC_STUDIO : GPU_ART[name];
  const storage = p.volume && `${p.volume.credits_per_gb_month} credits per GB per month for “${p.volume.name}”. Storage keeps billing after the GPU stops until you delete the files.`;
  return (
    <div
      onKeyDown={escape}
      style={{ position: "relative", display: "grid", overflow: "hidden", borderRadius: 16, border: "1px solid rgba(255,255,255,0.12)", background: "#0b0b0b", minHeight: 200 }}
    >
      {/* On a phone, this card shows only for an error or storage, and its text takes the full width. */}
      {phone ? null : art ? <ProductArt src={art} /> : <ChipArt />}
      <div style={{ position: "relative", padding: phone ? "22px 24px" : "22px 0 22px 24px", maxWidth: phone ? "100%" : "min(330px, 56%)", display: "flex", flexDirection: "column" }}>
        <p style={{ fontSize: 24, lineHeight: "30px", fontWeight: 700, letterSpacing: -0.3, color: "#fafafa", whiteSpace: "nowrap" }}>{gpu}</p>
        {/* Two lines at most, for an older website or a request from before the limit. */}
        <p style={{ marginTop: 2, fontSize: 15, lineHeight: "22px", color: "rgba(250,250,250,0.6)", display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden" }}>
          {p.purpose}
        </p>
        {p.volume && (
          <Tip text={phone ? undefined : storage} side="right">
            <p style={{ alignSelf: "flex-start", marginTop: 6, fontSize: 13, lineHeight: "20px", color: "rgba(250,250,250,0.45)" }}>
              + {phone ? storage : `${p.volume.credits_per_gb_month}/GB monthly storage`}
            </p>
          </Tip>
        )}
        {error && <p role="alert" style={{ marginTop: 6, fontSize: 13, lineHeight: "20px", color: "#fca5a5" }}>{error}</p>}
        <div style={{ display: "flex", gap: 6, marginTop: "auto", paddingTop: 14 }}>
          <Tip text={p.note} side="bottom">
            <Button type="button" disabled={busy} onClick={() => void decide(true)}>
              Approve · {roughly(p.max_credits)} credits
            </Button>
          </Tip>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void decide(false)} style={{ color: "#fafafa" }}>
            Deny
          </Button>
        </div>
      </div>
    </div>
  );
}

function SandboxResizeCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(() => sandboxResizeApprovalPayloadSchema.safeParse(interaction.payload), [interaction.payload]);
  const [busy, setBusy] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const phone = usePhone();
  if (!parsed.success)
    return (
      <Button variant="outline" onClick={() => void cancel().catch(() => undefined)}>
        Dismiss invalid request
      </Button>
    );
  const p = parsed.data;
  const n = (credits: number) => credits.toLocaleString("en-US");
  // A bigger disk alone shows only the disk.
  const disk = p.target_disk_gb && p.from_disk_gb && p.target_disk_gb > p.from_disk_gb ? p.target_disk_gb : null;
  const compute = !disk || p.target_vcpus !== p.from_vcpus || p.target_memory_gb !== p.from_memory_gb;
  const parts = (cpu: number, ram: string, gb: number | undefined) => [...(compute ? [`${cpu} vCPU`, ram] : []), ...(disk ? [`${gb} GB disk`] : [])].join(" · ");
  const spec = parts(p.target_vcpus, `${p.target_memory_gb} GB RAM`, p.target_disk_gb);
  const fromSpec = parts(p.from_vcpus, `${p.from_memory_gb} GB`, p.from_disk_gb);
  const diskPrice = p.extra_disk_credits_per_day ?? 0;
  const maxCpuPerHr = p.target_vcpus * 500;
  const priceLine = p.extra_ram_credits_per_hour > 0
    ? `Up to ${n(maxCpuPerHr)}/hr busy CPU + ${n(p.extra_ram_credits_per_hour)}/hr RAM`
    : `Up to ${n(maxCpuPerHr)} credits/hr busy CPU`;
  const errorText = submitError ?? p.error ?? null;
  const decide = async (approve: boolean) => {
    setBusy(true);
    setSubmitError(null);
    try {
      await submit({ approve });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Could not resize sandbox. Try again.");
    } finally {
      setBusy(false);
    }
  };
  const escape = (event: { key: string }) => {
    if (event.key === "Escape") void decide(false);
  };
  if (phone)
    return (
      <div onKeyDown={escape} style={{ margin: "0 8px", display: "flex", flexDirection: "column", gap: 6, contain: "inline-size" }}>
        <div style={{ display: "flex", gap: 8 }}>
          <Button type="button" disabled={busy} onClick={() => void decide(true)} style={{ minWidth: 0, flexShrink: 1 }}>
            <Icon name="Cpu" aria-hidden style={{ width: 16, height: 16, flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>Approve {spec}</span>
            {compute && p.extra_ram_credits_per_hour > 0 ? <span style={{ flexShrink: 0, marginLeft: -4 }}>· +{p.extra_ram_credits_per_hour}/hr</span> : null}
            {disk ? <span style={{ flexShrink: 0, marginLeft: -4 }}>· +{n(diskPrice)}/day</span> : null}
          </Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void decide(false)} style={{ flexShrink: 0 }}>
            Deny
          </Button>
        </div>
        {errorText ? <p style={{ fontSize: 12, color: "#f87171" }}>{errorText}</p> : null}
      </div>
    );
  return (
    <div
      onKeyDown={escape}
      style={{ position: "relative", overflow: "hidden", borderRadius: 16, border: "1px solid rgba(255,255,255,0.12)", background: "#0b0b0b", minHeight: 168 }}
    >
      <ChipArt />
      <div style={{ position: "relative", padding: "22px 24px", maxWidth: "min(440px, 64%)", display: "flex", flexDirection: "column", gap: 6 }}>
        <p style={{ fontSize: 22, fontWeight: 700, letterSpacing: -0.3, color: "#fafafa" }}>{spec}</p>
        <p style={{ fontSize: 15, color: "rgba(250,250,250,0.6)" }}>{p.reason}</p>
        {compute ? <p style={{ fontSize: 15, fontWeight: 600, color: LIME }}>{priceLine}</p> : null}
        {disk ? <p style={{ fontSize: 15, fontWeight: 600, color: LIME }}>{n(diskPrice)} credits a day for the disk, awake or asleep</p> : null}
        <p style={{ fontSize: 13, lineHeight: 1.5, color: "rgba(250,250,250,0.6)" }}>
          Upgrades from {fromSpec}. {compute ? `Covers future ${disk ? "CPU and RAM " : ""}resizes up to this size in this thread. ` : null}
          {disk ? "A disk can't shrink: it costs this until you archive or delete the thread. " : null}The sandbox restarts: files and chat stay, running processes stop.
        </p>
        {errorText ? <p style={{ fontSize: 13, lineHeight: 1.4, color: "#f87171" }}>{errorText}</p> : null}
        <div style={{ display: "flex", gap: 6, marginTop: 14 }}>
          <Button type="button" disabled={busy} onClick={() => void decide(true)}>
            Approve
          </Button>
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void decide(false)} style={{ color: "#fafafa" }}>
            Deny
          </Button>
        </div>
      </div>
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.pendingInteraction({ id: APPROVAL_RENDERER_ID, component: ApprovalCard });
  app.slots.pendingInteraction({ id: SANDBOX_RESIZE_RENDERER_ID, component: SandboxResizeCard });
});
