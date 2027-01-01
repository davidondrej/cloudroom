import { useEffect, useState } from "react";
import { storedFileKey } from "@cloudroom/domain";
import type { TimelineConversationAttachments } from "@cloudroom/server-contract";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { fileNameFromPath } from "@cloudroom/thread-view";
import { useCloudImageRetry } from "@/cloud/cloud-image-retry";
import { AttachmentFileIcon } from "@/components/promptbox/AttachmentPreview";
import {
  getWrappedImageIndex,
  ImageLightbox,
} from "@/components/ui/image-lightbox.js";
import { getLocalAttachmentAspectRatio } from "@/lib/composer/image-previews";
import { buildProjectAttachmentContentUrl } from "@/lib/links/content-urls";
import { openStoredFile } from "@/lib/stored-uploads";
import type {
  ThreadTimelineLocalFileLinkHandler,
  UserAttachmentImageSrcResolver,
} from "../model/timeline-contracts.js";

export interface ConversationImageItem {
  alt: string;
  aspectRatio?: number | null;
  src: string;
}

export interface ConversationAttachmentItems {
  filePaths: string[];
  imageItems: ConversationImageItem[];
}

const DEFAULT_RATIO = 4 / 3;
const WIN_ABS_PATH_RE = /^[a-zA-Z]:[\\/]/u;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || WIN_ABS_PATH_RE.test(path);
}

function projectAttachmentUrl(
  path: string,
  projectId: string | undefined,
): string | null {
  if (
    !projectId ||
    !path ||
    path.startsWith("\\") ||
    isAbsolutePath(path) ||
    SCHEME_RE.test(path)
  ) {
    return null;
  }
  return buildProjectAttachmentContentUrl(projectId, path);
}

export function buildAttachmentItems({
  attachments,
  projectId,
  resolveUserAttachmentImageSrc,
}: {
  attachments: TimelineConversationAttachments | null;
  projectId?: string;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
}): ConversationAttachmentItems {
  if (!attachments) return { filePaths: [], imageItems: [] };
  return {
    filePaths: attachments.localFilePaths,
    imageItems: [
      ...attachments.imageUrls.map((url) => ({
        alt: fileNameFromPath(url),
        src: url,
      })),
      ...attachments.localImagePaths.map((path) => ({
        alt: fileNameFromPath(path),
        aspectRatio: getLocalAttachmentAspectRatio(path),
        src: resolveUserAttachmentImageSrc
          ? resolveUserAttachmentImageSrc(path, projectId)
          : path,
      })),
    ],
  };
}

