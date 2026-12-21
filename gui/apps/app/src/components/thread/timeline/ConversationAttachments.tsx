import { useEffect, useState } from "react";
import { storedFileKey } from "@cloudroom/domain";
import { Icon } from "@cloudroom/shared-ui/icon";
import type { TimelineConversationAttachments } from "@cloudroom/server-contract";
import { fileNameFromPath } from "@cloudroom/thread-view";
import {
  ImageLightbox,
  getWrappedImageIndex,
} from "../../ui/image-lightbox.js";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { buildProjectAttachmentContentUrl } from "@/lib/file-content-urls";
import { getLocalAttachmentAspectRatio } from "@/lib/attachment-local-previews";
import { AttachmentFileIcon } from "@/components/promptbox/AttachmentPreview";
import { openStoredFile } from "@/lib/stored-uploads";
import { useCloudImageRetry } from "@/cloud/cloud-image-retry";
import type {
  ThreadTimelineLocalFileLinkHandler,
  UserAttachmentImageSrcResolver,
} from "./types.js";

interface ConversationImageItem {
  alt: string;
  aspectRatio?: number | null;
  src: string;
}

const FALLBACK_IMAGE_ASPECT_RATIO = 4 / 3;

export interface ConversationAttachmentItems {
  filePaths: string[];
  imageItems: ConversationImageItem[];
}

interface ConversationAttachmentsProps extends ConversationAttachmentItems {
  align?: "start" | "end";
  onOpenLocalFileLink?: ThreadTimelineLocalFileLinkHandler;
  projectId?: string;
}

interface BuildAttachmentItemsArgs {
  attachments: TimelineConversationAttachments | null;
  projectId?: string;
  resolveUserAttachmentImageSrc?: UserAttachmentImageSrcResolver;
}

interface ProjectAttachmentHrefArgs {
  path: string;
  projectId: string | undefined;
}

interface PathClassificationArgs {
  path: string;
}

const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-zA-Z]:[\\/]/u;
const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

function isAbsoluteLocalPath({ path }: PathClassificationArgs): boolean {
  return path.startsWith("/") || WINDOWS_ABSOLUTE_PATH_PATTERN.test(path);
}

function isProjectAttachmentPath({ path }: PathClassificationArgs): boolean {
  return (
    path.length > 0 &&
    !path.startsWith("\\") &&
    !isAbsoluteLocalPath({ path }) &&
    !URL_SCHEME_PATTERN.test(path)
  );
}

function projectAttachmentHref({
  path,
  projectId,
}: ProjectAttachmentHrefArgs): string | null {
  if (!projectId || !isProjectAttachmentPath({ path })) {
    return null;
  }

  return buildProjectAttachmentContentUrl(projectId, path);
}

export function buildAttachmentItems({
  attachments,
  projectId,
  resolveUserAttachmentImageSrc,
}: BuildAttachmentItemsArgs): ConversationAttachmentItems {
  if (!attachments) {
    return {
      filePaths: [],
      imageItems: [],
    };
  }

  const imageItems: ConversationImageItem[] = [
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
  ];

  return {
    filePaths: attachments.localFilePaths,
    imageItems,
  };
}

