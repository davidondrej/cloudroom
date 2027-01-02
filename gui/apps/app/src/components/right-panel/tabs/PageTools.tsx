// The bar on the user's own site: comment, draw, tag (docs/scopes/page-tools.md).
// The page draws it (desktop/src/page-tools-preload.ts). This puts what the user points at in the message box.
// It also has the page show what the agent changed (desktop/src/page-refresh.ts).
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
import { wsManager } from "@/lib/net/socket";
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

/** The view each drawing's picture shows, by file name. It outlives the tab: one you come back to still knows its own. */
const drawings = new Map<string, string>();

/** After an agent's step. The later ones are for a server that has to restart or build first. */
const CHECK_AFTER_MS = [500, 5_000, 20_000];

/** Without a jump mark. An address like `#/cart` is a page of its own. */
const pageOf = (url: string) =>
  sandboxPreviewAddress(url).replace(/#(?!!?\/).*$/u, "");

/** Its own component, so typing in the message box redraws only this. */
export function PageTools({
  desktopBrowser,
  isPageShown,
  isFocused,
  isControlled,
  tabId,
  threadId,
  url,
}: {
  desktopBrowser: RoomDesktopBrowserApi;
  isPageShown: boolean;
  /** The user is in this chat, not in one beside it. */
  isFocused: boolean;
  /** An agent is using this tab. The bar would be in its way. */
  isControlled: boolean;
  tabId: string;
  threadId: string;
  url: string;
}) {
  const host = usePluginComposerHost();
  const draft = usePluginComposerHostDraft(host);
  const [bar, setBar] = useAtom(pageBarAtom);
  const [undos, setUndos] = useState(0);
  /** The draft right after a drawing landed. Until it changes, an undo means the drawing. */
  const draftWithDrawing = useRef<PromptDraftState | null>(null);
  const lastDrawing = useRef(Promise.resolve());

  const comments = draft ? pageCommentsInDraft(draft) : [];
  const nextNumber = Math.max(0, ...comments.map(({ number }) => number)) + 1;
  const state: RoomDesktopPageToolsState | null =
    draft && isLocalOnlyUrl(url) && !isControlled
      ? {
          bar,
          pins: comments
            .filter((note) => pageOf(note.url) === pageOf(url))
            .map(({ number, selector }) => ({ number, selector })),
          nextNumber,
          hasDrawing: draft.attachments.some(({ name }) =>
            drawings.get(name)?.startsWith(`${tabId} `),
          ),
          undos,
        }
      : null;
  const wanted = JSON.stringify(state);
  const site = URL.canParse(url) ? new URL(url).origin : "";
  const canCheck = isLocalOnlyUrl(url) && !isControlled;
  useEffect(() => {
    // A hidden page keeps what it shows. A tab that was unloaded meanwhile needs it again.
    if (!isPageShown) return;
    desktopBrowser.setPageTools?.({ tabId, state: JSON.parse(wanted) });
  }, [desktopBrowser, isPageShown, site, tabId, wanted]);

  useEffect(() => {
    if (!canCheck) return;
    const checkIn = (ms: number) =>
      window.setTimeout(() => desktopBrowser.refreshIfChanged?.(tabId), ms);
    // The user is back on a page that may have changed meanwhile.
    let timers = [checkIn(500)];
    const stop = wsManager.onChanged((message) => {
      if (
        message.entity === "thread" &&
        message.id === threadId &&
        message.metadata?.eventTypes?.some((type) =>
          ["item/completed", "turn/completed"].includes(type),
        )
      ) {
        timers.forEach(clearTimeout);
        timers = CHECK_AFTER_MS.map(checkIn);
      }
    });
    return () => {
      timers.forEach(clearTimeout);
      stop();
    };
  }, [canCheck, desktopBrowser, isPageShown, tabId, threadId]);

  /** A new drawing on the same view replaces its picture. An empty one takes it away. */
  async function putDrawing(view: string, picture: string | null) {
    if (!host) return;
    const name = `drawing-${Date.now()}.jpg`;
    if (picture !== null) {
      const bytes = decodeBase64Bytes(picture.split(",", 2)[1] ?? "");
      drawings.set(name, view);
      await host.attachFiles?.([
        new File([bytes.slice()], name, { type: "image/jpeg" }),
      ]);
      host.focus();
    }
    const now = host.getCurrent();
    // An upload that failed takes nothing away.
    if (picture === null || now.attachments.some((file) => file.name === name))
      host.setDraft({
        ...now,
        attachments: now.attachments.filter(
          (file) => file.name === name || drawings.get(file.name) !== view,
        ),
      });
    draftWithDrawing.current = host.getCurrent();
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
        .then(() => putDrawing(`${tabId} ${event.view}`, picture))
        .catch(() => undefined);
  });
  useEffect(
    () => desktopBrowser.onPageTools?.((message) => onMessage(message)),
    [desktopBrowser],
  );

  return null;
}
