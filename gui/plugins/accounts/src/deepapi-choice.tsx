import { useState } from "react";
import type { PluginPendingInteractionProps } from "@cloudroom/plugin-sdk/app";
import { Icon } from "@cloudroom/shared-ui/icon";
import { z } from "zod";

/** Null on the monthly card. The daily one says what DeepAPI used today and how many more credits a yes allows. */
const terms = z.object({ day: z.object({ used: z.number(), step: z.number() }).nullable() });
const mark = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAYFBMVEVtm/JSnfw2dvQaZfhCfe7k7PyVtvYA//+70fkAVap/f/8VXus9hP9VVaovce4AAAApa+z6+/5Qhu87efI0dvQydPOqxPccY+sAf/+GrPTI2foAAP8zdPLb5vxVVf9KevIAPdTkAAAAIHRSTlP/B2IN////Af8DAv8ZA/0A/v//K5LR//8C//8Bpf8DERef51oAAAF8SURBVHjahVPXkoMwDBQ1yRVLssF0+P+/jGRDgnPMnB5CRrtWXQEGuxWILp9bI9bO+YZYTBGB8NsL3JiTNS44D0KBm8JEEQ3fZsP1IGTo2he6cySTEyAQftEFzx9z+FBCf41rRCcg3PqtTXEKBpZMm31NsGKT4EQlWEOeR/E2mIEmOOOlZ+ZlZLb6zE2A8zkAmYUrrxzFSUJAkXa3sDfUWeYyPisgTyuseOiM6TwDhQc5pBnIBobUOET3DO25PWtJogujOiK08MatBelNGVDzcrjhjUvpGjj+sfRBiG7/HRJxTJASRgYQoPM+lPLKDHER8krSD8x3rt7CCEXGNgk0fVfLlG0yl3kflESodUB12NFpsvkxalqkcCrvfE+lsUHcNtmFeZQdekpWJ8ua3N6kF3gZUmnqulUwupyho9J+Sk8Fc+sz6dTqZOhT2UFyu2gvVLuLFiPjGn+cDsdcHM56nN6KWTw9Mq/P+fT+P17ESc7/5zj/JpejXPfzfwIe0D1Pt/g4swAAAABJRU5ErkJggg==";
const style = `
.deep-choice{display:grid;gap:6px;position:relative;padding-left:20px;margin:0 8px;font-size:13px;line-height:18px}
.deep-choice p{margin-left:-20px}
.deep-choice button{display:flex;align-items:center;text-align:left;gap:5px 10px;flex-wrap:wrap;width:fit-content;overflow-wrap:anywhere;color:var(--muted-foreground);cursor:pointer;position:relative}
.deep-choice button:before{content:"";position:absolute;left:-13px;bottom:calc(100% - 12px);height:12px;width:12px;border:solid color-mix(in srgb,var(--foreground) 32%,var(--background));border-width:0 0 1px 1px;border-bottom-left-radius:5px;pointer-events:none}
.deep-choice button:first-of-type:before{height:20px;border-color:#2f70ed}
.deep-choice button:first-of-type:after{content:"";position:absolute;left:-13px;top:0;bottom:-6px;border-left:1px solid color-mix(in srgb,var(--foreground) 32%,var(--background));z-index:0}
.deep-choice b{display:flex;align-items:center;gap:6px;min-width:156px;min-height:24px;padding:2px 8px;border-radius:6px;font-weight:500;color:var(--foreground);background:var(--state-hover);box-shadow:inset 0 0 0 1px var(--border)}
.deep-choice button:first-of-type b{background:#2f70ed;color:white;box-shadow:none}
.deep-choice button:hover b{filter:brightness(.92)}
.deep-choice button:active b{transform:translateY(1px)}
.deep-choice button:focus-visible{outline:2px solid #5e94fb;outline-offset:3px}
`;

export function DeepapiChoice({ interaction, submit }: PluginPendingInteractionProps) {
  const [picked, set] = useState<boolean | null>(null);
  const card = terms.safeParse(interaction.payload);
  if (!card.success) return null;
  const { day } = card.data;
  const choose = async (approve: boolean) => {
    if (picked !== null) return;
    set(approve);
    try { await submit({ approve }); } catch { set(null); }
  };
  return (
    <div className="deep-choice">
      <style>{style}</style>
      {day && <p>DeepAPI used {day.used.toLocaleString()} credits today. Keep going?</p>}
      <button type="button" disabled={picked !== null} onClick={() => void choose(true)}>
        <b><img src={mark} width={16} height={16} alt="" />{day ? "Keep going" : "Use DeepAPI"}</b>
        {day ? `Asks again after ${day.step.toLocaleString()} more` : "Better search, Reddit, YouTube and more · Uses Cloud Credits · 30 days"}
      </button>
      <button type="button" disabled={picked !== null} onClick={() => void choose(false)}>
        <b><Icon name={day ? "X" : "Globe"} style={{ width: 16, height: 16 }} aria-hidden />{day ? "Stop for today" : "Use default tools"}</b>
        {day ? "No extra credits" : "No extra credits · DeepAPI is off for 1–2 weeks"}
      </button>
    </div>
  );
}
