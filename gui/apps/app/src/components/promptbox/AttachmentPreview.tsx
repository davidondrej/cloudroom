import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  getWrappedImageIndex,
  ImageLightbox,
} from "@/components/ui/image-lightbox.js";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import type { PromptDraftAttachment } from "@cloudroom/client-core";
import { formatStoredSize, storedFileKey } from "@cloudroom/domain";
import { toUserAttachmentImageSrc } from "@/lib/links/content-urls";
import {
  type AttachmentThumbnail,
  canMakeAttachmentThumbnails,
  getAttachmentThumbnail,
  getLocalAttachmentPreviewSrc,
  releaseLocalAttachmentPreview,
  rememberLocalAttachmentAspectRatio,
} from "@/lib/composer/image-previews";
import { formatFileSize } from "@/lib/format-file-size";
import { noteStillStored } from "@/lib/stored-uploads";

export function resolveAttachmentPreviewSrc(
  path: string,
  attachmentProjectId: string | undefined,
  threadId?: string,
): string {
  return (
    getLocalAttachmentPreviewSrc(path) ??
    toUserAttachmentImageSrc(path, attachmentProjectId, threadId)
  );
}

/**
 * Returns a small copy of an image for tiny tiles, the full image if no copy
 * can be made, or null while the copy is still being made.
 */
export function useAttachmentThumbnail(
  src: string,
): (Partial<AttachmentThumbnail> & { src: string }) | null {
  const enabled = canMakeAttachmentThumbnails();
  const [result, setResult] = useState<{
    for: string;
    thumbnail: AttachmentThumbnail | null;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void getAttachmentThumbnail(src).then((thumbnail) => {
      if (!cancelled) setResult({ for: src, thumbnail });
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, src]);
  if (!enabled) return { src };
  if (result?.for !== src) return null;
  return result.thumbnail ?? { src };
}

function AttachmentImageThumbnail({
  path,
  name,
  src,
}: {
  path: string;
  name: string;
  src: string;
}) {
  const thumbnail = useAttachmentThumbnail(src);
  useEffect(() => {
    if (thumbnail?.width !== undefined && thumbnail.height !== undefined) {
      rememberLocalAttachmentAspectRatio(
        path,
        thumbnail.width,
        thumbnail.height,
      );
    }
  }, [path, thumbnail]);
  const className =
    "size-14 rounded-[10px] object-cover outline-1 -outline-offset-1 outline-foreground/10 transition-colors group-hover/attachment-image:outline-foreground/40";
  if (thumbnail === null) {
    return <span aria-hidden="true" className={className} />;
  }
  return (
    <img
      data-streamer-mode-hide="Picture"
      src={thumbnail.src}
      alt={name}
      className={className}
      loading="lazy"
      decoding="async"
      onLoad={(event) => {
        if (thumbnail.width === undefined) {
          rememberLocalAttachmentAspectRatio(
            path,
            event.currentTarget.naturalWidth,
            event.currentTarget.naturalHeight,
          );
        }
      }}
    />
  );
}

const FILE_TYPES: Array<[RegExp, IconName, string]> = [
  [/^pdf$/, "FileText", "text-red-400"],
  [/^(xlsx?|csv|tsv|numbers|ods)$/, "FileSpreadsheet", "text-emerald-400"],
  [/^(zip|tar|gz|tgz|rar|7z|bz2|xz)$/, "FileZip", "text-amber-400"],
  [/^(docx?|rtf|pages|odt|pptx?|key)$/, "FileText", "text-sky-400"],
  [/^(mp3|wav|m4a|aac|flac|ogg)$/, "FileAudio", "text-pink-400"],
  [/^(mp4|mov|webm|mkv|avi)$/, "FileVideo", "text-pink-400"],
  [
    /^(ts|tsx|js|jsx|mjs|cjs|py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|sh|zsh|sql|json|ya?ml|toml|xml|html?|css|scss|vue|svelte)$/,
    "FileCode",
    "text-violet-400",
  ],
];

export function AttachmentFileIcon({ name }: { name: string }) {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const match = FILE_TYPES.find(([pattern]) => pattern.test(extension));
  return (
    <Icon
      name={match?.[1] ?? "FileText"}
      className={`size-4 shrink-0 ${match?.[2] ?? "text-muted-foreground"}`}
    />
  );
}

/** A file in the chat box: attached, or on its way to cloud storage. */
export function AttachmentChip({
  name,
  size,
  removeLabel,
  onRemove,
  children,
}: {
  name: string;
  size: string | null;
  removeLabel: string;
  onRemove?: () => void;
  children?: ReactNode;
}) {
  return (
    <span className="relative inline-flex h-7 max-w-full items-center gap-1.5 overflow-hidden rounded-lg border border-foreground/10 bg-surface-recessed pl-2 pr-1.5 text-xs text-foreground">
      <AttachmentFileIcon name={name} />
      <span className="truncate">{name}</span>
      {size !== null ? (
        <span className="shrink-0 text-subtle-foreground">{size}</span>
      ) : null}
      {children}
      {onRemove ? (
        <span className="relative size-4 shrink-0">
          <button
            type="button"
            onClick={(event) => {
              event.currentTarget.blur();
              onRemove();
            }}
            className="group/attachment-remove-file absolute left-1/2 top-1/2 inline-flex size-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:size-7"
            aria-label={removeLabel}
          >
            <span className="inline-flex size-4 items-center justify-center rounded transition-colors group-hover/attachment-remove-file:bg-state-hover">
              <Icon name="X" className="size-3" />
            </span>
          </button>
        </span>
      ) : null}
    </span>
  );
}

function FileAttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: PromptDraftAttachment;
  onRemove?: (path: string) => void;
}) {
  const { name, path, sizeBytes } = attachment;
  const stored = storedFileKey(path);
  return (
    <AttachmentChip
      name={name}
      // A sent message being edited doesn't know its stored file's size.
      size={
        stored === null
          ? formatFileSize(sizeBytes)
          : sizeBytes > 0
            ? formatStoredSize(sizeBytes)
            : null
      }
      removeLabel={`Remove ${name}`}
      onRemove={
        onRemove &&
        (() => {
          onRemove(path);
          if (stored !== null) noteStillStored(stored, name);
        })
      }
    >
      {stored !== null ? (
        <span className="flex shrink-0 items-center gap-1 font-medium">
          <Icon name="Cloud" className="size-3.5" aria-hidden />
          In Cloud Storage
        </span>
      ) : null}
    </AttachmentChip>
  );
}