function ConversationImageTile({
  align,
  imageItem,
  onOpen,
}: {
  align: "start" | "end";
  imageItem: ConversationImageItem;
  onOpen: () => void;
}) {
  const cloudImage = useCloudImageRetry(imageItem.src);
  const sizeClass = align === "end" ? "h-20 max-w-36" : "h-16 w-24";
  if (cloudImage.waitingForWake) {
    return (
      <span
        className={cn(
          "inline-flex flex-col items-center justify-center gap-1 px-2 text-center text-2xs text-muted-foreground",
          sizeClass,
          align === "end"
            ? "rounded-lg border border-border bg-surface-raised"
            : "rounded-md border border-border bg-surface-recessed",
        )}
        style={{
          aspectRatio: `auto ${imageItem.aspectRatio ?? FALLBACK_IMAGE_ASPECT_RATIO}`,
        }}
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
      title={imageItem.alt}
    >
      <img
        src={cloudImage.src}
        alt={imageItem.alt}
        className={cn("object-cover", sizeClass)}
        style={{
          aspectRatio: `auto ${imageItem.aspectRatio ?? FALLBACK_IMAGE_ASPECT_RATIO}`,
        }}
        loading="lazy"
        decoding="async"
        onLoad={cloudImage.onLoad}
        onError={cloudImage.onError}
      />
    </button>
  );
}

export function ConversationAttachments({
  align = "start",
  filePaths,
  imageItems,
  onOpenLocalFileLink,
  projectId,
}: ConversationAttachmentsProps) {
  const [expandedImageIndex, setExpandedImageIndex] = useState<number | null>(
    null,
  );
  const currentImageItem =
    expandedImageIndex === null
      ? null
      : (imageItems[expandedImageIndex] ?? null);
  const hasMultipleImages = imageItems.length > 1;
  const justifyClassName = align === "end" ? "justify-end" : "justify-start";

  useEffect(() => {
    if (expandedImageIndex === null || expandedImageIndex < imageItems.length) {
      return;
    }
    setExpandedImageIndex(null);
  }, [expandedImageIndex, imageItems.length]);

  if (filePaths.length === 0 && imageItems.length === 0) {
    return null;
  }

  return (
    <div className="mt-2 space-y-2">
      {imageItems.length > 0 ? (
        <div className={cn("flex flex-wrap gap-2", justifyClassName)}>
          {imageItems.map((imageItem, index) => (
            <ConversationImageTile
              key={`${imageItem.src}-${index}`}
              align={align}
              imageItem={imageItem}
              onOpen={() => setExpandedImageIndex(index)}
            />
          ))}
        </div>
      ) : null}
      {filePaths.length > 0 ? (
        <div className={cn("flex flex-wrap gap-1.5", justifyClassName)}>
          {filePaths.map((path) => {
            const className = cn(
              "inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg border border-foreground/10 px-2 text-xs text-foreground",
              align === "end" ? "bg-surface-raised" : "bg-surface-recessed",
            );
            const name = fileNameFromPath(path);
            const stored = storedFileKey(path);
            const label = (
              <>
                <AttachmentFileIcon name={name} />
                <span className="truncate">{name}</span>
                {stored !== null ? (
                  <Icon
                    name="Cloud"
                    className="size-3.5 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                ) : null}
              </>
            );
            if (stored !== null) {
              return (
                <button
                  key={path}
                  type="button"
                  title={`Open ${name} from Cloud Storage`}
                  className={cn(className, "cursor-pointer hover:bg-state-hover")}
                  onClick={() => openStoredFile(stored)}
                >
                  {label}
                </button>
              );
            }
            const attachmentHref = projectAttachmentHref({ path, projectId });

            if (attachmentHref) {
              return (
                <a
                  key={path}
                  href={attachmentHref}
                  target="_blank"
                  rel="noreferrer"
                  className={cn(
                    className,
                    "cursor-pointer hover:bg-state-hover",
                  )}
                >
                  {label}
                </a>
              );
            }

            if (!onOpenLocalFileLink || !isAbsoluteLocalPath({ path })) {
              return (
                <span key={path} className={cn(className, "cursor-default")}>
                  {label}
                </span>
              );
            }

            return (
              <button
                key={path}
                type="button"
                className={cn(className, "cursor-pointer hover:bg-state-hover")}
                onClick={() => {
                  onOpenLocalFileLink({ lineRange: null, path });
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      ) : null}
      <ImageLightbox
        title="Attached image preview"
        imageSrc={currentImageItem?.src ?? null}
        imageAlt={currentImageItem?.alt ?? "Attached image"}
        hasMultipleImages={hasMultipleImages}
        onPrevious={() => {
          setExpandedImageIndex(
            expandedImageIndex === null || imageItems.length <= 1
              ? expandedImageIndex
              : getWrappedImageIndex({
                  currentIndex: expandedImageIndex,
                  direction: "previous",
                  itemCount: imageItems.length,
                }),
          );
        }}
        onNext={() => {
          setExpandedImageIndex(
            expandedImageIndex === null || imageItems.length <= 1
              ? expandedImageIndex
              : getWrappedImageIndex({
                  currentIndex: expandedImageIndex,
                  direction: "next",
                  itemCount: imageItems.length,
                }),
          );
        }}
        onClose={() => setExpandedImageIndex(null)}
      />
    </div>
  );
}
