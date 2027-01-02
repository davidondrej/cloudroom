// Adds notes, screenshots and boxes to the app's own video player. They write into the chat box and nowhere else:
// the message is the list of notes, so there is nothing to store or to sync.
import { useEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal } from "react-dom";
import { definePluginApp, useComposer, useRoomContext, useSdk, type PluginFileOpenerProps } from "@cloudroom/plugin-sdk/app";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { toast } from "sonner";

const RED = "#ff3b30";
const TIMES = /\b(?:\d+:)?\d{1,2}:\d{2}\b/g;

/** 75 → "1:15" */
const toTime = (seconds: number) => new Date(seconds * 1000).toISOString().slice(11, 19).replace(/^(00:)?0?/, "");
const toSeconds = (time: string) => time.split(":").reduce((total, part) => total * 60 + Number(part), 0);

/** The picture inside the player, which can have black bars around it. */
function pictureIn(video: HTMLVideoElement) {
  const scale = Math.min(video.offsetWidth / video.videoWidth, video.offsetHeight / video.videoHeight);
  const [width, height] = [video.videoWidth * scale, video.videoHeight * scale];
  return { width, height, left: video.offsetLeft + (video.offsetWidth - width) / 2, top: video.offsetTop + (video.offsetHeight - height) / 2 };
}

/** The frame on screen, at most 1920 px wide, with the box on it. A box is in shares of the picture, from 0 to 1. */
function capture(video: HTMLVideoElement, box?: DOMRect): Promise<Blob> {
  const scale = Math.min(1, 1920 / video.videoWidth);
  const canvas = new OffscreenCanvas(video.videoWidth * scale, video.videoHeight * scale);
  const { width, height } = canvas;
  const context = canvas.getContext("2d")!;
  context.drawImage(video, 0, 0, width, height);
  if (box) {
    Object.assign(context, { strokeStyle: RED, lineWidth: 6 });
    context.strokeRect(box.x * width, box.y * height, box.width * width, box.height * height);
  }
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.9 });
}

/** Where the pointer is on the picture, in shares from 0 to 1. */
function pointOn(video: HTMLVideoElement, event: PointerEvent): [x: number, y: number] {
  const { left, top } = video.getBoundingClientRect();
  const picture = pictureIn(video);
  const x = (event.clientX - left + video.offsetLeft - picture.left) / picture.width;
  const y = (event.clientY - top + video.offsetTop - picture.top) / picture.height;
  return [Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))];
}

/** Pauses both native playback and simulated reverse playback. */
const pauseVideo = (video: HTMLVideoElement) => {
  if (video.paused) video.dispatchEvent(new Event("pause"));
  else video.pause();
};

/** Waits for an in-flight seek to decode its frame before reading a screenshot. */
function waitUntilSettled(video: HTMLVideoElement): Promise<void> {
  if (!video.seeking) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.clearTimeout(timer);
      video.removeEventListener("seeked", done);
      video.removeEventListener("error", done);
      resolve();
    };
    const timer = window.setTimeout(done, 1_500);
    video.addEventListener("seeked", done, { once: true });
    video.addEventListener("error", done, { once: true });
  });
}

