// Runway (docs/scopes/swarm.md): seven lights turn on along the chat box when `/swarm` is in the draft,
// then stay still. On send they take off, and each agent's pill lights up when it starts.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  useComposer,
  type ComposerMention,
} from "@cloudroom/plugin-sdk/app";

const N = 7;
const CHIP = {
  kind: "command",
  trigger: "/",
  name: "swarm",
  source: "command",
  origin: "builtin",
  argumentHint: "<task>",
  label: "swarm",
} as const;
// Cloudroom's own: the user's `/swarm` command or skill, picked from the menu, stays theirs.
const isSwarm = (mention: ComposerMention) =>
  mention.kind === "command" &&
  mention.source === "command" &&
  mention.origin === "builtin" &&
  mention.name === "swarm";

const RUNWAY = `
.swarm-runway { position: absolute; inset: 0 0 auto; height: 0; pointer-events: none; }
.swarm-runway i { position: absolute; top: -1px; left: calc((var(--i) + .5) * 100% / ${N} - 15px); width: 30px; height: 1.5px;
  background: linear-gradient(90deg, transparent, var(--primary), transparent); filter: drop-shadow(0 0 4px var(--primary));
  animation: swarm-on .28s calc(var(--i) * 60ms) backwards ease-out; }
@keyframes swarm-on { from { opacity: 0; transform: scaleX(.2); } }
@media (prefers-reduced-motion: reduce) { .swarm-runway i { animation: none; } }
`;
const LIGHT = `position: fixed; z-index: 70; width: 72px; height: 2px; margin: -1px 0 0 -72px; pointer-events: none;
  transform-origin: 100% 50%; border-radius: 2px; background: linear-gradient(90deg, transparent, var(--primary));
  filter: drop-shadow(0 0 5px var(--primary));`;

/** When a new thread's swarm was sent. The thread's own page, opening next, lights its pills. */
let fresh = 0;

/** For three minutes, each agent pill that appears in this thread lights up once. */
function glow(threadId: string) {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `@keyframes swarm-pill { from { box-shadow: 0 0 0 1px var(--primary), 0 0 16px var(--primary); } }
main:has(form[data-composer-thread="${threadId}"]) [data-subagent-bar] > div:first-child > a { animation: swarm-pill .9s ease-out; }`;
  setTimeout(() => style.remove(), 180_000);
}

/** A sent swarm: the lights leave where the box was for the agent bar. */
function launch(from: DOMRect, pane: DOMRect, threadId: string) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  for (let i = 0; i < N; i++) {
    const x = from.left + (from.width * (i + 0.5)) / N;
    const dx = pane.left + 60 + i * 88 - x;
    const dy = pane.top + 70 - from.top;
    const turn = `rotate(${Math.atan2(dy, dx)}rad)`;
    const light = document.body.appendChild(document.createElement("i"));
    light.style.cssText = `${LIGHT} left: ${x}px; top: ${from.top}px;`;
    light.animate(
      [
        { transform: turn, opacity: 0 },
        { opacity: 1, offset: 0.15 },
        { opacity: 1, offset: 0.8 },
        { transform: `${turn} translateX(${Math.hypot(dx, dy)}px)`, opacity: 0 },
      ],
      { duration: 520, delay: i * 50, easing: "cubic-bezier(.5,0,.3,1)", fill: "backwards" },
    ).onfinish = () => light.remove();
  }
  if (threadId) glow(threadId);
  else fresh = Date.now();
}

/** Renders nothing in its own slot: the lights sit in the chat box, found by the draft's key. */
function Runway() {
  const composer = useComposer();
  const [box, setBox] = useState<HTMLElement | null>(null);
  const asked = useRef<{ at: number; from: DOMRect; pane: DOMRect } | null>(null);
  const { key, scope } = composer;
  const armed = composer.layout !== "compact" && composer.draft.mentions.some(isSwarm);
  const threadId = scope.kind === "thread" ? scope.threadId : "";
  useEffect(() => {
    if (threadId && Date.now() - fresh < 10_000) {
      fresh = 0;
      glow(threadId);
    }
  }, [threadId]);
  useEffect(() => {
    const form = `form[data-promptbox][data-composer-key="${CSS.escape(key)}"]`;
    setBox(armed ? document.querySelector<HTMLElement>(form) : null);
  }, [armed, key]);
  // The host has no "sent" event here. A send is Enter or the send button, then the draft empties or the box leaves.
  useEffect(() => {
    if (!box) return;
    const ask = (event: Event) => {
      const send =
        event instanceof KeyboardEvent
          ? event.key === "Enter" && !event.shiftKey && !event.isComposing
          : (event.target as Element).closest('button[type="submit"]');
      asked.current = send
        ? {
            at: Date.now(),
            from: box.getBoundingClientRect(),
            pane: (box.closest("main") ?? document.body).getBoundingClientRect(),
          }
        : null;
    };
    box.addEventListener("keydown", ask, true);
    box.addEventListener("click", ask, true);
    return () => {
      box.removeEventListener("keydown", ask, true);
      box.removeEventListener("click", ask, true);
      const sent = asked.current;
      asked.current = null;
      if (sent && Date.now() - sent.at < 15_000) launch(sent.from, sent.pane, threadId);
    };
  }, [box, threadId]);
  return box
    ? createPortal(
        <i className="swarm-runway" aria-hidden>
          <style>{RUNWAY}</style>
          {Array.from({ length: N }, (_, i) => (
            <i key={i} style={{ "--i": i } as CSSProperties} />
          ))}
        </i>,
        box,
      )
    : null;
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "swarm",
    scopes: ["thread", "new-thread"],
    banners: [{ id: "runway", chrome: "bare", component: Runway }],
    plusMenu: [
      {
        id: "swarm",
        label: "Swarm",
        description: "Run a team of agents on this task.",
        disabled: ({ draft }) =>
          draft.mentions.some(isSwarm) ||
          /(?:^|\s)\/swarm(?=\s|$)/u.test(draft.text),
        run: ({ composer }) => {
          composer.replace(({ text, mentions }) => ({
            text: `/swarm ${text}`,
            mentions: [
              { ...CHIP, from: 0, to: 6 },
              ...mentions.map((m) => ({ ...m, from: m.from + 7, to: m.to + 7 })),
            ],
          }));
          composer.focus();
        },
      },
    ],
  });
});
