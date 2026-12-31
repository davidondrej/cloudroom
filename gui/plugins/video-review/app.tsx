// Adds Note, Screenshot and Box to the app's own video player. They write into the chat box and nowhere else:
// the message is the list of notes, so there is nothing to store or to sync.
import { useState, type PointerEvent } from "react";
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

/** Lies over the picture while you drag. */
function BoxLayer({ video, onDone }: { video: HTMLVideoElement; onDone: (box?: DOMRect) => void }) {
  const [box, setBox] = useState<DOMRect>();
  const pointer = ({ currentTarget, clientX, clientY }: PointerEvent) => {
    const { left, top, width, height } = currentTarget.getBoundingClientRect();
    return [(clientX - left) / width, (clientY - top) / height].map((share) => Math.min(1, Math.max(0, share)));
  };
  return (
    <div
      className="absolute cursor-crosshair touch-none"
      style={pictureIn(video)}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        setBox(new DOMRect(...pointer(event)));
      }}
      onPointerMove={(event) => {
        const [x, y] = pointer(event);
        if (box) setBox(new DOMRect(box.x, box.y, x - box.x, y - box.y));
      }}
      onPointerUp={() => onDone(box)}
    >
      {box && <div className="absolute" style={{ outline: `3px solid ${RED}`, inset: [box.top, 1 - box.right, 1 - box.bottom, box.left].map((share) => `${share * 100}%`).join(" ") }} />}
    </div>
  );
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
  const [boxing, setBoxing] = useState(false);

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

  const row = video?.parentElement?.querySelector("[data-video-controls]");
  const times = [...new Set(composer.text.match(TIMES))];
  const tools = video ? [
    { key: "n", label: "Note", icon: "MessageSquarePlus" as const, run: () => note(video) },
    { key: "s", label: "Screenshot", icon: "Image" as const, run: () => note(video, {}) },
    { key: "b", label: "Box", icon: "Square" as const, run: () => { pauseVideo(video); setBoxing(!boxing); } },
  ] : [];

  return (
    <div
      className="contents"
      onLoadedMetadataCapture={(event) => setVideo(event.target as HTMLVideoElement)}
      onKeyDown={(event) => {
        const tool = tools.find(({ key }) => key === event.key);
        if (!tool || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault(); // Or the letter lands in the chat box.
        void tool.run();
      }}
    >
      <Original />
      {video && row && createPortal(
        <>
          <span className="flex-1" />
          {tools.map(({ key, label, icon, run }) => (
            <Button key={key} variant="ghost" size="sm" aria-pressed={key === "b" ? boxing : undefined} onClick={() => void run()}>
              <Icon name={icon} /> {label} <kbd className="font-mono uppercase text-subtle-foreground">{key}</kbd>
            </Button>
          ))}
          {times.length > 0 && (
            <div className="flex basis-full flex-wrap items-center gap-1.5 px-3 pt-1 text-xs text-muted-foreground">
              In this message
              {times.map((time) => (
                <Button key={time} variant="secondary" size="sm" className="h-6 px-2" onClick={() => { video.currentTime = toSeconds(time); }}>{time}</Button>
              ))}
            </div>
          )}
          {boxing && (
            <BoxLayer
              video={video}
              onDone={(box) => {
                setBoxing(false);
                // A click without a drag cancels.
                if (box && Math.abs(box.width * box.height) > 1e-4) void note(video, { box });
              }}
            />
          )}
        </>,
        row,
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.slots.fileOpener({ id: "video", title: "Video review", extensions: ["mp4", "mov", "m4v", "webm"], component: VideoReview });
});