function ImageTile({
  align,
  item,
  onOpen,
}: {
  align: "start" | "end";
  item: ConversationImageItem;
  onOpen: () => void;
}) {
  const retry = useCloudImageRetry(item.src);
  const ratio = `auto ${item.aspectRatio ?? DEFAULT_RATIO}`;
  const sizeClass = align === "end" ? "h-20 max-w-36" : "h-16 w-24";

  if (retry.waitingForWake) {
    return (
      <span
        className={cn(
          "inline-flex flex-col items-center justify-center gap-1 px-2 text-center text-2xs text-muted-foreground",
          sizeClass,
          align === "end"
            ? "rounded-lg border border-border bg-surface-raised"
            : "rounded-md border border-border bg-surface-recessed",
        )}
        style={{ aspectRatio: ratio }}
        title="Image loads when thread wakes"
        data-attachment-image-asleep=""
      >
        <Icon name="Cloud" className="size-3.5 shrink-0" aria-hidden />
        <span className="leading-tight">Loads on wake</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className={cn(
        "cursor-zoom-in overflow-hidden",
        align === "end"
          ? "rounded-lg bg-surface-raised"
          : "rounded-md border border-border bg-surface-recessed",
      )}
      onClick={onOpen}
      title={item.alt}
    >
      <img
        data-streamer-mode-hide="Picture"
        src={retry.src}
        alt={item.alt}
        className={cn("object-cover", sizeClass)}
        style={{ aspectRatio: ratio }}
        loading="lazy"
        decoding="async"
        onLoad={retry.onLoad}
        onError={retry.onError}
      />
    </button>
  );
}

function FileChip({
  align,
  path,
  projectId,
  onOpenLocalFileLink,
}: {
  align: "start" | "end";
  path: string;
  projectId?: string;
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
}) {
  const baseClass = cn(
    "inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-foreground/10 px-2 text-xs text-foreground",
    align === "end" ? "bg-surface-raised" : "bg-surface-recessed",
  );
  const name = fileNameFromPath(path);
  const cloudKey = storedFileKey(path);
  const body = (
    <>
      <AttachmentFileIcon name={name} />
      <span className="truncate">{name}</span>
      {cloudKey !== null ? (
        <Icon
          name="Cloud"
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : null}
    </>
  );

  if (cloudKey !== null) {
    return (
      <button
        type="button"
        title={`Open ${name} from Cloud Storage`}
        className={cn(baseClass, "cursor-pointer hover:bg-state-hover")}
        onClick={() => openStoredFile(cloudKey)}
      >
        {body}
      </button>
    );
  }

  const href = projectAttachmentUrl(path, projectId);
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className={cn(baseClass, "cursor-pointer hover:bg-state-hover")}
      >
        {body}
      </a>
    );
  }

  if (onOpenLocalFileLink && isAbsolutePath(path)) {
    return (
      <button
        type="button"
        className={cn(baseClass, "cursor-pointer hover:bg-state-hover")}
        onClick={() => onOpenLocalFileLink({ lineRange: null, path })}
      >
        {body}
      </button>
    );
  }

  return <span className={cn(baseClass, "cursor-default")}>{body}</span>;
}

export function ConversationAttachments({
  align = "start",
  filePaths,
  imageItems,
  onOpenLocalFileLink,
  projectId,
}: ConversationAttachmentItems & {
  align?: "start" | "end";
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  projectId?: string;
}) {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);

  useEffect(() => {
    if (activeIndex !== null && activeIndex >= imageItems.length) {
      setActiveIndex(null);
    }
  }, [activeIndex, imageItems.length]);

  if (filePaths.length === 0 && imageItems.length === 0) return null;

  const current = activeIndex !== null ? (imageItems[activeIndex] ?? null) : null;
  const justify = align === "end" ? "justify-end" : "justify-start";
  const step = (direction: "previous" | "next") => {
    setActiveIndex((idx) =>
      idx === null || imageItems.length <= 1
        ? idx
        : getWrappedImageIndex({
            currentIndex: idx,
            direction,
            itemCount: imageItems.length,
          }),
    );
  };

  return (
    <div className="mt-2 space-y-2">
      {imageItems.length > 0 ? (
        <div className={cn("flex flex-wrap gap-2", justify)}>
          {imageItems.map((item, idx) => (
            <ImageTile
              key={`${item.src}-${idx}`}
              align={align}
              item={item}
              onOpen={() => setActiveIndex(idx)}
            />
          ))}
        </div>
      ) : null}
      {filePaths.length > 0 ? (
        <div className={cn("flex flex-wrap gap-1.5", justify)}>
          {filePaths.map((path) => (
            <FileChip
              key={path}
              align={align}
              path={path}
              projectId={projectId}
              onOpenLocalFileLink={onOpenLocalFileLink}
            />
          ))}
        </div>
      ) : null}
      <ImageLightbox
        title="Attached image preview"
        imageSrc={current?.src ?? null}
        imageAlt={current?.alt ?? "Attached image"}
        hasMultipleImages={imageItems.length > 1}
        onPrevious={() => step("previous")}
        onNext={() => step("next")}
        onClose={() => setActiveIndex(null)}
      />
    </div>
  );
}
