import {
  findPrivate,
  hidePrivate,
  isStreamerModeOn,
  STREAMER_MASK_FLAG,
  streamerModePattern,
  subscribeStreamerMode,
} from "@cloudroom/shared-ui/lib/streamer-mode";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";

// Streamer mode's on-screen mask (docs/scopes/streamer-mode.md). It finds private text anywhere in the window and
// draws over it. It never changes the text itself, so React, the editor, copying and agents are untouched:
// - the text goes transparent through the CSS Highlight API, in the same task that put it on the page;
// - a faint fill and a small label ("API key", "Email") are drawn as background images of the element around it.
// Hiding never depends on the fill: if a fill is a frame late or misplaced, the text is still invisible.
const NAME = "streamer-mode";
/** An element whose whole text is private. Its value is the label, like "Billing". */
const MARK = "data-streamer-mode-hide";
const IGNORE = "[data-streamer-mode-ignore]";
const HOVER = "data-streamer-mode-hover";
/** What the mask can't read, so it is covered whole until a click shows it. The app's own icons are pictures too, so one
 *  that holds the user's content is marked. */
const MEDIA = `iframe,video,img[${MARK}]`;
const SHOWN = "data-streamer-mode-shown";
const COVERED = `:where(${MEDIA}):not([${SHOWN}])`;
/** Text the system or a field draws, so the mask can't draw over it. */
const ATTRS = ["title", "placeholder"];
const LABELS: Record<string, readonly string[]> = {
  key: ["API key", "Key"],
  password: ["Password"],
  email: ["Email"],
  ip: ["IP address", "IP"],
  hidden: ["Hidden"],
};
const BACKGROUND = ["image", "position", "size", "repeat", "attachment", "origin"].map((part) => `background-${part}`);
const EDITOR = '[contenteditable]:not([contenteditable="false"])';
const EDITABLE = `input,textarea,select,${EDITOR}`;
const CONTROL = 'a[href],button,summary,label,[role="button"],[role="menuitem"],[role="option"],[role="tab"],[role="link"]';

/** A cover: the faint fill, with the words that fit. A picture can't hold an element, so it is a background image. */
const cover = (name: string): string =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg"><style>text{font:500 12px system-ui,sans-serif;fill:#888;text-anchor:middle;dominant-baseline:central}` +
      `.b,.c{display:none}@media(min-width:52px){.a{display:none}.b{display:block}}@media(min-width:150px){.b{display:none}.c{display:block}}` +
      // In a page-long picture the words sit near the top, where they are seen.
      `@media(min-height:1400px){text{transform:translateY(calc(300px - 50%))}}</style><rect width="100%" height="100%" fill="#888" fill-opacity=".14"/>` +
      ["•••", name, `${name} · Click to show`].map((words, index) => `<text class="${"abc"[index]}" x="50%" y="50%">${words}</text>`).join("") +
      `</svg>`,
  )}")`;

type Block = Element | ShadowRoot;
interface Hit {
  range: Range;
  labels: readonly string[];
  text: string;
}
/** The text that flows together in one block, with where each of its text nodes starts in it. */
interface Run {
  text: string;
  nodes: Text[];
  starts: number[];
  gap: boolean;
}
interface Tile {
  host: HTMLElement;
  layers: [image: string, x: number, y: number, w: number, h: number][];
}

/** Every shadow root made since the app started, closed ones too: a diff viewer's text lives in one. */
const shadowRoots = new WeakMap<Element, ShadowRoot>();
let onShadowRoot: ((root: ShadowRoot) => void) | null = null;

/** Starts following the Streamer mode switch. Called once, before the app draws. */
export function installStreamerModeMask(): void {
  // For plugins, which can't import the switch: a notification names nothing while this is set.
  const flag = () => document.documentElement.toggleAttribute("data-streamer-mode", isStreamerModeOn());
  subscribeStreamerMode(flag);
  flag();
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
  const attachShadow = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attachShadow.call(this, init);
    shadowRoots.set(this, root);
    queueMicrotask(() => onShadowRoot?.(root));
    return root;
  };
  (window as unknown as Record<string, unknown>)[STREAMER_MASK_FLAG] = true;
  let stop: (() => void) | null = null;
  let mine: RegExp | null = null;
  const follow = () => {
    const next = streamerModePattern();
    if (isStreamerModeOn() === (stop !== null) && next === mine) return;
    stop?.();
    mine = next;
    stop = isStreamerModeOn() ? startMask(next) : null;
  };
  subscribeStreamerMode(follow);
  follow();
}