function isImageAttachment(attachment: PromptDraftAttachment): boolean {
  return (
    storedFileKey(attachment.path) === null &&
    (attachment.type === "localImage" ||
      attachment.mimeType?.toLowerCase().startsWith("image/") === true)
  );
}

/**
 * Counts images that are still uploading, so the composer can show a
 * placeholder tile for each until the real thumbnail lands.
 */
export function useUploadingImageCount(attachments: PromptDraftAttachment[]) {
  const [uploadingImageCount, setUploadingImageCount] = useState(0);
  const pendingUploadsRef = useRef(0);
  const imageCount = attachments.filter(isImageAttachment).length;
  const previousImageCountRef = useRef(imageCount);

  // Each landed image replaces one placeholder before paint, so no flash.
  useLayoutEffect(() => {
    const added = imageCount - previousImageCountRef.current;
    previousImageCountRef.current = imageCount;
    if (added > 0) {
      setUploadingImageCount((count) => Math.max(0, count - added));
    }
  }, [imageCount]);

  const trackUpload = useCallback(
    (files: File[], upload: void | Promise<void>) => {
      const images = files.filter((file) =>
        file.type.startsWith("image/"),
      ).length;
      if (images === 0) return;
      pendingUploadsRef.current += 1;
      setUploadingImageCount((count) => count + images);
      void Promise.resolve(upload).finally(() => {
        pendingUploadsRef.current -= 1;
        // Failed images never land, so clear leftovers once all uploads settle.
        if (pendingUploadsRef.current === 0) setUploadingImageCount(0);
      });
    },
    [],
  );

  return { uploadingImageCount, trackUpload };
}

interface AttachmentPreviewProps {
  attachments: PromptDraftAttachment[];
  uploadingImageCount?: number;
  compact?: boolean;
  attachmentProjectId?: string;
  threadId?: string;
  expandedImageIndex: number | null;
  onExpandedImageIndexChange: (index: number | null) => void;
  onRemoveAttachment?: (path: string) => void;
}

