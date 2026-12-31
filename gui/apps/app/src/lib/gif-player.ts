/**
 * Plays a GIF that can jump to any moment. A browser only ever plays an <img> onward, so we draw it ourselves.
 *
 * Each frame of a GIF is a small patch over the one before. We cut every patch out as a GIF of its own, let the browser
 * decode it, and lay them over each other. A full copy now and then keeps a jump short.
 * Chromium's ImageDecoder looks simpler, but after one jump it keeps every frame it shows: 3.7 GB for a 23-second GIF.
 */

interface Frame {
  /** When it shows, in ms from the start. */
  start: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** What happens to its patch before the next frame: 2 wipes it, 3 brings back what was under it. */
  dispose: number;
  decode: () => Promise<ImageBitmap>;
}

interface Gif {
  width: number;
  height: number;
  duration: number;
  /** How often it plays before it stops at its end. */
  plays: number;
  frames: Frame[];
}

interface View {
  canvas: HTMLCanvasElement;
  /** The file is read, so it can jump. */
  onReady: () => void;
  /** A picture is on the canvas. */
  onDraw: () => void;
  /** How far the GIF is, from 0 to 1. Called on every screen refresh. */
  onTime: (share: number) => void;
}

/** Full copies of the picture. More would shorten a jump, but each takes 8 MB at 1080p. */
const COPIES = 8;
/** Patches that decode at the same time. */
const AHEAD = 8;

export function readGif(bytes: Uint8Array<ArrayBuffer>): Gif {
  const byte = (at: number) => bytes[at] ?? 0;
  const u16 = (at: number) => byte(at) | (byte(at + 1) << 8);
  const paletteSize = (flags: number) => (flags & 0x80 ? 6 << (flags & 7) : 0);

  const frames: Frame[] = [];
  let duration = 0;
  let plays = 1;
  let at = 13 + paletteSize(byte(10));
  const palette = bytes.subarray(13, at);
  /** A frame's delay, see-through color and `dispose` sit in a block before it. */
  let control = bytes.subarray(0, 0);
  /** Data comes in chunks that each start with their size. An empty one is the end. */
  const skipData = () => {
    while (byte(at) > 0) at += byte(at) + 1;
    at += 1;
  };

  const isGif = u16(0) === 0x4947 && byte(2) === 0x46;
  while (isGif && at < bytes.length) {
    const from = at;
    if (byte(at) === 0x21) {
      at += 2;
      skipData();
      const kind = byte(from + 1);
      if (kind === 0xf9) control = bytes.subarray(from, at);
      // "NETSCAPE2.0" holds the number of repeats. 0 is forever.
      if (kind === 0xff && byte(from + 3) === 0x4e)
        plays = u16(from + 16) === 0 ? Infinity : u16(from + 16) + 1;
    } else if (byte(at) === 0x2c) {
      at += 11 + paletteSize(byte(at + 9));
      skipData();
      const [to, before] = [at, control];
      const frame = { x: u16(from + 1), y: u16(from + 3), width: u16(from + 5), height: u16(from + 7) };
      const decode = () => {
        const header = bytes.slice(0, 13);
        header.set(bytes.subarray(from + 5, from + 9), 6);
        const place = bytes.slice(from, from + 10).fill(0, 1, 5);
        const parts = [header, palette, before, place, bytes.subarray(from + 10, to), new Uint8Array([0x3b])];
        return createImageBitmap(new Blob(parts, { type: "image/gif" }));
      };
      const delay = ((control[4] ?? 0) | ((control[5] ?? 0) << 8)) * 10;
      frames.push({ ...frame, start: duration, dispose: ((control[3] ?? 0) >> 2) & 7, decode });
      // Browsers slow a frame that asks for 0 or 10 ms down to 100.
      duration += delay > 10 ? delay : 100;
      control = bytes.subarray(0, 0);
    } else break;
  }
  return { width: u16(6), height: u16(8), duration, plays, frames };
}