function startMask(mine: RegExp | null): () => void {
  const highlight = new Highlight();
  CSS.highlights.set(NAME, highlight);
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(
    `::highlight(${NAME}){color:transparent;-webkit-text-fill-color:transparent;text-shadow:none}` +
      // A selection with no text color of its own keeps the color under it, so hidden text stays hidden when selected.
      `::selection{background-color:var(--text-selection,Highlight)}[${HOVER}]{cursor:pointer!important}` +
      // The picture itself moves out of its own box, which keeps its size and shows the cover.
      `${COVERED}{color:transparent!important;object-fit:fill!important;object-position:-9999px 0!important;-webkit-user-drag:none;background:${cover("Picture")} 0 0/100% 100% no-repeat!important}` +
      // A playing GIF is drawn on top of its picture.
      `${COVERED}~[data-over-picture]{display:none!important}` +
      `video:not([${SHOWN}]){background-image:${cover("Video")}!important}` +
      // A frame would keep its clicks, so they go through to the element around it. One that hasn't told its height yet gets some.
      `iframe:not([${SHOWN}]){background-image:${cover("Preview")}!important;content-visibility:hidden!important;pointer-events:none!important;min-height:80px!important}` +
      `@supports not (content-visibility:hidden){iframe:not([${SHOWN}]){visibility:hidden!important}}`,
  );
  const roots = new Set<Document | ShadowRoot>();
  const hits = new Map<Block, Hit[]>();
  const tiles = new Map<Block, Tile[]>();
  const hostBlocks = new Map<HTMLElement, Set<Block>>();
  const ownBackground = new WeakMap<HTMLElement, { inline: string[]; css: string[] | null }>();
  const sized = new Map<Element, Set<Block>>();
  const boxOf = new Map<Block, Element>();
  const pending = new Set<Block>();
  const labelImages = new Map<string, { image: string; w: number; h: number }>();
  /** Label images that are not on the page yet. */
  const newImages: [name: string, value: string][] = [];
  const fields = new Set<HTMLElement>();
  const swapped = new Set<[el: Element, name: string, real: string]>();
  /** The addresses of what the user clicked to show, so it also shows full screen and when it loads again. */
  const shown = new Set<string>();
  const inlineCache = new Map<Element, boolean>();
  const dpr = () => window.devicePixelRatio || 1;
  const snap = (value: number) => Math.round(value * dpr()) / dpr();

  const inline = (el: Element): boolean => {
    let known = inlineCache.get(el);
    if (known === undefined) {
      const display = getComputedStyle(el).display;
      known = display === "inline" || display === "contents";
      inlineCache.set(el, known);
    }
    return known;
  };
  /** Where a run of text starts and ends: a marked element, or the nearest element that is not inline. */
  const boundary = (el: Element): boolean => el.hasAttribute(MARK) || !inline(el);
  const blockOf = (el: Element): Block => {
    while (!boundary(el)) {
      const parent = el.parentNode;
      if (parent instanceof ShadowRoot) return parent;
      if (!(parent instanceof Element)) break;
      el = parent;
    }
    return el;
  };

  // --- Finding ---

  const drop = (block: Block) => {
    for (const hit of hits.get(block) ?? []) highlight.delete(hit.range);
    if (hits.delete(block)) pending.add(block);
  };

  /** The text that flows together in `node`. Blocks nested inside go to `nested`, to be read on their own. Text on the
   *  two sides of a line break, a picture or a box of its own gets a line break between, so "done" and a key on the next
   *  line are not read as one word. */
  const collect = (node: Node, run: Run | null, nested: Block[] | null) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child instanceof Text) {
        if (!run || !child.data) continue;
        if (run.gap && run.text) run.text += "\n";
        run.gap = false;
        run.nodes.push(child);
        run.starts.push(run.text.length);
        run.text += child.data;
      } else if (child instanceof Element) {
        const skip = child.matches(`script,style,noscript,title,textarea,${IGNORE}`);
        const own = !skip && boundary(child);
        const gap = skip || own || /^(br|img|svg)$/.test(child.localName);
        if (run && gap) run.gap = true;
        if (skip) continue;
        watchShadow(child);
        if (own) nested?.push(child);
        else collect(child, run, nested);
        if (run && gap) run.gap = true;
      }
    }
  };

  const scanBlock = (block: Block, nested: Block[] | null) => {
    drop(block);
    const run: Run = { text: "", nodes: [], starts: [], gap: false };
    collect(block, run, nested);
    const { text, nodes: texts, starts } = run;
    if (texts.length === 0) return;
    const found: Hit[] = [];
    const marked = block instanceof Element ? block.getAttribute(MARK) : null;
    if (marked !== null) {
      const range = new Range();
      range.selectNodeContents(block);
      if (range.toString().trim()) found.push({ range, labels: marked ? [marked] : [], text: range.toString().trim() });
    } else {
      let index = 0;
      const at = (offset: number, end: boolean): [Text, number] => {
        // A match that ends where a node ends stays in that node, also when a line break follows it.
        while (index + 1 < texts.length && (end ? starts[index + 1]! < offset : starts[index + 1]! <= offset)) index++;
        return [texts[index]!, Math.min(offset - starts[index]!, texts[index]!.length)];
      };
      for (const match of findPrivate(text, mine)) {
        const range = new Range();
        range.setStart(...at(match.start, false));
        range.setEnd(...at(match.end, true));
        found.push({ range, labels: LABELS[match.kind] ?? [], text: text.slice(match.kind === "model" ? match.start - 1 : match.start, match.end) });
      }
    }
    if (found.length === 0) return;
    for (const hit of found) highlight.add(hit.range);
    hits.set(block, found);
    pending.add(block);
  };

  /** Reads every block in `root`, plus its tooltips and text fields. */
  const scanTree = (root: Element | ShadowRoot) => {
    const queue: Block[] = [];
    if (root instanceof Element) watchShadow(root);
    if (root instanceof ShadowRoot || boundary(root)) queue.push(root);
    else collect(root, null, queue);
    for (let block = queue.pop(); block; block = queue.pop()) scanBlock(block, queue);
    for (const el of [root, ...root.querySelectorAll(`input,textarea,${MEDIA},[${ATTRS.join("],[")}]`)]) {
      if (!(el instanceof Element)) continue;
      checkCover(el);
      for (const name of ATTRS) hideAttr(el, name);
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) checkField(el);
    }
  };

  // --- Places the mask can't draw on ---

  const checkCover = (el: Element) => {
    if (el.matches(MEDIA)) el.toggleAttribute(SHOWN, shown.has((el as HTMLImageElement).src));
  };

  /** A tooltip is drawn by the system and a placeholder by its field, so the private parts of one become dots while
   *  the mode is on. */
  const hideAttr = (el: Element, name: string) => {
    const real = el.getAttribute(name);
    const safe = real ? hidePrivate(real, mine) : real;
    if (!real || !safe || safe === real) return;
    swapped.add([el, name, real]);
    el.setAttribute(name, safe);
  };

  /** A text field with something private in it shows dots, like a password field. */
  const checkField = (field: HTMLInputElement | HTMLTextAreaElement) => {
    const secret = field.type !== "password" && field.value !== "" && findPrivate(field.value, mine).length > 0;
    if (secret === fields.has(field)) return;
    if (secret) fields.add(field);
    else fields.delete(field);
    field.style.setProperty("-webkit-text-security", secret ? "disc" : "", secret ? "important" : "");
  };
  const onFieldInput = (event: Event) => {
    const field = event.composedPath()[0];
    if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) checkField(field);
  };

  /** The window's title shows in the Dock, the window switcher, and a recorder's window list. */
  const titleEl = document.querySelector("title");
  let realTitle: string | null = null;
  const hideWindowTitle = () => {
    const safe = hidePrivate(document.title, mine);
    if (safe === document.title) return;
    realTitle = document.title;
    document.title = safe;
  };
  const titleObserver = new MutationObserver(hideWindowTitle);

  // --- Drawing ---

  const clear = (color: string) => /^(transparent|rgba\(\d+, \d+, \d+, 0\)|.*\/ 0\))$/.test(color);

  /** The element whose background carries the fill: the block, or a chip with its own background. The editor watches
   *  its own elements, so its fills go on the box around it. */
  const hostOf = (range: Range): HTMLElement | null => {
    const start = range.commonAncestorContainer;
    let el = start instanceof Element ? start : start.parentElement;
    if (!el) return start.parentNode instanceof ShadowRoot && start.parentNode.host instanceof HTMLElement ? start.parentNode.host : null;
    const editor = el.closest('[contenteditable]:not([contenteditable="false"])');
    if (editor) el = editor.parentElement ?? editor;
    else while (el.parentElement && inline(el) && clear(getComputedStyle(el).backgroundColor)) el = el.parentElement;
    return el instanceof HTMLElement ? el : null;
  };

  /** A small image of one label, kept as a CSS variable so each fill names it instead of carrying it. */
  const labelImage = (text: string, size: number, color: string) => {
    const scale = dpr();
    const key = `${text}|${size}|${color}|${scale}`;
    let made = labelImages.get(key);
    if (!made) {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      if (!context) return null;
      const font = `400 ${size}px ${getComputedStyle(document.body).fontFamily}`;
      context.font = font;
      const w = Math.ceil(context.measureText(text).width) + 2;
      const h = Math.ceil(size * 1.5);
      canvas.width = Math.ceil(w * scale);
      canvas.height = Math.ceil(h * scale);
      context.scale(scale, scale);
      context.font = font;
      context.fillStyle = color;
      context.globalAlpha = 0.42;
      context.textBaseline = "middle";
      context.fillText(text, 1, h / 2 + 0.5);
      const name = `--streamer-mode-label-${labelImages.size}`;
      newImages.push([name, `url(${canvas.toDataURL()})`]);
      made = { image: `var(${name})`, w, h };
      labelImages.set(key, made);
    }
    return made;
  };

  const measure = (block: Block): Tile[] => {
    const made: Tile[] = [];
    for (const hit of hits.get(block) ?? []) {
      const host = hostOf(hit.range);
      const from = hit.range.startContainer instanceof Element ? hit.range.startContainer : hit.range.startContainer.parentElement;
      if (!host || !from) continue;
      // One box per line of text, however many colored pieces the text is split into.
      const lines: { left: number; right: number; top: number; bottom: number }[] = [];
      for (const rect of hit.range.getClientRects()) {
        if (rect.width === 0) continue;
        const middle = (rect.top + rect.bottom) / 2;
        const line = lines.find((other) => Math.abs((other.top + other.bottom) / 2 - middle) < 5);
        if (!line) lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
        else Object.assign(line, { left: Math.min(line.left, rect.left), right: Math.max(line.right, rect.right), top: Math.min(line.top, rect.top), bottom: Math.max(line.bottom, rect.bottom) });
      }
      if (lines.length === 0) continue;
      const style = getComputedStyle(from);
      const size = parseFloat(style.fontSize) || 14;
      const hostStyle = getComputedStyle(host);
      const pieces = inline(host) ? [...host.getClientRects()] : [];
      const box = host.getBoundingClientRect();
      // A chip that holds nothing but the secret is already a box, so it gets a label and no second fill.
      const boxed = pieces.length > 0 && !clear(hostStyle.backgroundColor) && host.textContent?.trim() === hit.text;
      const tile: Tile = { host, layers: [] };
      for (const line of lines) {
        const h = Math.round(size * 1.24);
        const w = line.right - line.left;
        const top = (line.top + line.bottom) / 2 - h / 2;
        // Where this line sits in the host's background. An inline host's background runs on from piece to piece.
        let dx = box.left + parseFloat(hostStyle.borderLeftWidth) - host.scrollLeft;
        let dy = box.top + parseFloat(hostStyle.borderTopWidth) - host.scrollTop;
        if (pieces.length > 1) {
          let before = 0;
          for (const piece of pieces) {
            if (top + h / 2 > piece.top && top + h / 2 < piece.bottom) {
              dx = piece.left - before;
              dy = piece.top;
              break;
            }
            before += piece.width;
          }
        }
        // Dots where no word fits, so no box is empty.
        let label: ReturnType<typeof labelImage> = null;
        for (const text of [...hit.labels, "•••", "•"]) {
          label = labelImage(text, Math.max(8, Math.min(12, size - 2)), style.color);
          if (!label || label.w <= w - 6) break;
          label = null;
        }
        if (label) tile.layers.push([label.image, snap(line.left + (w - label.w) / 2) - dx, snap(top + (h - label.h) / 2) - dy, label.w, label.h]);
        if (!boxed) {
          const fill = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" rx="4" fill="${style.color}" fill-opacity=".055"/></svg>`;
          tile.layers.push([`url("data:image/svg+xml,${encodeURIComponent(fill)}")`, line.left - dx, snap(top) - dy, w, h]);
        }
      }
      if (tile.layers.length > 0) made.push(tile);
    }
    return made;
  };

  const draw = (host: HTMLElement) => {
    const layers = [...(hostBlocks.get(host) ?? [])].flatMap((block) => (tiles.get(block) ?? []).filter((tile) => tile.host === host).flatMap((tile) => tile.layers));
    let own = ownBackground.get(host);
    if (layers.length === 0) {
      hostBlocks.delete(host);
      own?.inline.forEach((value, index) => host.style.setProperty(BACKGROUND[index]!, value));
      ownBackground.delete(host);
      return;
    }
    if (!own) {
      // A background the element already has stays, under the fills.
      const css = getComputedStyle(host);
      own = {
        inline: BACKGROUND.map((name) => host.style.getPropertyValue(name)),
        css: css.backgroundImage === "none" ? null : BACKGROUND.map((name) => css.getPropertyValue(name)),
      };
      ownBackground.set(host, own);
    }
    const values = [
      layers.map(([image]) => image),
      layers.map(([, x, y]) => `${x}px ${y}px`),
      layers.map(([, , , w, h]) => `${w}px ${h}px`),
      layers.map(() => "no-repeat"),
      layers.map(() => "local"),
      layers.map(() => "padding-box"),
    ];
    BACKGROUND.forEach((name, index) => host.style.setProperty(name, [...values[index]!, ...(own.css ? [own.css[index]!] : [])].join(","), "important"));
  };

  /** A block's fills move when its box changes size. An inline box reports no size, so its block is watched instead. */
  const follow = (block: Block) => {
    let want: Element | null = null;
    if (hits.has(block) && block.isConnected) {
      const outer = block instanceof Element && inline(block) && block.parentElement ? blockOf(block.parentElement) : block;
      want = outer instanceof ShadowRoot ? outer.host : outer;
    }
    const had = boxOf.get(block) ?? null;
    if (want === had) return;
    if (had) {
      const set = sized.get(had);
      set?.delete(block);
      if (set?.size === 0) {
        sized.delete(had);
        resize.unobserve(had);
      }
      boxOf.delete(block);
    }
    if (want) {
      let set = sized.get(want);
      if (!set) {
        sized.set(want, (set = new Set()));
        resize.observe(want);
      }
      set.add(block);
      boxOf.set(block, want);
    }
  };

  const paint = () => {
    frame = 0;
    const touched = new Set<HTMLElement>();
    for (const block of pending) {
      for (const tile of tiles.get(block) ?? []) touched.add(tile.host);
      const next = block.isConnected ? measure(block) : [];
      if (next.length > 0) tiles.set(block, next);
      else tiles.delete(block);
      follow(block);
      for (const tile of next) {
        touched.add(tile.host);
        hostBlocks.set(tile.host, (hostBlocks.get(tile.host) ?? new Set()).add(block));
      }
    }
    pending.clear();
    // After all the measuring: each one makes the browser style the whole page again.
    for (const [name, value] of newImages.splice(0)) document.documentElement.style.setProperty(name, value);
    for (const host of touched) draw(host);
    inlineCache.clear();
  };
  let frame = 0;
  const paintSoon = () => {
    frame ||= requestAnimationFrame(paint);
  };
  const repaintAll = () => {
    labelImages.clear();
    for (const block of hits.keys()) pending.add(block);
    paintSoon();
  };
  const resize = new ResizeObserver((entries) => {
    for (const entry of entries) for (const block of sized.get(entry.target) ?? []) pending.add(block);
    paintSoon();
  });
  // Text that scrolls inside the element carrying its fill (the editor in its box) takes the fill along.
  const onScroll = (event: Event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    for (const [host, blocks] of hostBlocks) {
      if (host !== target && host.contains(target)) for (const block of blocks) pending.add(block);
    }
    if (pending.size > 0) paintSoon();
  };

  // --- Following the page ---

  let fieldSweep = 0;
  const observer = new MutationObserver((records) => {
    inlineCache.clear();
    const blocks = new Set<Block>();
    const trees = new Set<Element>();
    let removed = false;
    for (const record of records) {
      const parent = record.target instanceof Text ? record.target.parentNode : record.target;
      if (parent instanceof Element && parent.closest(IGNORE)) continue;
      if (record.type === "attributes") {
        if (!(parent instanceof Element)) continue;
        if (record.attributeName === "src") checkCover(parent);
        else if (record.attributeName !== MARK) hideAttr(parent, record.attributeName!);
        else {
          drop(parent);
          trees.add(parent.parentElement ?? parent);
        }
        continue;
      }
      if (record.type === "childList") {
        removed ||= record.removedNodes.length > 0;
        for (const node of record.addedNodes) if (node instanceof Element) trees.add(node);
      }
      if (parent instanceof Element) {
        blocks.add(blockOf(parent));
        // The editor's lines share the box around it for their fills, so a change to one line moves the others' fills.
        const editor = parent.closest(EDITOR);
        for (const block of (editor && hostBlocks.get((editor.parentElement ?? editor) as HTMLElement)) || []) pending.add(block);
      } else if (parent instanceof ShadowRoot) blocks.add(parent);
    }
    if (removed) {
      for (const block of hits.keys()) if (!block.isConnected) drop(block);
      for (const field of fields) if (!field.isConnected) fields.delete(field);
      for (const swap of swapped) if (!swap[0].isConnected) swapped.delete(swap);
      for (const root of roots) if (!root.isConnected) unwatch(root);
    }
    for (const block of blocks) if (block.isConnected) scanBlock(block, null);
    for (const tree of trees) if (tree.isConnected) scanTree(tree);
    // The text is hidden by now. Its fills are drawn once for the frame, however many changes there were.
    paintSoon();
    // A field React fills in changes no element, so fields are looked at again shortly after the page changes.
    fieldSweep ||= window.setTimeout(() => {
      fieldSweep = 0;
      for (const root of roots) root.querySelectorAll<HTMLInputElement>("input,textarea").forEach(checkField);
    }, 500);
  });

  function watch(root: Document | ShadowRoot) {
    if (roots.has(root)) return;
    roots.add(root);
    root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    observer.observe(root instanceof Document ? root.body : root, { childList: true, characterData: true, subtree: true, attributeFilter: [...ATTRS, "src", MARK] });
    scanTree(root instanceof Document ? root.body : root);
    paintSoon();
  }
  /** Lets go of a root: one taken off the page, like a closed diff, or every root when the mode goes off. */
  function unwatch(root: Document | ShadowRoot) {
    roots.delete(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((other) => other !== sheet);
    for (const el of root.querySelectorAll(`[${SHOWN}]`)) el.removeAttribute(SHOWN);
  }
  function watchShadow(el: Element) {
    const root = shadowRoots.get(el) ?? el.shadowRoot;
    if (root) watch(root);
  }
  onShadowRoot = (root) => root.isConnected && watch(root);

  // --- Click a hidden value to copy it, or a cover to see what is under it ---

  const hint = document.createElement("div");
  hint.setAttribute("data-streamer-mode-ignore", "");
  hint.setAttribute("aria-hidden", "true");
  hint.textContent = "Click to copy";
  hint.style.cssText =
    "position:fixed;z-index:2147483647;display:none;pointer-events:none;padding:3px 8px;border-radius:6px;" +
    "font:500 12px/1.4 var(--font-sans);white-space:nowrap;color:var(--ink);background:var(--menu-surface);" +
    "border:1px solid color-mix(in oklab,var(--ink) 18%,transparent);box-shadow:0 4px 12px rgb(0 0 0 / .18)";
  document.body.append(hint);
  let hintTimer = 0;
  let hovered: Hit | null = null;
  let pointed: Element | null = null;
  const targetOf = (event: MouseEvent): Element | null => {
    const target = event.composedPath()[0];
    return target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  };

  /** The cover under the pointer. Over a frame the pointer is on an element around it. */
  const coverAt = (event: MouseEvent): Element | null => {
    const el = targetOf(event);
    if (!el || el.matches(COVERED)) return el;
    return (
      [...el.getElementsByTagName("iframe")].find((frame) => {
        const box = frame.getBoundingClientRect();
        return frame.matches(COVERED) && event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
      }) ?? null
    );
  };

  /** The hidden value under the pointer, where a click may copy it: not in a field or the editor, where a click places
   *  the caret, and not in a button or a link with more text, where it does that control's own thing. */
  const copyableAt = (event: MouseEvent): Hit | null => {
    if (hits.size === 0) return null;
    const el = targetOf(event);
    if (!el || el.closest(EDITABLE)) return null;
    for (const hit of hits.get(blockOf(el)) ?? []) {
      for (const rect of hit.range.getClientRects()) {
        if (event.clientX < rect.left - 1 || event.clientX > rect.right + 1 || event.clientY < rect.top - 2 || event.clientY > rect.bottom + 2) continue;
        const control = el.closest(CONTROL);
        return !control || (control.matches("a[href]") && control.textContent?.trim() === hit.text) ? hit : null;
      }
    }
    return null;
  };
  const hover = (hit: Hit | null, event?: MouseEvent) => {
    // Only the element under the pointer is marked. Marking the page would have the browser restyle all of it.
    const el = event && (hit || coverAt(event)) ? targetOf(event) : null;
    if (el !== pointed) {
      pointed?.removeAttribute(HOVER);
      el?.setAttribute(HOVER, "");
      pointed = el;
    }
    if (hit === hovered) return;
    hovered = hit;
    window.clearTimeout(hintTimer);
    hint.style.display = "none";
    if (!hit || !event) return;
    const { clientX, clientY } = event;
    hintTimer = window.setTimeout(() => {
      const rect = [...hit.range.getClientRects()].find((line) => clientY >= line.top - 2 && clientY <= line.bottom + 2) ?? hit.range.getBoundingClientRect();
      hint.style.display = "block";
      hint.style.left = `${Math.max(8, Math.min(window.innerWidth - hint.offsetWidth - 8, clientX - hint.offsetWidth / 2))}px`;
      hint.style.top = `${rect.top - hint.offsetHeight - 6 < 8 ? rect.bottom + 6 : rect.top - hint.offsetHeight - 6}px`;
    }, 350);
  };
  const onMove = (event: MouseEvent) => {
    inlineCache.clear();
    hover(copyableAt(event), event);
  };
  const onLeave = () => hover(null);
  const onClick = (event: MouseEvent) => {
    inlineCache.clear();
    const covered = event.button === 0 ? coverAt(event) : null;
    if (covered) {
      event.preventDefault();
      event.stopPropagation();
      const { src } = covered as HTMLImageElement;
      if (src) shown.add(src);
      covered.setAttribute(SHOWN, "");
      return;
    }
    const hit = event.button === 0 ? copyableAt(event) : null;
    // A drag that selected text was not a click on the value.
    if (!hit || !window.getSelection()?.isCollapsed) return;
    event.preventDefault();
    event.stopPropagation();
    hover(null);
    void copyToClipboardWithToast(hit.text);
  };

  watch(document);
  hideWindowTitle();
  if (titleEl) titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
  document.addEventListener("input", onFieldInput, true);
  document.addEventListener("change", onFieldInput, true);
  document.addEventListener("scroll", onScroll, { capture: true, passive: true });
  document.addEventListener("mousemove", onMove, { capture: true, passive: true });
  document.documentElement.addEventListener("mouseleave", onLeave);
  window.addEventListener("click", onClick, true);
  document.fonts?.addEventListener("loadingdone", repaintAll);

  return () => {
    observer.disconnect();
    titleObserver.disconnect();
    resize.disconnect();
    cancelAnimationFrame(frame);
    window.clearTimeout(fieldSweep);
    window.clearTimeout(hintTimer);
    onShadowRoot = null;
    document.removeEventListener("input", onFieldInput, true);
    document.removeEventListener("change", onFieldInput, true);
    document.removeEventListener("scroll", onScroll, true);
    document.removeEventListener("mousemove", onMove, true);
    document.documentElement.removeEventListener("mouseleave", onLeave);
    window.removeEventListener("click", onClick, true);
    document.fonts?.removeEventListener("loadingdone", repaintAll);
    CSS.highlights.delete(NAME);
    roots.forEach(unwatch);
    for (const block of [...tiles.keys()]) tiles.delete(block);
    for (const host of [...hostBlocks.keys()]) draw(host);
    for (const field of fields) field.style.removeProperty("-webkit-text-security");
    // Only where the dots are still there: the app may have set a new text since.
    for (const [el, name, real] of swapped) if (el.getAttribute(name) === hidePrivate(real, mine)) el.setAttribute(name, real);
    for (let index = 0; index < labelImages.size; index++) document.documentElement.style.removeProperty(`--streamer-mode-label-${index}`);
    pointed?.removeAttribute(HOVER);
    hint.remove();
    if (realTitle !== null && document.title === hidePrivate(realTitle, mine)) document.title = realTitle;
  };
}
