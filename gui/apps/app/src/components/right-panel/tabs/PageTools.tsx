// The bar on the user's own site: comment, draw, tag (docs/scopes/page-tools.md).
// The page draws it (desktop/src/page-tools-preload.ts). This puts what the user points at in the message box.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useAtom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import {
  appendPageNoteToDraft,
  arePromptDraftStatesEqual,
  formatPageComment,
  formatPageElement,
  pageCommentsInDraft,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  roomDesktopPageBarSchema,
  type RoomDesktopBrowserApi,
  type RoomDesktopPageBar,
  type RoomDesktopPageToolsMessage,
  type RoomDesktopPageToolsState,
} from "@cloudroom/desktop-contract";
import {
  usePluginComposerHost,
  usePluginComposerHostDraft,
} from "@/components/plugin/plugin-composer-host";
import { decodeBase64Bytes } from "@/lib/composer/image-previews";
import { isLocalOnlyUrl, sandboxPreviewAddress } from "@/lib/links/addresses";
import { createJsonLocalStorage } from "@/lib/settings/storage";

/** Bottom center until the user moves it. The same spot on every site, also after a restart. */
const pageBarAtom = atomWithStorage<RoomDesktopPageBar>(
  "room.browser.pageBar",
  { x: 0.5, y: 1, small: false, hidden: false },
  createJsonLocalStorage(
    (value): value is RoomDesktopPageBar =>
      roomDesktopPageBarSchema.safeParse(value).success,
  ),
  { getOnInit: true },
);

const pageOf = (url: string) => sandboxPreviewAddress(url).split("#", 1)[0];

/** Its own component, so typing in the message box redraws only this. */
export function PageTools({
  desktopBrowser,
  isPageShown,
  isFocused,
  isControlled,
  tabId,
  url,
}: {
  desktopBrowser: RoomDesktopBrowserApi;
  isPageShown: boolean;
  /** The user is in this chat, not in one beside it. */
  isFocused: boolean;
  /** An agent is using this tab. The bar would be in its way. */
  isControlled: boolean;
  tabId: string;
  url: string;
}) {
  const host = usePluginComposerHost();
  const draft = usePluginComposerHostDraft(host);
  const [bar, setBar] = useAtom(pageBarAtom);
  const [undos, setUndos] = useState(0);
  /** The draft right after a drawing landed. Until it changes, an undo means the drawing. */
  const draftWithDrawing = useRef<PromptDraftState | null>(null);
  /** The file name of each view's drawing. */
  const drawings = useRef(new Map<string, string>());
  const lastDrawing = useRef(Promise.resolve());

  const comments = draft ? pageCommentsInDraft(draft) : [];
  const nextNumber = Math.max(0, ...comments.map(({ number }) => number)) + 1;
  const names = new Set(drawings.current.values());
  const state: RoomDesktopPageToolsState | null =
    draft && isLocalOnlyUrl(url) && !isControlled
      ? {
          bar,
          pins: comments
            .filter((note) => note.url.split("#", 1)[0] === pageOf(url))
            .map(({ number, selector }) => ({ number, selector })),
          nextNumber,
          hasDrawing: draft.attachments.some(({ name }) => names.has(name)),
          undos,
        }
      : null;
  const wanted = JSON.stringify(state);
  const site = URL.canParse(url) ? new URL(url).origin : "";
  useEffect(() => {
    // A hidden page keeps what it shows. A tab that was unloaded meanwhile needs it again.
    if (!isPageShown) return;
    desktopBrowser.setPageTools?.({ tabId, state: JSON.parse(wanted) });
  }, [desktopBrowser, isPageShown, site, tabId, wanted]);

  /** A new drawing on the same view replaces its picture. An empty one takes it away. */
  async function putDrawing(view: string, picture: string | null) {
    const old = drawings.current.get(view);
    if (picture !== null) {
      const name = `drawing-${Date.now()}.jpg`;
      const bytes = decodeBase64Bytes(picture.split(",", 2)[1] ?? "");
      drawings.current.set(view, name);
      await host?.attachFiles?.([
        new File([bytes.slice()], name, { type: "image/jpeg" }),
      ]);
      host?.focus();
    }
    if (!host) return;
    if (old !== undefined) {
      if (picture === null) drawings.current.delete(view);
      const now = host.getCurrent();
      host.setDraft({
        ...now,
        attachments: now.attachments.filter(({ name }) => name !== old),
      });
    }
    draftWithDrawing.current = picture === null ? null : host.getCurrent();
  }

  const onUndo = useEffectEvent((event: KeyboardEvent) => {
    if (
      !(event.metaKey || event.ctrlKey) ||
      event.shiftKey ||
      event.key.toLowerCase() !== "z" ||
      !(event.target instanceof Element) ||
      !event.target.closest("[data-promptbox]") ||
      !state?.hasDrawing ||
      !host ||
      !draftWithDrawing.current ||
      !arePromptDraftStatesEqual(draftWithDrawing.current, host.getCurrent())
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    setUndos((count) => count + 1);
  });
  useEffect(() => {
    if (!isPageShown || !isFocused) return;
    const listener = (event: KeyboardEvent) => onUndo(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [isFocused, isPageShown]);

  const onMessage = useEffectEvent((message: RoomDesktopPageToolsMessage) => {
    if (message.tabId !== tabId || !host) return;
    const { event, picture } = message;
    if (event.type === "bar") setBar(event.bar);
    else if (event.type === "comment")
      host.setDraft(
        appendPageNoteToDraft(
          host.getCurrent(),
          formatPageComment(
            nextNumber,
            event.text,
            sandboxPreviewAddress(url),
            event.element,
          ),
        ),
      );
    else if (event.type === "tag") {
      host.setDraft(
        appendPageNoteToDraft(
          host.getCurrent(),
          formatPageElement(sandboxPreviewAddress(url), event.element),
        ),
      );
      host.focus();
    } else if (event.isEmpty || picture !== null)
      lastDrawing.current = lastDrawing.current
        .then(() => putDrawing(event.view, picture))
        .catch(() => undefined);
  });
  useEffect(
    () => desktopBrowser.onPageTools?.((message) => onMessage(message)),
    [desktopBrowser],
  );

  return null;
}
