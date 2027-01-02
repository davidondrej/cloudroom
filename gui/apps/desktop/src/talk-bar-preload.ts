// The talk bar's page: shows the wave and the words, and lets them edit. See talk-bar.ts.
import { ipcRenderer } from "electron";
import type {
  RoomDesktopTalkBarAction,
  RoomDesktopTalkBarState,
} from "@cloudroom/desktop-contract";
import {
  TALK_BAR_ACTION_CHANNEL,
  TALK_BAR_BOX_CHANNEL,
  TALK_BAR_LEVEL_CHANNEL,
  TALK_BAR_STATE_CHANNEL,
  TALK_BAR_VIEW_CHANNEL,
  type TalkBarBox,
  type TalkBarBoxes,
  type TalkBarView,
} from "./talk-bar-ipc.js";

const svg = (paths: string, width = 1.8) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
/** The Director's own icon ("Rank"). */
const DIRECTOR_ICON = svg(
  '<path d="M12 2.5L13.23 5.8L16.76 5.95L14 8.15L14.94 11.55L12 9.6L9.06 11.55L10 8.15L7.24 5.95L10.77 5.8Z"/><path d="m5 14.5 7 3.25 7-3.25"/><path d="m5 18.25 7 3.25 7-3.25"/>',
);
/** The message box's own icons for a project, Cloud and Local. */
const PROJECT_ICON = svg(
  '<path d="M2.5 7.5A3 3 0 0 1 5.5 4.5h3.2c.8 0 1.55.4 2 1.05l1.1 1.45H18.5a3 3 0 0 1 3 3v7.5a3 3 0 0 1-3 3h-13a3 3 0 0 1-3-3z"/><path d="M2.5 10h19"/>',
);
const CLOUD_ICON = svg(
  '<path d="M17.4776 10.0001C17.485 10 17.4925 10 17.5 10C19.9853 10 22 12.0147 22 14.5C22 16.9853 19.9853 19 17.5 19H7C4.23858 19 2 16.7614 2 14C2 11.4003 3.98398 9.26407 6.52042 9.0227M17.4776 10.0001C17.4924 9.83536 17.5 9.66856 17.5 9.5C17.5 6.46243 15.0376 4 12 4C9.12324 4 6.76233 6.20862 6.52042 9.0227M17.4776 10.0001C17.3753 11.1345 16.9286 12.1696 16.2428 13M6.52042 9.0227C6.67826 9.00768 6.83823 9 7 9C8.12582 9 9.16474 9.37209 10.0005 10"/>',
);
const LOCAL_ICON = svg(
  '<path d="M4 15.5V7.5A3.5 3.5 0 0 1 7.5 4h9A3.5 3.5 0 0 1 20 7.5v8"/><path d="M4 15.5h16l1.55 2.6a1.25 1.25 0 0 1-1.07 1.9H3.52a1.25 1.25 0 0 1-1.07-1.9z"/>',
);
const SENT_ICON = svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>', 2.4);
/** While they talk, a new place shows its name only for a moment. */
const LABEL_MS = 2_000;
/** Cloud is our lime, as in the sidebar, and Local is gray. The Director has its own color. */
const PLACE_COLOR = { cloud: "light-dark(#457500, #bfff00)", local: "#a1a1aa" };
/** A little longer than the page's own transitions. */
const GLIDE_MS = 200;
const OPEN_MS = 110;
/** The pill's way in, with its last pop. */
const ENTER_MS = 480;
/** What fits in the pill. */
const MAX_TEXT_WIDTH = { label: 430, project: 140 };
const BARS = 20;
const BAR = 2.5;
const WAVE_WIDTH = 98;

type Target = RoomDesktopTalkBarState["target"];

