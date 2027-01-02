// Runway (docs/scopes/swarm.md): seven lights turn on along the chat box when `/swarm` is in the draft,
// then stay still while the lead plans. They take off when its first agent starts, and the chat's agents line lights up.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  definePluginApp,
  experimental_useSidebarThreads,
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

/** When each thread's swarm was sent, until its first agent starts. */
const planning = new Map<string, number>();
/** When a new thread's swarm was sent. The thread's own page, opening next, keeps the lights on. */
let fresh = 0;

/** The agents line lights up once as it appears in this thread. */
function glow(threadId: string) {
  const style = document.head.appendChild(document.createElement("style"));
  style.textContent = `@keyframes swarm-line { from { box-shadow: 0 0 0 1px var(--primary), 0 0 16px var(--primary); } }
main:has(form[data-composer-thread="${threadId}"]) [data-subagent-line] { animation: swarm-line .9s ease-out; }`;
  setTimeout(() => style.remove(), 180_000);
}

/** The first agent started: the lights leave the chat box for the agents line above it. */
function launch(box: HTMLElement, threadId: string) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const from = box.getBoundingClientRect();
  const line = (box.closest("[data-split-pane-id], main") ?? document.body)
    .querySelector("[data-subagent-line]")
    ?.getBoundingClientRect();
  for (let i = 0; i < N; i++) {
    const x = from.left + (from.width * (i + 0.5)) / N;
    const dx = (line?.left ?? from.left) + 20 + i * 24 - x;
    const dy = (line?.top ?? from.top - 50) + 14 - from.top;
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
  glow(threadId);
}

/** While the lead plans: done when its first agent starts, or when it stops without one. */
function Planning({ threadId, onDone }: { threadId: string; onDone: (started: boolean) => void }) {
  const { threads } = experimental_useSidebarThreads();
  const sent = planning.get(threadId) ?? 0;
  const started = threads.some(
    (thread) => thread.parentThreadId === threadId && thread.originKind === null && thread.createdAt > sent,
  );
  const lead = threads.find((thread) => thread.id === threadId)?.status;
  const stopped = lead === "idle" || lead === "error";
  useEffect(() => {
    if (!started && !stopped) return;
    // A message just sent, or queued behind another turn, takes a moment to run.
    const timer = setTimeout(() => onDone(started), started ? 0 : 5_000);
    return () => clearTimeout(timer);
  }, [started, stopped]);
  return null;
}

/** Renders nothing in its own slot: the lights sit in the chat box, found by the draft's key. */
function Runway() {
  const composer = useComposer();
  const { key, scope } = composer;
  const threadId = scope.kind === "thread" ? scope.threadId : "";
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [waiting, setWaiting] = useState(planning.has(threadId));
  const asked = useRef(0);
  const compact = composer.layout === "compact";
  const armed = !compact && composer.draft.mentions.some(isSwarm);
  useEffect(() => {
    if (threadId && Date.now() - fresh < 10_000) {
      planning.set(threadId, fresh);
      fresh = 0;
      setWaiting(true);
    }
  }, [threadId]);
  useEffect(() => {
    const form = `form[data-promptbox][data-composer-key="${CSS.escape(key)}"]`;
    const lit = armed || (!compact && planning.has(threadId));
    setBox(lit ? document.querySelector<HTMLElement>(form) : null);
  }, [armed, compact, key, threadId, waiting]);
  // The host has no "sent" event here. A send is Enter or the send button, then the draft empties or the box leaves.
  useEffect(() => {
    if (!armed || !box) return;
    const ask = (event: Event) => {
      const send =
        event instanceof KeyboardEvent
          ? event.key === "Enter" && !event.shiftKey && !event.isComposing
          : (event.target as Element).closest('button[type="submit"]');
      asked.current = send ? Date.now() : 0;
    };
    box.addEventListener("keydown", ask, true);
    box.addEventListener("click", ask, true);
    return () => {
      box.removeEventListener("keydown", ask, true);
      box.removeEventListener("click", ask, true);
      const sent = Date.now() - asked.current < 15_000;
      asked.current = 0;
      if (!sent) return;
      if (threadId) {
        planning.set(threadId, Date.now());
        setWaiting(true);
      } else fresh = Date.now();
    };
  }, [armed, box, threadId]);
  const done = (started: boolean) => {
    planning.delete(threadId);
    setWaiting(false);
    if (started && box) launch(box, threadId);
  };
  return (
    <>
      {waiting ? <Planning threadId={threadId} onDone={done} /> : null}
      {box
        ? createPortal(
            <i className="swarm-runway" aria-hidden>
              <style>{RUNWAY}</style>
              {Array.from({ length: N }, (_, i) => (
                <i key={i} style={{ "--i": i } as CSSProperties} />
              ))}
            </i>,
            box,
          )
        : null}
    </>
  );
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
          /^\s*\/swarm(?=\s|$)/u.test(draft.text),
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
