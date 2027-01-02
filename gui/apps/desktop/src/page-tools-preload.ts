// The floating bar on the user's own site: comment, draw, tag (docs/scopes/page-tools.md).
// It runs beside the page in its own world and draws in a closed shadow root, so the page can't press its buttons.
import { ipcRenderer, webFrame } from "electron";
import type {
  RoomDesktopPageBar,
  RoomDesktopPageElement,
  RoomDesktopPageToolsEvent,
  RoomDesktopPageToolsState,
} from "@cloudroom/desktop-contract";
import {
  PAGE_TOOLS_EVENT_CHANNEL,
  PAGE_TOOLS_REFRESH_CHANNEL,
  PAGE_TOOLS_STATE_CHANNEL,
} from "./desktop-browser-ipc.js";
import { check, hasInput, watchPage } from "./page-refresh.js";

type Tool = "comment" | "draw" | "tag";
type Point = readonly [x: number, y: number];
/** One line of a drawing, in page coordinates. One picture shows all lines of the same view. */
interface Stroke {
  points: Point[];
  view: string;
  left: number;
  top: number;
}

const MARGIN = 12;
const BAR_HEIGHT = 44;
const SMALL_WIDTH = 66;
const SMALL_HEIGHT = 40;
/** After the last stroke, before its picture goes to the message. */
const DRAWING_REST_MS = 750;
const TIP_DELAY_MS = 350;

// The app's own icons and dark colors. The page has neither its fonts nor its theme.
const ICONS = {
  comment: [
    "M21.5 12C21.5 17.2467 17.2467 21.5 12 21.5C10.3719 21.5 8.8394 21.0904 7.5 20.3687C5.63177 19.362 4.37462 20.2979 3.26592 20.4658C3.09774 20.4913 2.93024 20.4302 2.80997 20.31C2.62741 20.1274 2.59266 19.8451 2.6935 19.6074C3.12865 18.5818 3.5282 16.6382 2.98341 15C2.6698 14.057 2.5 13.0483 2.5 12C2.5 6.75329 6.75329 2.5 12 2.5C17.2467 2.5 21.5 6.75329 21.5 12Z",
    "M8 12h.01M12 12h.01M16 12h.01",
  ],
  draw: [
    "M15.81 5.01a2.25 2.25 0 0 1 3.18 3.18L8 19.19l-3.12.63Q4 20 4.18 19.12l.63-3.12z",
    "M13.4 7.41l3.19 3.19",
    "M13.5 20h6.5",
  ],
  tag: [
    "M15.6 8.4V12.9C15.6 14.39 16.81 15.6 18.3 15.6S21 14.39 21 12.9V12C21 7.03 16.97 3 12 3S3 7.03 3 12s4.03 9 9 9c2.03 0 3.9-.67 5.4-1.8M15.6 12a3.6 3.6 0 1 1-7.2 0 3.6 3.6 0 0 1 7.2 0Z",
  ],
  hide: ["M18 9S13.58 15 12 15 6 9 6 9"],
  save: ["M12 5.5V19", "M18 11S13.58 5 12 5 6 11 6 11"],
};
const DOTS = "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01";

