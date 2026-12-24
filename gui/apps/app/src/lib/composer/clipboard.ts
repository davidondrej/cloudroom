// Copying text, rich text and images, with the toast that follows.
import { useEffect, useState } from "react";
import { appToast } from "@/components/ui/app-toast";
import { nativeHaptic } from "@/lib/native-app";

interface CopyToClipboardOptions {
  /** Left out: the usual "Copied" toast, or none from `useClipboardCopy`. Null or empty: none. */
  successMessage?: string | null;
  errorMessage?: string | null;
  imageUrl?: string;
  html?: string;
  chatMessage?: boolean;
}

export interface ClipboardCopyOptions extends Omit<
  CopyToClipboardOptions,
  "html"
> {
  text: string;
  resetMs?: number;
}

const textBlob = (type: string, content: string) =>
  new Blob([content], { type });

/** Runs a clipboard write. False when the browser lacks the API or refuses. */
async function succeeds(write: () => Promise<void>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch {
    return false;
  }
}

/** The old copy command, through a hidden textarea. Focus and selection end up as they were. */
function copyWithCommand(text: string, html?: string): boolean {
  const selection = document.getSelection();
  const ranges = Array.from(
    { length: selection?.rangeCount ?? 0 },
    (_, index) => selection?.getRangeAt(index).cloneRange(),
  );
  const focused = document.activeElement;
  const textarea = document.createElement("textarea");
  // The command needs a selection, so empty text copies through a space.
  textarea.value = html === undefined ? text : text || " ";
  textarea.readOnly = true;
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.cssText =
    "position: fixed; top: 0; left: -9999px; width: 1px; height: 1px; opacity: 0";
  let wroteHtml = false;
  const setBothTypes = (event: ClipboardEvent) => {
    if (html === undefined || !event.clipboardData) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", text);
    event.clipboardData.setData("text/html", html);
    wroteHtml = true;
  };
  document.addEventListener("copy", setBothTypes, true);
  try {
    document.body.append(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    // iPhones select nothing in a read-only field with select() alone.
    textarea.setSelectionRange(0, textarea.value.length);
    return document.execCommand("copy") && (html === undefined || wroteHtml);
  } catch {
    return false;
  } finally {
    document.removeEventListener("copy", setBothTypes, true);
    textarea.remove();
    // Focus first: focusing an editor moves its caret.
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    selection?.removeAllRanges();
    for (const range of ranges) if (range) selection?.addRange(range);
  }
}

export const copyTextToClipboard = async (text: string): Promise<boolean> =>
  (await succeeds(() => navigator.clipboard.writeText(text))) ||
  copyWithCommand(text);

const copyHtml = async (text: string, html: string): Promise<boolean> =>
  (await succeeds(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": textBlob("text/plain", text),
        "text/html": textBlob("text/html", html),
      }),
    ]),
  )) ||
  copyWithCommand(text, html) ||
  copyTextToClipboard(text);

/** Clipboards only take PNG, so other image types are redrawn. */
async function loadPng(url: string): Promise<Blob> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `The clipboard image request failed with ${response.status}`,
    );
  }
  const blob = await response.blob();
  if (blob.type === "image/png") return blob;
  // Through an <img>: createImageBitmap can't read SVG files.
  const source = URL.createObjectURL(blob);
  try {
    const image = Object.assign(new Image(), { src: source });
    await image.decode();
    const { naturalWidth: width, naturalHeight: height } = image;
    const canvas = Object.assign(document.createElement("canvas"), {
      width,
      height,
    });
    const context = canvas.getContext("2d");
    if (!context)
      throw new Error("The browser cannot convert the clipboard image");
    context.drawImage(image, 0, 0);
    const png = await new Promise<Blob | null>((done) =>
      canvas.toBlob(done, "image/png"),
    );
    if (!png) throw new Error("The browser cannot encode the clipboard image");
    return png;
  } finally {
    URL.revokeObjectURL(source);
  }
}

/** A refused write drops the image, so nobody else would catch it failing to load later. */
function neverUnhandled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

/** The PNG goes in as a promise: Safari only allows a write that starts inside the click. */
const copyImage = (text: string, imageUrl: string): Promise<boolean> =>
  succeeds(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        "image/png": neverUnhandled(loadPng(imageUrl)),
        ...(text ? { "text/plain": textBlob("text/plain", text) } : {}),
      }),
    ]),
  );

export async function copyToClipboardWithToast(
  text: string,
  options: CopyToClipboardOptions = {},
): Promise<boolean> {
  const {
    successMessage,
    errorMessage = "Failed to copy",
    imageUrl,
    html,
    chatMessage,
  } = options;
  const copied = await (imageUrl
    ? copyImage(text, imageUrl)
    : html
      ? copyHtml(text, html)
      : copyTextToClipboard(text));
  if (!copied) {
    if (errorMessage) appToast.error(errorMessage);
    return false;
  }
  nativeHaptic("light");
  if (chatMessage) {
    document.dispatchEvent(
      new CustomEvent("cloudroom:chat-copied", { detail: text }),
    );
  }
  if (successMessage === undefined) appToast.copied();
  else if (successMessage) appToast.success(successMessage);
  return true;
}

/** A copy button's state: `copied` is true for a moment after it worked. The button shows that, so no toast. */
export function useClipboardCopy({
  text,
  resetMs = 2000,
  successMessage = null,
  ...options
}: ClipboardCopyOptions) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(setCopied, resetMs, false);
    return () => clearTimeout(timer);
  }, [copied, resetMs]);

  const copy = async (event?: {
    currentTarget: EventTarget | null;
  }): Promise<void> => {
    if (copied || !(text || options.imageUrl)) return;
    const button = event?.currentTarget;
    const isInChat =
      button instanceof Element &&
      button.closest("[data-timeline-row-id]") !== null;
    const chatMessage = options.chatMessage || isInChat;
    const toastOptions = { ...options, successMessage, chatMessage };
    if (await copyToClipboardWithToast(text, toastOptions)) setCopied(true);
  };
  return { copied, copy };
}