function VideoReview({ path, Original }: PluginFileOpenerProps) {
  const composer = useComposer();
  const { projectId } = useRoomContext();
  const { projects } = useSdk();
  const [video, setVideo] = useState<HTMLVideoElement>();
  /** The box on the picture. It stays while you write its note. */
  const [box, setBox] = useState<DOMRect>();
  const dragStart = useRef<[x: number, y: number]>(undefined);
  const dragged = useRef(false);

  // The message was sent.
  useEffect(() => {
    if (!composer.text) setBox(undefined);
  }, [composer.text]);

  /** Starts a line with the time in the chat box, ready to type or talk. */
  async function note(video: HTMLVideoElement, frame?: { box?: DOMRect }) {
    pauseVideo(video);
    if (frame) await waitUntilSettled(video);
    const time = toTime(video.currentTime);
    const picture = frame ? capture(video, frame.box) : undefined;
    const heading = `Notes on ${path}\n`;
    try {
      if (picture && !projectId) throw new Error("Open the video in a thread to add a screenshot.");
      const files = picture && projectId
        ? [await projects.attachments.upload({ projectId, clientFile: await picture, filename: `${time.replaceAll(":", "-")}.jpg` })]
        : [];
      composer.replace(({ text, mentions, attachments }) => {
        const lineBreak = text && !text.endsWith("\n") ? "\n" : "";
        const underHeading = text.slice(text.lastIndexOf("Notes on ")).startsWith(heading);
        return {
          text: `${text}${lineBreak}${underHeading ? "" : heading}${time} ${picture ? "(screenshot) " : ""}`,
          mentions,
          attachments: [...attachments, ...files],
        };
      });
      composer.focus();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not add the screenshot.");
    }
  }

  const place = (name: string) => video?.parentElement?.querySelector(`[data-video-${name}]`);
  const [timeline, controls] = [place("timeline"), place("controls")];
  /** Every time in the message, with its line. */
  const notes = new Map(composer.text.split("\n").flatMap((line) => (line.match(TIMES) ?? []).map((time) => [time, line] as const)));
  const tools = video ? [
    { key: "n", label: "Note", icon: "MessageSquarePlus" as const, run: () => note(video) },
    { key: "s", label: "Screenshot", icon: "Image" as const, run: () => note(video, {}) },
  ] : [];
  const boxTo = (video: HTMLVideoElement, event: PointerEvent, [x, y]: [x: number, y: number]) => {
    const [toX, toY] = pointOn(video, event);
    return new DOMRect(x, y, toX - x, toY - y);
  };

  return (
    <div
      className="contents [&_video:not([controls])]:cursor-crosshair [&_video:not([controls])]:touch-none"
      onLoadedMetadataCapture={(event) => {
        const loaded = event.target as HTMLVideoElement;
        loaded.title = "Drag to mark something";
        setVideo(loaded);
      }}
      onKeyDown={(event) => {
        const tool = tools.find(({ key }) => key === event.key);
        if (!tool || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault(); // Or the letter lands in the chat box.
        void tool.run();
      }}
      onPointerDown={(event) => {
        dragged.current = false;
        // In full screen the browser's own controls lie on the picture.
        if (!video || event.target !== video || event.button !== 0 || video.controls) return;
        video.setPointerCapture(event.pointerId);
        dragStart.current = pointOn(video, event);
      }}
      onPointerMove={(event) => {
        if (!video || !dragStart.current) return;
        const next = boxTo(video, event, dragStart.current);
        if (!dragged.current) {
          // A click may slip a little.
          if (Math.hypot(next.width * video.offsetWidth, next.height * video.offsetHeight) < 5) return;
          dragged.current = true;
          pauseVideo(video);
        }
        setBox(next);
      }}
      onPointerUp={(event) => {
        if (video && dragStart.current && dragged.current) void note(video, { box: boxTo(video, event, dragStart.current) });
        dragStart.current = undefined;
      }}
      onPointerCancel={() => {
        dragStart.current = undefined;
        setBox(undefined);
      }}
      onClickCapture={(event) => {
        // The click that ends a drag must not play the video.
        if (dragged.current) event.stopPropagation();
        dragged.current = false;
      }}
      onPlayCapture={() => setBox(undefined)}
      onSeekingCapture={() => setBox(undefined)}
    >
      <Original />
      {video && timeline && createPortal(
        [...notes].filter(([time]) => toSeconds(time) <= video.duration).map(([time, line]) => (
          <button
            key={time}
            type="button"
            title={line}
            aria-label={`Go to ${line}`}
            className="absolute top-1/2 size-[7px] -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-full bg-foreground ring-2 ring-sidebar before:absolute before:-inset-1.5"
            style={{ left: `${(toSeconds(time) / video.duration) * 100}%` }}
            onClick={() => { video.currentTime = toSeconds(time); }}
          />
        )),
        timeline,
      )}
      {video && controls && createPortal(
        <>
          {tools.map(({ key, label, icon, run }) => (
            <Button key={key} variant="ghost" className="flex-1 bg-foreground/5 px-2" onClick={() => void run()}>
              <Icon name={icon} /> {label} <kbd className="font-mono text-xs font-normal uppercase text-subtle-foreground">{key}</kbd>
            </Button>
          ))}
          {box && (
            <div className="pointer-events-none absolute" style={pictureIn(video)}>
              <div className="absolute" style={{ outline: `3px solid ${RED}`, inset: [box.top, 1 - box.right, 1 - box.bottom, box.left].map((share) => `${share * 100}%`).join(" ") }} />
            </div>
          )}
        </>,
        controls,
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({ id: "video", title: "Video review", extensions: ["mp4", "mov", "m4v", "webm"], component: VideoReview });
});