const STYLE = `
* { box-sizing: border-box; margin: 0; }
button, textarea { all: unset; box-sizing: border-box; }
svg { display: block; flex: none; fill: none; stroke: currentColor; stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; }
.layer { position: fixed; inset: 0; overflow: hidden; user-select: none; font: 500 12px/1 Inter, system-ui, sans-serif; color: #c9c9c9; -webkit-font-smoothing: antialiased; }
.layer.on { pointer-events: auto; touch-action: none; cursor: crosshair; }
.layer.draw { cursor: url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path d="M2.5 21.5l1.5-5.800L16.500 3.200a3 3 0 0 1 4.300 4.300L8.300 20z" stroke="#fff" stroke-width="1.500" stroke-linejoin="round"/></svg>',
)}") 2 21, crosshair; }
.ink { position: absolute; left: 0; top: 0; overflow: visible; color: #ff3b30; stroke-width: 4.5; pointer-events: none; }
.outline { position: absolute; border-radius: 6px; box-shadow: 0 0 0 2px #111, 0 0 0 3.5px rgb(255 255 255 / .95); pointer-events: none; }
.outline.hover { background: rgb(0 0 0 / .05); transition: all .1s ease-out; }
.pin { position: absolute; left: var(--pin-left); top: var(--pin-top); display: grid; place-items: center; min-width: 22px; height: 22px; padding: 0 5px; border-radius: 11px; background: #fff; color: #000; font-weight: 700; box-shadow: 0 0 0 2px rgb(0 0 0 / .85); }
.note { position: absolute; display: flex; align-items: flex-end; gap: 4px; width: 264px; max-width: calc(100vw - ${MARGIN * 2}px); padding: 7px 7px 7px 13px; border: 1px solid #2c2c2c; border-radius: 13px; background: #1d1d1d; box-shadow: 0 12px 32px rgb(0 0 0 / .3), 0 2px 6px rgb(0 0 0 / .2); pointer-events: auto; cursor: default; }
.note textarea { flex: 1; min-width: 0; max-height: 100px; padding: 5px 0; overflow-y: auto; font-weight: 400; font-size: 14px; line-height: 18px; color: #ececec; white-space: pre-wrap; overflow-wrap: anywhere; cursor: text; user-select: text; field-sizing: content; }
.note textarea::placeholder { color: #7d7d7d; }
.save { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 14px; background: #333; color: #8a8a8a; transition: background .15s, color .15s; }
.save.ready { background: #fff; color: #000; }
.bar { position: absolute; overflow: hidden; border: 1px solid #2c2c2c; border-radius: 22px; background: #1d1d1d; box-shadow: 0 12px 32px rgb(0 0 0 / .26), 0 2px 6px rgb(0 0 0 / .18); pointer-events: auto; cursor: default; transition: .26s cubic-bezier(.3, .9, .3, 1); transition-property: left, top, width, height, scale, box-shadow; }
.bar.dragging { transition-property: scale, box-shadow; scale: 1.045; box-shadow: 0 22px 44px rgb(0 0 0 / .34), 0 4px 10px rgb(0 0 0 / .22); }
.bar > * { position: absolute; top: 50%; translate: 0 -50%; }
.grip { left: 4px; display: grid; place-items: center; width: 24px; height: 32px; color: #a5a5a5; cursor: grab; touch-action: none; transition: color .15s; }
.grip svg { stroke-width: 2.6; }
.grip:hover, .dragging .grip { color: #fff; }
.dragging, .dragging * { cursor: grabbing !important; }
.tools { right: 48px; display: flex; gap: 2px; }
.line { right: 41px; width: 1px; height: 16px; background: #3a3a3a; }
.tools, .line { transition: opacity .2s .07s; }
.small .tools, .small .line { opacity: 0; visibility: hidden; transition: opacity .1s, visibility 0s .1s; }
.tool { position: relative; display: flex; align-items: center; gap: 6px; height: 32px; padding: 0 14px 0 12px; border-radius: 16px; white-space: nowrap; transition: color .15s; }
.tool:hover { color: #fff; }
.tool[aria-pressed=true] { color: #000; }
.mark { position: absolute; top: 0; height: 32px; border-radius: 16px; background: #fff; opacity: 0; transition: .25s cubic-bezier(.3, .9, .3, 1); }
.hide { right: 5px; display: grid; place-items: center; width: 30px; height: 30px; border-radius: 15px; color: #a5a5a5; transition: color .15s, background .15s; }
.hide:hover { color: #fff; background: rgb(255 255 255 / .1); }
.hide svg { grid-area: 1 / 1; transition: .2s; }
.bar:not(.small) .hide svg:last-child, .small .hide svg:first-child { opacity: 0; scale: .5; }
.small .hide { color: #ececec; }
button:focus-visible { outline: 2px solid #8a8a8a; outline-offset: -2px; }
.tip { position: absolute; translate: -50% 0; padding: 7px 10px; border: 1px solid #2c2c2c; border-radius: 7px; background: #1d1d1d; white-space: nowrap; box-shadow: 0 4px 14px rgb(0 0 0 / .25); }
.update { position: absolute; top: ${MARGIN}px; left: 50%; translate: -50% 0; padding: 11px 16px; border: 1px solid #2c2c2c; border-radius: 18px; background: #1d1d1d; color: #ececec; white-space: nowrap; box-shadow: 0 12px 32px rgb(0 0 0 / .26), 0 2px 6px rgb(0 0 0 / .18); pointer-events: auto; cursor: default; }
.update:hover { background: #2a2a2a; }
[hidden] { display: none !important; }
@media (max-width: 380px) { .tool { padding: 0 8px; } .tool span { display: none; } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

function node<Name extends keyof HTMLElementTagNameMap>(
  name: Name,
  className: string,
  parent: Node,
  attributes: Record<string, string> = {},
): HTMLElementTagNameMap[Name] {
  const element = document.createElement(name);
  element.className = className;
  for (const [key, value] of Object.entries(attributes))
    element.setAttribute(key, value);
  parent.appendChild(element);
  return element;
}

const SVG = "http://www.w3.org/2000/svg";
function drawing(parent: Element, size: number, paths: readonly string[]) {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  if (paths.length > 0) svg.setAttribute("viewBox", "0 0 24 24");
  for (const path of paths) addPath(svg, path);
  return parent.appendChild(svg);
}
function addPath(svg: SVGElement, path: string): SVGPathElement {
  const line = document.createElementNS(SVG, "path");
  line.setAttribute("d", path);
  return svg.appendChild(line);
}

const oneLine = (text: string) => text.replace(/\s+/gu, " ").trim();
const cut = (text: string, length: number) =>
  text.length > length ? `${text.slice(0, length - 1).trimEnd()}…` : text;
const within = (value: number, max: number) =>
  Math.min(Math.max(value, 0), max);

// What the agent needs to find an element in the code.

const textOf = (element: Element) => {
  if (!(element instanceof HTMLElement))
    return oneLine(element.textContent ?? "");
  // A text editor holds what someone typed.
  return element.isContentEditable ? "" : oneLine(element.innerText);
};

const KINDS: Record<string, string | undefined> = {
  a: "link",
  img: "image",
  svg: "image",
};

const labelOf = (element: Element | null | undefined): string =>
  element
    ? (["aria-label", "alt", "title", "placeholder"]
        .map((attribute) => oneLine(element.getAttribute(attribute) ?? ""))
        .find(Boolean) ?? textOf(element))
    : "";

/** Short words for its chip, like "Book a stay" or "Fjord image". */
function nameOf(element: Element): string {
  const own = labelOf(element);
  if (own) return cut(own, 28);
  const { classList, localName, parentElement } = element;
  const kind = KINDS[localName];
  if (!kind) return cut([localName, classList[0]].filter(Boolean).join("."), 28);
  // A picture without a label goes by the words right next to it.
  const near = labelOf(parentElement) || labelOf(parentElement?.parentElement);
  return near && near.length <= 20 ? `${near} ${kind}` : kind;
}

/** Its opening tag, without what someone typed into it. One without an id or a class says little, so it comes with its parent's. */
function htmlOf(element: Element): string {
  const tags = [element];
  const parent = element.parentElement;
  const says = element.id || element.classList.length > 0;
  if (!says && parent && parent !== document.body) tags.unshift(parent);
  return cut(
    tags
      .map((tag) => {
        const isField = tag.matches(
          "input:not([type=submit], [type=button], [type=reset])",
        );
        const values = [...tag.attributes]
          .filter(({ name }) => !isField || name !== "value")
          .map(({ name, value }) => ` ${name}="${cut(value, 120)}"`);
        return `<${tag.localName}${values.join("")}>`;
      })
      .join(""),
    400,
  );
}

/** The shortest path from the element up that matches nothing else on the page. */
function selectorOf(element: Element): string {
  const root = element.getRootNode();
  if (!(root instanceof Document || root instanceof ShadowRoot)) return "";
  let path = "";
  for (let at: Element | null = element; at; at = at.parentElement) {
    const tag = CSS.escape(at.localName);
    const twins = [...(at.parentElement?.children ?? [])].filter(
      (twin) => twin.localName === at?.localName,
    );
    // Generated ids change with every load.
    const step =
      at.id && !/\d{2}|^[:_]|^radix/u.test(at.id)
        ? `#${CSS.escape(at.id)}`
        : twins.length > 1
          ? `${tag}:nth-of-type(${twins.indexOf(at) + 1})`
          : tag;
    path = path ? `${step} > ${path}` : step;
    if (root.querySelectorAll(path).length === 1) break;
  }
  return root instanceof ShadowRoot
    ? `${selectorOf(root.host)} >>> ${path}`
    : path;
}