/** Lays the frames over each other, on a canvas nobody sees. */
export function createStage({ width, height, frames }: Gif) {
  const createCanvas = () => {
    const canvas = new OffscreenCanvas(width, height);
    const pen = canvas.getContext("2d")!;
    return { canvas, pen };
  };
  const copyStage = () => {
    const copy = createCanvas();
    copy.pen.drawImage(stage.canvas, 0, 0);
    return copy.canvas;
  };
  const setStage = (picture: OffscreenCanvas | null) => {
    stage.pen.clearRect(0, 0, width, height);
    if (picture) stage.pen.drawImage(picture, 0, 0);
  };

  const stage = createCanvas();
  const copies = new Map<number, OffscreenCanvas>();
  const copyEvery = Math.ceil(frames.length / COPIES);
  let shown = -1;
  let under: OffscreenCanvas | null = null;

  const lay = (index: number, patch: ImageBitmap | null) => {
    const { x, y, dispose } = frames[index]!;
    const last = frames[index - 1];
    if (last?.dispose === 2) stage.pen.clearRect(last.x, last.y, last.width, last.height);
    if (last?.dispose === 3) setStage(under);
    under = dispose === 3 ? copyStage() : null;
    if (patch) stage.pen.drawImage(patch, x, y);
    patch?.close();
    shown = index;
    if (index % copyEvery === 0 && dispose !== 3 && !copies.has(index)) copies.set(index, copyStage());
  };

  return {
    canvas: stage.canvas,
    /** Goes to a frame: onward from the one it shows, or from the closest copy. */
    async show(target: number) {
      const closest = Math.max(-1, ...[...copies.keys()].filter((index) => index <= target));
      if (target < shown || closest > shown) {
        setStage(copies.get(closest) ?? null);
        shown = closest;
      }
      const patches: Promise<ImageBitmap | null>[] = [];
      let next = shown + 1;
      while (shown < target) {
        while (next <= target && patches.length < AHEAD) patches.push(frames[next++]!.decode().catch(() => null));
        lay(shown + 1, await patches.shift()!);
      }
    },
  };
}

type GifPlayer = ReturnType<typeof createPlayer>;

function createPlayer(src: string, startedAt: number) {
  /** Everywhere it shows, with the width it was drawn at. */
  const views = new Map<View, number>();
  const loading = new AbortController();
  let gif: Gif | null = null;
  let stage: ReturnType<typeof createStage> | null = null;
  /** Where the mouse holds it. */
  let heldAt: number | null = null;
  let shown = -1;
  let isBusy = false;
  let timer = 0;

  const draw = (view: View, isSameFrame = false) => {
    if (!gif || !stage) return;
    const { canvas, onDraw } = view;
    // As sharp as the screen shows it, also when zoomed in. 0 before the page has made room for it.
    const width = Math.round(Math.min(gif.width, canvas.getBoundingClientRect().width * devicePixelRatio));
    if (width === 0 || (isSameFrame && width === views.get(view))) return;
    const height = Math.max(1, Math.round((width * gif.height) / gif.width));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const pen = canvas.getContext("2d")!;
    pen.imageSmoothingQuality = "high";
    pen.globalCompositeOperation = "copy";
    pen.drawImage(stage.canvas, 0, 0, width, height);
    views.set(view, width);
    onDraw();
  };

  const tick = () => {
    timer = requestAnimationFrame(tick);
    if (!gif || !stage) return;
    const played = performance.now() - startedAt;
    const time = heldAt ?? (gif.plays === Infinity ? played % gif.duration : Math.min(played, gif.duration));
    for (const view of views.keys()) {
      view.onTime(time / gif.duration);
      // One that is new, resized or zoomed never waits for the next frame.
      if (shown >= 0) draw(view, true);
    }
    const index = gif.frames.findLastIndex(({ start }) => start <= time);
    if (isBusy || index === shown) return;
    isBusy = true;
    void stage.show(index).then(() => {
      isBusy = false;
      shown = index;
      for (const view of views.keys()) draw(view);
    });
  };

  const load = async () => {
    const response = await fetch(src, { cache: "force-cache", signal: loading.signal });
    const file = readGif(new Uint8Array(await response.arrayBuffer()));
    const isPlayable = file.frames.length > 1 && file.width > 0 && file.height > 0;
    if (loading.signal.aborted || !isPlayable) return;
    // Rounds it has already played. One that is done stays at its end.
    const rounds = Math.floor((performance.now() - startedAt) / file.duration);
    startedAt += Math.min(rounds, file.plays - 1) * file.duration;
    stage = createStage(file);
    gif = file;
    for (const view of views.keys()) view.onReady();
    tick();
  };
  // Without the file, like one from a website that forbids it, the <img> just plays on.
  load().catch(() => {});

  return {
    isDrawn: () => shown >= 0,
    add(view: View) {
      views.set(view, 0);
      if (gif) view.onReady();
      if (shown >= 0) draw(view);
    },
    remove(view: View) {
      views.delete(view);
      if (views.size > 0) return;
      cancelAnimationFrame(timer);
      loading.abort();
      players.delete(src);
    },
    /** Stands still at a moment, from 0 to 1. */
    hold(share: number) {
      if (gif) heldAt = Math.min(1, Math.max(0, share)) * gif.duration;
    },
    /** Plays on from there. */
    release() {
      if (heldAt !== null) startedAt = performance.now() - heldAt;
      heldAt = null;
    },
  };
}

/** One player per GIF: the chat and the full-size view show the same moment. */
const players = new Map<string, GifPlayer>();

export const isGifOpen = (src: string): boolean => players.has(src);
export const isGifDrawn = (src: string): boolean =>
  players.get(src)?.isDrawn() ?? false;

/** `startedAt`: when the browser started to play the <img>, so we go on from the same frame. */
export function openGif(src: string, startedAt: number): GifPlayer {
  const player = players.get(src) ?? createPlayer(src, startedAt);
  players.set(src, player);
  return player;
}