window.addEventListener("DOMContentLoaded", () => {
  const find = <E extends HTMLElement>(selector: string) =>
    document.querySelector<E>(selector)!;
  const stack = find("#stack");
  const pill = find("#pill");
  const caption = find("#caption");
  const words = find("#words");
  const box = find<HTMLTextAreaElement>("textarea");
  const note = find("#note");
  const project = find("#project");
  const projectName = find("#project span");
  const icon = find("#icon");
  const canvas = find<HTMLCanvasElement>("canvas");
  const label = find("#label");
  const key = find("kbd");
  const stop = find<HTMLButtonElement>("#stop");

  project.insertAdjacentHTML("afterbegin", PROJECT_ICON);

  /** The open one, and 0 when a note is all there is to show. */
  let id = 0;
  let handsFree = false;
  let failure: string | null = null;
  let state: RoomDesktopTalkBarState | null = null;
  /** Kept between openings, so the pill shows the right icon at once. */
  let target: Target = {
    kind: "director",
    label: "Director",
    icon: null,
    color: null,
    place: null,
    project: null,
  };
  let isEditing = false;
  /** Before this click. The one that starts editing doesn't send too. */
  let wasEditing = false;
  /** Enter or the talk key, before the text was ready. */
  let isSendDue = false;
  let insertKey = 0;
  let labelUntil = 0;
  let loudness = 0;
  let drawn = 0;
  let sentBox = "";
  let following = 0;
  let followUntil = 0;
  let shownAt = 0;
  let enterTimer: ReturnType<typeof setTimeout> | undefined;
  const glides = new Map<HTMLElement, Animation[]>();

  const act = (action: RoomDesktopTalkBarAction) =>
    ipcRenderer.send(TALK_BAR_ACTION_CHANNEL, action);

  /** Tells the window where the mouse counts, and where to put the glass. */
  const report = () => {
    const clear = Number(getComputedStyle(stack).opacity);
    const measure = (one: HTMLElement): TalkBarBox => {
      const { left, top, width, height } = one.getBoundingClientRect();
      const opacity = clear * Number(getComputedStyle(one).opacity);
      return { x: left, y: top, width, height, opacity };
    };
    const words = measure(caption);
    const next: TalkBarBoxes = {
      pill: measure(pill),
      caption: words.opacity === 0 ? null : words,
      isEditable: state?.step === "waiting",
    };
    const text = JSON.stringify(next);
    if (text === sentBox) return;
    sentBox = text;
    ipcRenderer.send(TALK_BAR_BOX_CHANNEL, next);
  };

  /** The glass is another window, so it hears of every frame of a glide. */
  const follow = (ms = GLIDE_MS) => {
    followUntil = Math.max(followUntil, performance.now() + ms + 60);
    if (following !== 0) return;
    const next = () => {
      report();
      following = performance.now() < followUntil ? requestAnimationFrame(next) : 0;
    };
    following = requestAnimationFrame(next);
  };
  const isStill = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isGone = (one: Element) => one.classList.contains("gone");
  const toggle = (one: Element, isShown: boolean) =>
    one.classList.toggle("gone", !isShown);
  /** New content can't glide by itself, so this takes the old size along. */
  const glide = (
    one: HTMLElement,
    side: "width" | "height",
    change: () => void,
  ) => {
    const size = () => (side === "width" ? one.offsetWidth : one.offsetHeight);
    const from = size();
    for (const running of glides.get(one) ?? []) running.cancel();
    change();
    const to = size();
    if (side === "width")
      one.classList.toggle("long", one.scrollWidth > MAX_TEXT_WIDTH[one.id === "label" ? "label" : "project"]);
    const isSame =
      from === to ||
      from === 0 ||
      !document.body.classList.contains("shown") ||
      isStill();
    glides.set(
      one,
      isSame
        ? []
        : [
            one.animate([{ [side]: `${from}px` }, { [side]: `${to}px` }], {
              duration: side === "width" && to > from ? OPEN_MS : GLIDE_MS,
              easing: "cubic-bezier(.3, .7, .2, 1)",
            }),
            ...(side === "width"
              ? [
                  one.animate([{ opacity: 0 }, { opacity: 1 }], {
                    duration: GLIDE_MS,
                    easing: "ease-in",
                  }),
                ]
              : []),
          ],
    );
  };

  const render = () => {
    const step = failure === null ? (state?.step ?? "opening") : "failed";
    const isTalking = step === "opening" || step === "talking";
    const isWaiting = step === "waiting";

    icon.innerHTML =
      step === "sent"
        ? SENT_ICON
        : target.kind === "thread"
          ? { cloud: CLOUD_ICON, local: LOCAL_ICON, none: "" }[
              target.place ?? "none"
            ]
          : target.icon?.startsWith("<svg")
            ? target.icon
            : target.icon === null
              ? DIRECTOR_ICON
              : "";
    if (icon.innerHTML === "") icon.textContent = target.icon;
    document.documentElement.style.setProperty(
      "--tint",
      target.place ? PLACE_COLOR[target.place] : target.color || "#a78bfa",
    );

    const isNamed = isWaiting || Date.now() < labelUntil;
    const text =
      step === "failed" || step === "sent"
        ? (failure ?? state?.note ?? "Sent")
        : step === "sending" ||
            (step === "writing" && (state?.willSend || isSendDue))
          ? "Sending…"
          : step === "writing"
            ? "Writing…"
            : // The project says it already, where there is one.
              isNamed && target.project === null
              ? target.label
              : "";
    // What leaves keeps its text on the way out.
    if (text !== "" && text !== label.textContent)
      glide(label, "width", () => (label.textContent = text));
    toggle(label, text !== "");
    toggle(icon, step !== "failed" && icon.innerHTML !== "");
    const { project: name } = target;
    if (name !== null && name !== projectName.textContent)
      glide(projectName, "width", () => (projectName.textContent = name));
    toggle(
      project,
      name !== null &&
        step !== "failed" &&
        step !== "sent" &&
        (!isTalking || isNamed),
    );
    toggle(canvas, isTalking);
    toggle(stop, isTalking && handsFree);
    toggle(key, isWaiting);
    document.body.classList.toggle(
      "busy",
      step === "writing" || step === "sending",
    );

    const heard = state?.words;
    const hasWords = Boolean(heard && (heard.settled || heard.changing));
    const hasCaption =
      isWaiting || (hasWords && step !== "failed" && step !== "sent");
    const fill = () => {
      words.hidden = isWaiting;
      if (heard && !isWaiting) {
        const changing = document.createElement("span");
        changing.textContent = heard.changing;
        words.replaceChildren(
          heard.settled,
          heard.settled && heard.changing ? " " : "",
          changing,
        );
      }
      box.hidden = !isWaiting;
      note.textContent = isWaiting ? (state?.note ?? "") : "";
      note.hidden = note.textContent === "";
      if (!isWaiting) {
        words.classList.toggle(
          "long",
          words.scrollHeight > words.clientHeight + 1,
        );
        words.scrollTop = words.scrollHeight;
      }
    };
    if (hasCaption && isGone(caption)) fill();
    else if (hasCaption) glide(caption, "height", fill);
    toggle(caption, hasCaption);
    if (isEditing && isWaiting) box.focus();
    follow();
  };

  const submit = () => {
    if (state?.step !== "waiting") {
      // Only queue Enter while the edit box is waiting for its transcript.
      if (state?.step !== "writing" || state.willSend) return;
      isSendDue = true;
      render();
      return;
    }
    const text = box.value.trim();
    isSendDue = false;
    act(text === "" ? { type: "cancel", id } : { type: "send", id, text });
  };
  const edit = () => {
    if (
      id === 0 ||
      isEditing ||
      !state ||
      state.step === "sending" ||
      state.step === "sent"
    )
      return;
    isEditing = true;
    act({ type: "edit", id });
    render();
  };
  const switchTarget = () => {
    if (state) act({ type: "switch", id });
  };

  const draw = () => {
    if (!document.body.classList.contains("shown") || isGone(canvas)) {
      drawn = 0;
      return;
    }
    drawn = requestAnimationFrame(draw);
    const scale = window.devicePixelRatio;
    const width = WAVE_WIDTH;
    const height = canvas.clientHeight;
    canvas.width = width * scale;
    canvas.height = height * scale;
    const paint = canvas.getContext("2d");
    if (!paint) return;
    paint.scale(scale, scale);
    paint.fillStyle = getComputedStyle(canvas).color;
    const time = performance.now() / 1_000;
    const age = isStill() ? Infinity : time - shownAt / 1_000;
    for (let index = 0; index < BARS; index += 1) {
      const edge = Math.sin((Math.PI * (index + 0.5)) / BARS);
      const beat =
        0.6 +
        0.4 *
          Math.sin(time * 9 + index * 1.7) *
          Math.cos(time * 5 - index * 0.9);
      // As it opens, one ripple runs from the middle out to both ends.
      const out = Math.abs(index + 0.5 - BARS / 2) / (BARS / 2);
      const ripple = 0.5 * Math.exp(-(((age - 0.08) * 3.2 - out) ** 2) * 18);
      const tall = Math.max(
        BAR,
        height * Math.min(1, edge * loudness * beat * 1.25 + ripple),
      );
      paint.beginPath();
      paint.roundRect(index * BAR * 2, (height - tall) / 2, BAR, tall, BAR / 2);
      paint.fill();
    }
  };
  const startDrawing = () => {
    if (drawn === 0) drawn = requestAnimationFrame(draw);
  };

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      act({ type: "cancel", id });
    } else if (event.key === "Tab") {
      event.preventDefault();
      switchTarget();
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!event.repeat) submit();
    }
  });
  pill.addEventListener("click", () => {
    if (state?.step === "waiting" && wasEditing) submit();
  });
  // Not on "click": the mouse button counts as another key while they hold the talk key.
  pill.addEventListener("pointerdown", (event) => {
    const target = event.target as Node;
    wasEditing = isEditing;
    if (stop.contains(target)) return;
    if (state?.step === "waiting" && icon.contains(target)) return;
    edit();
  });
  // The box keeps the keyboard.
  pill.addEventListener("mousedown", (event) => event.preventDefault());
  icon.addEventListener("click", (event) => {
    if (state?.step !== "waiting") return;
    event.stopPropagation();
    switchTarget();
  });
  stop.addEventListener("click", (event) => {
    event.stopPropagation();
    act({ type: "send", id, text: null });
  });
  box.addEventListener("focus", edit);
  box.addEventListener("input", () => act({ type: "typed", id, text: box.value }));
  const resized = new ResizeObserver(report);
  resized.observe(pill);
  resized.observe(caption);

  ipcRenderer.on(TALK_BAR_VIEW_CHANNEL, (_event, view: TalkBarView) => {
    if (view.type === "hide") {
      document.body.classList.remove("shown");
      follow();
      return;
    }
    if (view.type === "submit") return submit();
    id = view.id;
    handsFree = view.handsFree;
    failure = view.note;
    state = null;
    isEditing = isSendDue = false;
    insertKey = labelUntil = loudness = 0;
    box.value = "";
    render();
    if (!document.body.classList.contains("shown")) {
      // In its new shape before it shows.
      void stack.offsetWidth;
      shownAt = performance.now();
      document.body.classList.add("enter");
      clearTimeout(enterTimer);
      enterTimer = setTimeout(
        () => document.body.classList.remove("enter"),
        ENTER_MS,
      );
      follow(ENTER_MS);
    }
    document.body.classList.add("shown");
    startDrawing();
  });

  ipcRenderer.on(
    TALK_BAR_STATE_CHANNEL,
    (_event, next: RoomDesktopTalkBarState) => {
      if (next.id !== id) return;
      const { kind, place, project } = next.target;
      if (
        kind === "thread"
          ? place !== null &&
            (place !== state?.target.place || project !== state.target.project)
          : state !== null && state.target.kind !== kind
      ) {
        labelUntil = Date.now() + LABEL_MS;
        setTimeout(render, LABEL_MS + 20);
      }
      state = next;
      target = next.target;
      if (next.insert && next.insert.key > insertKey) {
        insertKey = next.insert.key;
        box.value = next.insert.text;
        box.setSelectionRange(box.value.length, box.value.length);
      }
      render();
      if (next.step === "sending" || next.note) isSendDue = false;
      if (isSendDue && next.step === "waiting") submit();
    },
  );

  ipcRenderer.on(TALK_BAR_LEVEL_CHANNEL, (_event, level: number) => {
    // Up at once, down softly.
    loudness = Math.max(level, loudness * 0.82);
  });
  render();
});