/** Runs in the page's own world, the only one that sees what React, Vue and Svelte keep on an element. */
const FIND_SOURCE = `((selector) => {
  for (let at = document.querySelector(selector); at; at = at.parentElement) {
    const svelte = at.__svelte_meta?.loc;
    if (svelte?.file) return svelte.file + ":" + svelte.line;
    const vue = at.__vueParentComponent?.type?.__file;
    if (vue) return vue;
    const names = [];
    const key = Object.keys(at).find((name) => name.startsWith("__reactFiber$"));
    for (let fiber = key && at[key]; fiber && names.length < 3; fiber = fiber.return) {
      const name = typeof fiber.type === "function" && (fiber.type.displayName || fiber.type.name);
      if (name && name.length > 2 && names.at(-1) !== name) names.push(name);
    }
    if (names.length) return "React component " + names.join(" in ");
  }
  return "";
})`;

async function describe(element: Element): Promise<RoomDesktopPageElement> {
  const selector = selectorOf(element);
  const source: unknown = await webFrame
    .executeJavaScript(`${FIND_SOURCE}(${JSON.stringify(selector)})`)
    .catch(() => "");
  return {
    name: nameOf(element),
    selector: selector.slice(0, 1000),
    html: htmlOf(element),
    text: cut(textOf(element), 200),
    source: typeof source === "string" ? oneLine(source).slice(0, 300) : "",
  };
}