export function AttachmentPreview({
  attachments,
  uploadingImageCount = 0,
  compact = false,
  attachmentProjectId,
  threadId,
  expandedImageIndex,
  onExpandedImageIndexChange,
  onRemoveAttachment,
}: AttachmentPreviewProps) {
  const imageAttachments = attachments.filter(isImageAttachment);
  const nonImageAttachments = attachments.filter(
    (attachment) => !isImageAttachment(attachment),
  );
  const attachmentImageItems = imageAttachments.map((attachment) => ({
    alt: attachment.name,
    src: resolveAttachmentPreviewSrc(
      attachment.path,
      attachment.sourceProjectId ?? attachmentProjectId,
      threadId,
    ),
  }));
  const hasMultipleAttachmentImages = imageAttachments.length > 1;
  const currentAttachmentImage =
    expandedImageIndex !== null
      ? (attachmentImageItems[expandedImageIndex] ?? null)
      : null;

  useEffect(() => {
    if (expandedImageIndex === null) return;
    if (expandedImageIndex < imageAttachments.length) return;
    onExpandedImageIndexChange(null);
  }, [expandedImageIndex, imageAttachments.length, onExpandedImageIndexChange]);

  if (attachments.length === 0 && uploadingImageCount === 0) {
    return null;
  }

  return (
    <>
      {compact ? (
        <span
          data-promptbox-attachments=""
          role="img"
          aria-label={`${attachments.length} ${attachments.length === 1 ? "attachment" : "attachments"}`}
          className="ml-3 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-surface-recessed px-2 text-xs text-muted-foreground"
        >
          <Icon name="Paperclip" className="size-3.5" />
          <span aria-hidden="true">{attachments.length}</span>
        </span>
      ) : (
        <div className="mx-3 mb-1 mt-1">
          {imageAttachments.length > 0 || uploadingImageCount > 0 ? (
            <div className="mb-1.5 flex flex-wrap gap-1.5">
              {imageAttachments.map((attachment, index) => (
                <div
                  key={`${attachment.path}-${index}`}
                  className="group/attachment-image relative"
                >
                  <button
                    type="button"
                    className="flex cursor-zoom-in overflow-hidden rounded-[10px] bg-surface-recessed"
                    onClick={() => onExpandedImageIndexChange(index)}
                    title={attachment.name}
                  >
                    <AttachmentImageThumbnail
                      path={attachment.path}
                      name={attachment.name}
                      src={attachmentImageItems[index]?.src ?? ""}
                    />
                  </button>
                  {onRemoveAttachment ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.currentTarget.blur();
                        releaseLocalAttachmentPreview(attachment.path);
                        onRemoveAttachment(attachment.path);
                      }}
                      className="group/attachment-remove-image absolute right-1 top-1 z-10 inline-flex size-4 items-center justify-center rounded-full text-white opacity-0 transition-opacity group-hover/attachment-image:opacity-100 group-focus-within/attachment-image:opacity-100 pointer-coarse:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:-right-1 max-md:pointer-coarse:-top-1 max-md:pointer-coarse:size-7"
                      aria-label={`Remove ${attachment.name}`}
                    >
                      <span className="inline-flex size-4 items-center justify-center rounded-full bg-black/55 transition-colors group-hover/attachment-remove-image:bg-black/70">
                        <Icon name="X" className="size-3" />
                      </span>
                    </button>
                  ) : null}
                </div>
              ))}
              {Array.from({ length: uploadingImageCount }, (_, index) => (
                <div
                  key={`uploading-${index}`}
                  role="status"
                  aria-label="Uploading image"
                  className="flex size-14 items-center justify-center rounded-[10px] bg-surface-recessed text-muted-foreground motion-safe:animate-in motion-safe:fade-in motion-safe:duration-200"
                >
                  <Icon name="Spinner" className="size-4 animate-spin" />
                </div>
              ))}
            </div>
          ) : null}

          {nonImageAttachments.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {nonImageAttachments.map((attachment) => (
                <FileAttachmentChip
                  key={attachment.path}
                  attachment={attachment}
                  onRemove={onRemoveAttachment}
                />
              ))}
            </div>
          ) : null}
        </div>
      )}

      <ImageLightbox
        imageSrc={currentAttachmentImage?.src ?? null}
        imageAlt={currentAttachmentImage?.alt ?? "Attached image"}
        title="Attached image preview"
        hasMultipleImages={hasMultipleAttachmentImages}
        onPrevious={() => {
          onExpandedImageIndexChange(
            expandedImageIndex === null || attachmentImageItems.length <= 1
              ? expandedImageIndex
              : getWrappedImageIndex({
                  currentIndex: expandedImageIndex,
                  direction: "previous",
                  itemCount: attachmentImageItems.length,
                }),
          );
        }}
        onNext={() => {
          onExpandedImageIndexChange(
            expandedImageIndex === null || attachmentImageItems.length <= 1
              ? expandedImageIndex
              : getWrappedImageIndex({
                  currentIndex: expandedImageIndex,
                  direction: "next",
                  itemCount: attachmentImageItems.length,
                }),
          );
        }}
        onClose={() => onExpandedImageIndexChange(null)}
      />
    </>
  );
}