const send = (event: RoomDesktopPageToolsEvent): Promise<unknown> =>
  ipcRenderer.invoke(PAGE_TOOLS_EVENT_CHANNEL, event).catch(() => undefined);

function createPageTools(first: RoomDesktopPageToolsState) {
  let state = first;
  let spot = first.bar;
  let tool: Tool | null = null;
  let isDragging = false;
  let note: Element | null = null;
  let strokes: Stroke[] = [];
  let stroke: Stroke | null = null;
  /** The last change to the drawing, until its picture is taken. */
  let landing: Stroke | null = null;
  let landingTimer: ReturnType<typeof setTimeout> | undefined;
  let landed = Promise.resolve();
  let isLanding = false;
  /** Goes up when a list inside the page scrolls away under the drawing. */
  let scrolls = 0;
  /** Elements commented on since this page loaded. After a reload, their selectors find them. */
  const commented = new Map<number, WeakRef<Element>>();

  const host = document.createElement("cloudroom-page-tools");
  host.style.cssText =
    "all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;";
  const root = host.attachShadow({ mode: "closed" });
  // A stylesheet object works under any Content-Security-Policy, unlike a style tag.
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [sheet];

  const layer = node("div", "layer", root);
  const ink = drawing(layer, 1, []);
  ink.classList.add("ink");
  const pins = node("div", "", layer);
  const hover = node("div", "outline hover", layer, { hidden: "" });
  const noteOutline = node("div", "outline", layer, { hidden: "" });
  const notePin = node("span", "pin", noteOutline);
  const bar = node("div", "bar", layer, {
    role: "toolbar",
    "aria-label": "Page tools",
  });
  const form = node("form", "note", layer, { hidden: "" });
  const input = node("textarea", "", form, {
    rows: "1",
    maxlength: "4000",
    placeholder: "What should change?",
    "aria-label": "Comment",
  });
  const save = node("button", "save", form, {
    type: "submit",
    "aria-label": "Add comment",
  });
  drawing(save, 16, ICONS.save);
  const tip = node("div", "tip", layer, { hidden: "" });
  const update = node("button", "update", layer, { type: "button", hidden: "" });
  update.textContent = "Updated, refresh";

  const grip = node("button", "grip", bar, { type: "button" });
  drawing(grip, 18, [DOTS]);
  const tools = node("div", "tools", bar);
  const mark = node("i", "mark", tools);
  const buttons = (["comment", "draw", "tag"] as const).map((name) => {
    const button = node("button", "tool", tools, { type: "button" });
    drawing(button, 16, ICONS[name]);
    const label = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    node("span", "", button).textContent = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", () => pick(tool === name ? null : name));
    return { name, button };
  });
  node("i", "line", bar);
  const hide = node("button", "hide", bar, { type: "button" });
  drawing(hide, 16, ICONS.hide);
  drawing(hide, 16, ICONS.draw);

  // The bar.

  // The layer's size, not the window's, which counts a scrollbar.
  const roomFor = (width: number) =>
    Math.max(0, layer.clientWidth - width - MARGIN * 2);
  const roomDown = () =>
    Math.max(0, layer.clientHeight - BAR_HEIGHT - MARGIN * 2);

  function placeBar(): void {
    const full = tools.offsetWidth + 82;
    const own = spot.small ? SMALL_WIDTH : full;
    const left = MARGIN + spot.x * roomFor(own);
    // The small one sits at the bar's end that is nearer to a side. In the middle, that is under the mouse that hid it.
    const isLeft = left + own / 2 < layer.clientWidth / 2 - 1;
    const start = isLeft || !spot.small ? left : left + own - full;
    const barLeft = MARGIN + within(start - MARGIN, roomFor(full));
    const smallLeft =
      spot.small || isLeft ? left : barLeft + full - SMALL_WIDTH;
    const height = spot.hidden ? SMALL_HEIGHT : BAR_HEIGHT;
    const middle = MARGIN + BAR_HEIGHT / 2 + spot.y * roomDown();
    Object.assign(bar.style, {
      left: `${spot.hidden ? smallLeft : barLeft}px`,
      top: `${middle - height / 2}px`,
      width: `${spot.hidden ? SMALL_WIDTH : full}px`,
      height: `${height}px`,
    });
    bar.className = `bar${spot.hidden ? " small" : ""}${isDragging ? " dragging" : ""}`;
    grip.dataset.tip = "Drag to move";
    hide.dataset.tip = spot.hidden ? "Show tools" : "Hide";
    for (const button of [grip, hide])
      button.setAttribute("aria-label", button.dataset.tip ?? "");
    // Hidden means a clean page: its pins and drawing go too.
    for (const extra of [ink, pins])
      extra.toggleAttribute("hidden", spot.hidden);
  }

  function moveBar(next: Partial<RoomDesktopPageBar>): void {
    spot = { ...spot, ...next };
    placeBar();
  }

  grip.addEventListener("pointerdown", (down) => {
    if (down.button !== 0) return;
    down.preventDefault();
    showTip(null);
    grip.setPointerCapture(down.pointerId);
    const box = bar.getBoundingClientRect();
    const offset = {
      x: down.clientX - box.left,
      y: down.clientY - box.top - box.height / 2,
    };
    const drag = new AbortController();
    const share = (value: number, room: number) =>
      room > 0 ? within(value / room, 1) : 0.5;
    grip.addEventListener(
      "pointermove",
      (move) => {
        isDragging = true;
        moveBar({
          small: spot.hidden,
          x: share(move.clientX - offset.x - MARGIN, roomFor(box.width)),
          y: share(
            move.clientY - offset.y - MARGIN - BAR_HEIGHT / 2,
            roomDown(),
          ),
        });
      },
      { signal: drag.signal },
    );
    grip.addEventListener(
      "lostpointercapture",
      () => {
        drag.abort();
        if (!isDragging) return;
        isDragging = false;
        placeBar();
        void send({ type: "bar", bar: spot });
      },
      { signal: drag.signal },
    );
  });
  hide.addEventListener("click", async () => {
    await land();
    showTip(null);
    pick(null);
    moveBar({ hidden: !spot.hidden });
    void send({ type: "bar", bar: spot });
  });

  let tipTimer: ReturnType<typeof setTimeout> | undefined;
  function showTip(button: HTMLElement | null): void {
    clearTimeout(tipTimer);
    tip.hidden = true;
    if (!button) return;
    tipTimer = setTimeout(() => {
      tip.textContent = button.dataset.tip ?? "";
      tip.hidden = false;
      const over = button.getBoundingClientRect();
      const box = bar.getBoundingClientRect();
      const half = tip.offsetWidth / 2 + 4;
      const x = Math.min(
        Math.max(over.left + over.width / 2, half),
        layer.clientWidth - half,
      );
      const above = box.top - tip.offsetHeight - 8;
      tip.style.left = `${x}px`;
      tip.style.top = `${above > 4 ? above : box.bottom + 8}px`;
    }, TIP_DELAY_MS);
  }
  for (const button of [grip, hide]) {
    button.addEventListener("pointerenter", () => {
      if (!isDragging) showTip(button);
    });
    button.addEventListener("pointerleave", () => showTip(null));
  }

  function pick(next: Tool | null): void {
    closeNote();
    outline(hover, null);
    tool = next;
    layer.className = next ? `layer on ${next}` : "layer";
    for (const { name, button } of buttons)
      button.setAttribute("aria-pressed", String(name === next));
    placeMark();
  }

  function placeMark(): void {
    const button = buttons.find(({ name }) => name === tool)?.button;
    mark.style.opacity = button ? "1" : "0";
    if (!button) return;
    mark.style.left = `${button.offsetLeft}px`;
    mark.style.width = `${button.offsetWidth}px`;
  }

  // Comments and tags.

  function elementAt(x: number, y: number): Element | null {
    let found =
      document.elementsFromPoint(x, y).find((element) => element !== host) ??
      null;
    for (;;) {
      const inner: Element | null | undefined =
        found?.shadowRoot?.elementFromPoint(x, y);
      if (!inner || inner === found) break;
      found = inner;
    }
    // A picture or a button is one thing, whatever it is made of.
    found = found?.closest("button, [role=button]") ?? found;
    if (found instanceof SVGElement) found = found.ownerSVGElement ?? found;
    return found === document.documentElement || found === document.body
      ? null
      : found;
  }

  function outline(box: HTMLElement, element: Element | null): void {
    box.hidden = !element?.isConnected;
    if (!element || box.hidden) return;
    const { left, top, right, bottom } = element.getBoundingClientRect();
    const last = layer.clientWidth - 4;
    // It stays in sight around something as wide as the page.
    const edges = [
      Math.min(Math.max(left - 4, 4), last),
      top - 4 < 4 && bottom > 8 ? 4 : top - 4,
      Math.max(Math.min(right + 4, last), 4),
      bottom + 4,
    ] as const;
    Object.assign(box.style, {
      left: `${edges[0]}px`,
      top: `${edges[1]}px`,
      width: `${Math.max(0, edges[2] - edges[0])}px`,
      height: `${Math.max(0, edges[3] - edges[1])}px`,
    });
    // On the corner, or just inside when the corner is at the edge of the page.
    box.style.setProperty("--pin-left", `${Math.max(-11, 3 - edges[0])}px`);
    box.style.setProperty("--pin-top", `${Math.max(-11, 3 - edges[1])}px`);
  }

  function placeNote(): void {
    outline(noteOutline, note);
    form.hidden = noteOutline.hidden;
    if (form.hidden) return;
    notePin.textContent = String(state.nextNumber);
    const box = noteOutline.getBoundingClientRect();
    const under = box.bottom + MARGIN;
    const over = box.top - MARGIN - form.offsetHeight;
    const last = layer.clientHeight - MARGIN - form.offsetHeight;
    form.style.left = `${MARGIN + within(box.left - MARGIN, roomFor(form.offsetWidth))}px`;
    form.style.top = `${under <= last ? under : over >= MARGIN ? over : last}px`;
  }

  function openNote(element: Element): void {
    note = element;
    outline(hover, null);
    placeNote();
    input.focus({ preventScroll: true });
  }

  function closeNote(): void {
    note = null;
    input.value = "";
    save.classList.remove("ready");
    placeNote();
  }

  function saveNote(): void {
    const text = input.value.trim();
    if (!text || !note) return;
    const element = note;
    const number = state.nextNumber;
    commented.set(number, new WeakRef(element));
    // Its pin shows at once. The app's own list follows.
    state = {
      ...state,
      pins: [...state.pins, { number, selector: selectorOf(element) }],
      nextNumber: number + 1,
    };
    closeNote();
    placePins();
    void describe(element).then((described) =>
      send({ type: "comment", text, element: described }),
    );
  }

  function placePins(): void {
    while (pins.childElementCount > state.pins.length)
      pins.lastElementChild?.remove();
    for (const [index, { number, selector }] of state.pins.entries()) {
      const box =
        (pins.children[index] as HTMLElement | undefined) ??
        node("div", "outline", pins);
      const pin = box.firstElementChild ?? node("span", "pin", box);
      pin.textContent = String(number);
      let element = commented.get(number)?.deref() ?? null;
      if (!element?.isConnected) {
        try {
          element = document.querySelector(selector);
        } catch {
          element = null; // Inside a web component, only a fresh element is known.
        }
      }
      outline(box, element);
    }
  }

  function onInput(): void {
    save.classList.toggle("ready", input.value.trim() !== "");
    placeNote();
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    saveNote();
  });

  // Drawing. Strokes are in page coordinates, so they scroll with the page.

  const pointOf = ({ clientX, clientY }: MouseEvent): Point => [
    Math.round(clientX + scrollX),
    Math.round(clientY + scrollY),
  ];

  const lineThrough = (points: readonly Point[]): string => {
    const [first = [0, 0]] = points;
    const last = points.at(-1) ?? first;
    let path = `M${first.join(" ")}`;
    for (const [index, [x, y]] of points.entries()) {
      const next = points[index + 1];
      if (index > 0 && next)
        path += `Q${x} ${y} ${(x + next[0]) / 2} ${(y + next[1]) / 2}`;
    }
    return `${path}L${last.join(" ")}`;
  };

  /** The page these strokes are on. An app changes its pages without a reload. */
  const page = () => location.href.replace(/#(?!!?\/).*$/u, "");

  function landSoon(changed: Stroke): void {
    clearTimeout(landingTimer);
    landing = changed;
    landingTimer = setTimeout(() => void land(), DRAWING_REST_MS);
  }

  /** The app takes a picture of the page with the drawing on it, without the bar. */
  function land(): Promise<void> {
    if (landing) landed = takePicture(landing);
    return landed;
  }
  async function takePicture({ view }: Stroke): Promise<void> {
    clearTimeout(landingTimer);
    landing = null;
    isLanding = true;
    // Not `visibility`: parts of the bar would fade out, right into the picture.
    for (const own of [bar, update]) own.style.opacity = "0";
    showTip(null);
    await new Promise((painted) =>
      requestAnimationFrame(() => requestAnimationFrame(painted)),
    );
    await send({ type: "drawing", view, isEmpty: false });
    isLanding = false;
    for (const own of [bar, update]) own.style.opacity = "";
  }

  function clearDrawing(): void {
    clearTimeout(landingTimer);
    landing = null;
    strokes = [];
    stroke = null;
    ink.replaceChildren();
  }

  function undo(): void {
    const last = strokes.pop();
    if (!last) return;
    ink.lastElementChild?.remove();
    // Back to where it was drawn, like undo in a text. Its picture shows that place.
    scrollTo({ left: last.left, top: last.top, behavior: "instant" });
    if (strokes.some(({ view }) => view === last.view)) landSoon(last);
    else {
      // Nothing left to show there, so its picture goes at once.
      if (landing?.view === last.view) {
        clearTimeout(landingTimer);
        landing = null;
      }
      void landed.then(() =>
        send({ type: "drawing", view: last.view, isEmpty: true }),
      );
    }
  }

  layer.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target !== layer || tool !== "draw") return;
    event.preventDefault();
    clearTimeout(landingTimer);
    layer.setPointerCapture(event.pointerId);
    stroke = {
      points: [pointOf(event)],
      // A reload starts over: it has none of the old strokes.
      view: `${page()} ${performance.timeOrigin} ${Math.round(scrollX)},${Math.round(scrollY)} ${innerWidth}x${innerHeight} ${scrolls}`,
      left: scrollX,
      top: scrollY,
    };
    strokes.push(stroke);
    addPath(ink, lineThrough(stroke.points));
  });
  layer.addEventListener("pointermove", (event) => {
    if (stroke) {
      stroke.points.push(...event.getCoalescedEvents().map(pointOf));
      ink.lastElementChild?.setAttribute("d", lineThrough(stroke.points));
    } else if (tool !== null && tool !== "draw" && !note) {
      const isOnPage = event.target === layer;
      outline(hover, isOnPage ? elementAt(event.clientX, event.clientY) : null);
    }
  });
  layer.addEventListener("lostpointercapture", () => {
    if (stroke) landSoon(stroke);
    stroke = null;
  });
  layer.addEventListener("pointerleave", () => {
    outline(hover, null);
    // On the way to the Send button: the picture must be there first.
    void land();
  });
  layer.addEventListener("click", (event) => {
    if (event.target !== layer) return;
    if (tool !== "comment" && tool !== "tag") return;
    const element = elementAt(event.clientX, event.clientY);
    if (tool === "comment") {
      saveNote(); // A click elsewhere never loses what was typed.
      if (element) openNote(element);
      else closeNote();
    } else if (element) {
      pick(null);
      void describe(element).then((described) =>
        send({ type: "tag", element: described }),
      );
    }
  });
  // The layer lies over the page, so a list inside the page needs a hand to scroll.
  layer.addEventListener(
    "wheel",
    (event) => {
      // First the picture, then the page may move. It takes a blink.
      if (landing || isLanding) {
        event.preventDefault();
        void land();
        return;
      }
      const { clientX, clientY, deltaX, deltaY } = event;
      let at =
        document
          .elementsFromPoint(clientX, clientY)
          .find((element) => element !== host) ?? null;
      while (at && at !== document.scrollingElement) {
        const { overflowX, overflowY } = getComputedStyle(at);
        const isDown = Math.abs(deltaY) >= Math.abs(deltaX);
        if (
          isDown
            ? /auto|scroll/u.test(overflowY) &&
              at.scrollHeight > at.clientHeight
            : /auto|scroll/u.test(overflowX) && at.scrollWidth > at.clientWidth
        ) {
          event.preventDefault();
          at.scrollBy({ left: deltaX, top: deltaY, behavior: "instant" });
          return;
        }
        at = at.parentElement;
      }
    },
    { passive: false },
  );

  // A newer page.

  const loadAgain = () => ipcRenderer.send(PAGE_TOOLS_REFRESH_CHANNEL);
  update.addEventListener("click", loadAgain);
  const isFree = () => tool === null && strokes.length === 0 && !hasInput();
  /** At once, or when the user is done here. Until then, a button. */
  function refresh(): void {
    update.hidden = isFree();
    if (update.hidden) loadAgain();
  }

  // The page around it.

  let frame = 0;
  function follow(): void {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      ink.style.translate = `${-scrollX}px ${-scrollY}px`;
      outline(hover, null);
      placePins();
      placeNote();
    });
  }
  const life = new AbortController();
  const early = { capture: true, signal: life.signal };
  window.addEventListener(
    "scroll",
    ({ target }) => {
      const start = strokes[0]?.points[0];
      if (target instanceof Element && start && !stroke) {
        const { left, top, right, bottom } = target.getBoundingClientRect();
        const [x, y] = [start[0] - scrollX, start[1] - scrollY];
        // What it was drawn on has moved. Its picture is already in the message.
        if (x > left && x < right && y > top && y < bottom) {
          scrolls += 1;
          clearDrawing();
        }
      }
      follow();
    },
    { ...early, passive: true },
  );
  window.addEventListener(
    "resize",
    () => {
      placeBar();
      placeMark();
      follow();
    },
    early,
  );
  function onKey(event: KeyboardEvent): void {
    const isSeen = !spot.hidden && host.style.visibility !== "hidden";
    if (!event.isTrusted || !isSeen) return;
    if (note && event.target === host) {
      if (event.key === "Escape") closeNote();
      else if (event.key === "Enter" && !event.shiftKey && !event.isComposing)
        saveNote();
      else return;
    } else if (tool !== null && event.key === "Escape") pick(null);
    else if (
      tool === "draw" &&
      strokes.length > 0 &&
      (event.metaKey || event.ctrlKey) &&
      !event.shiftKey &&
      event.key.toLowerCase() === "z"
    )
      undo();
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  // The page changes under the pins without any event.
  const watch = setInterval(() => {
    // The server may have stopped meanwhile, so it is asked again.
    if (!update.hidden && isFree()) {
      update.hidden = true;
      void check();
    }
    if (state.pins.length > 0 || note) follow();
    if (strokes[0] && !strokes[0].view.startsWith(`${page()} `)) clearDrawing();
    if (!host.isConnected) document.documentElement.append(host);
  }, 500);

  document.documentElement.append(host);
  placeBar();
  follow();

  return {
    refresh,
    /** Off a page nobody sees, so an agent working there finds only the page. */
    show(isSeen: boolean): void {
      host.style.visibility = isSeen ? "visible" : "hidden";
    },
    /** The page hears no press or key meant for the bar: a menu or dialog open there stays open, and keeps no hold on the cursor. */
    keep(event: Event): void {
      if (event instanceof KeyboardEvent && event.type === "keydown")
        onKey(event);
      const related = event instanceof FocusEvent && event.relatedTarget;
      if (event.target !== host && related !== host) return;
      event.stopImmediatePropagation();
      if (event.type === "input") onInput();
      if (!(event instanceof MouseEvent) || !event.isTrusted) return;
      const { type, clientX, clientY, button, detail } = event;
      const part =
        type === "click" && detail === 0
          ? root.activeElement // Pressed with a key.
          : root.elementFromPoint(clientX, clientY);
      if (!part || form.contains(part)) return;
      // The bar still has to hear it, and the page keeps its focus.
      const copy = new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX,
        clientY,
        button,
        pointerId: event instanceof PointerEvent ? event.pointerId : 0,
      });
      if (!part.dispatchEvent(copy) || type === "mousedown")
        event.preventDefault();
    },
    update(next: RoomDesktopPageToolsState): void {
      const had = state.pins.length > 0 || state.hasDrawing;
      const isSent = had && next.pins.length === 0 && !next.hasDrawing;
      if (state.hasDrawing && !next.hasDrawing) clearDrawing();
      if (next.undos > state.undos && strokes.length > 0) undo();
      for (const number of commented.keys())
        if (!next.pins.some((pin) => pin.number === number))
          commented.delete(number);
      state = next;
      // Back to a page you can click.
      if ((next.bar.hidden && !spot.hidden) || (isSent && !note)) pick(null);
      if (!isDragging) moveBar(next.bar);
      placePins();
    },
    remove(): void {
      clearInterval(watch);
      clearTimeout(landingTimer);
      clearTimeout(tipTimer);
      cancelAnimationFrame(frame);
      life.abort();
      host.remove();
    },
  };
}

let tools: ReturnType<typeof createPageTools> | null = null;
ipcRenderer.on(
  PAGE_TOOLS_STATE_CHANNEL,
  (_event, state: RoomDesktopPageToolsState | null, isSeen: boolean) => {
    if (state === null) {
      tools?.remove();
      tools = null;
    } else if (tools) tools.update(state);
    else tools = createPageTools(state);
    tools?.show(isSeen);
  },
);
ipcRenderer.on(PAGE_TOOLS_REFRESH_CHANNEL, () => void check());
watchPage(() => tools?.refresh());
// Before any script of the page, so these come first.
for (const type of [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "click",
  "dblclick",
  "touchstart",
  "touchend",
  "keydown",
  "keyup",
  "keypress",
  "beforeinput",
  "input",
  "paste",
  "copy",
  "cut",
  "compositionstart",
  "compositionupdate",
  "compositionend",
  "focus",
  "blur",
  "focusin",
  "focusout",
])
  window.addEventListener(type, (event) => tools?.keep(event), true);
