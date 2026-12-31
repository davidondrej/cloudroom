import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { toast } from "sonner";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  definePluginApp,
  Markdown,
  ThreadChat,
  useRpc,
  type PluginThreadPanelProps,
  type ThreadChatMessageAction,
} from "@cloudroom/plugin-sdk/app";
import type { sideChatRpcContract } from "./server.js";

const PANEL_ACTION_ID = "side-chat";
const INTERACTIVE_DESCENDANT_SELECTOR =
  'a, button, input, select, textarea, summary, img, [role="button"], :not(pre) > code';
const QUOTE_MARKDOWN_CLASS =
  "text-xs leading-5 [&_blockquote]:my-1 [&_h1]:mb-1 [&_h1]:mt-0 [&_h1]:text-sm [&_h2]:mb-1 [&_h2]:mt-0 [&_h2]:text-sm [&_h3]:mb-1 [&_h3]:mt-0 [&_h3]:text-xs [&_li]:mb-0 [&_ol]:mb-1 [&_p]:mb-1 [&_ul]:mb-1";

type SideChatPanelParams = {
  threadId: string;
  sourceThreadId: string;
  sourceMessageText: string;
};

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parsePanelParams(value: unknown): SideChatPanelParams | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const threadId = nonEmptyString(record.threadId);
  const sourceThreadId = nonEmptyString(record.sourceThreadId);
  if (!threadId || !sourceThreadId) return null;
  return {
    threadId,
    sourceThreadId,
    sourceMessageText:
      typeof record.sourceMessageText === "string"
        ? record.sourceMessageText
        : "",
  };
}

async function createSideChatThread(
  sourceThreadId: string,
  anchorText: string,
): Promise<string> {
  const response = await fetch("/api/v1/plugins/side-chat/rpc/createSideChat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceThreadId, anchorText }),
  });
  const body = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!response.ok || body?.ok !== true) {
    const err = body?.error;
    const detail = nonEmptyString(
      typeof err === "object" && err !== null
        ? (err as { message?: unknown }).message
        : err,
    );
    throw new Error(
      detail ?? `rpc "createSideChat" failed (HTTP ${response.status})`,
    );
  }
  const result = body.result as { threadId?: unknown } | null | undefined;
  const threadId = nonEmptyString(result?.threadId);
  if (!threadId) {
    throw new Error("Plugin returned an unexpected createSideChat response.");
  }
  return threadId;
}

const pendingOpens = new Map<string, Promise<void>>();

function openSideChat(
  sourceThreadId: string,
  anchorText: string,
  openPanel: (options: {
    title: string;
    params: SideChatPanelParams;
  }) => boolean,
): Promise<void> {
  const key = JSON.stringify([sourceThreadId, anchorText]);
  const existing = pendingOpens.get(key);
  if (existing) return existing;

  const open = { timedOut: false, promise: undefined as Promise<void> | undefined };
  const timeoutId = setTimeout(() => {
    open.timedOut = true;
    if (pendingOpens.get(key) === open.promise) pendingOpens.delete(key);
    toast.error("Side chat creation timed out. Try again.");
  }, 15000);

  open.promise = (async () => {
    try {
      const threadId = await createSideChatThread(
        sourceThreadId,
        anchorText,
      ).catch((error: unknown) => {
        toast.error(`Failed to start side chat: ${formatError(error)}`);
        throw error;
      });
      // A create that lands after the toast is late: the user may already have retried, so the panel stays closed.
      if (!open.timedOut) {
        openPanel({
          title: "Side chat",
          params: { threadId, sourceThreadId, sourceMessageText: anchorText },
        });
      }
    } finally {
      clearTimeout(timeoutId);
      if (pendingOpens.get(key) === open.promise) pendingOpens.delete(key);
    }
  })();

  pendingOpens.set(key, open.promise);
  return open.promise;
}

function ReplyingTo({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = contentRef.current;
    if (!node || expanded) return;
    const measure = () =>
      setOverflows(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [expanded]);

  const toggle = () => setExpanded((current) => !current);
  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    if (
      !(event.target instanceof Element) ||
      !event.currentTarget.contains(event.target)
    ) {
      return;
    }
    const interactive = event.target.closest(INTERACTIVE_DESCENDANT_SELECTOR);
    if (interactive !== null && interactive !== event.currentTarget) return;
    toggle();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.target === event.currentTarget &&
      (event.key === "Enter" || event.key === " ")
    ) {
      event.preventDefault();
      toggle();
    }
  };

  return (
    <div className="mx-1 mb-2 flex flex-col items-start gap-1">
      <span className="text-xs leading-none text-muted-foreground">
        <Icon
          name="CornerDownRight"
          className="mr-1 inline-block size-3 align-middle"
        />
        Replying to
      </span>
      <div
        className={`max-w-full rounded-md bg-surface-recessed p-1.5 text-xs leading-5 text-foreground${overflows ? " cursor-pointer" : ""}`}
        role={overflows ? "button" : undefined}
        tabIndex={overflows ? 0 : undefined}
        aria-expanded={overflows ? expanded : undefined}
        title={
          overflows ? (expanded ? "Collapse" : "Show full message") : undefined
        }
        onClick={overflows ? handleClick : undefined}
        onKeyDown={overflows ? handleKeyDown : undefined}
      >
        <div
          ref={contentRef}
          className={
            expanded
              ? "break-words"
              : `max-h-20 overflow-hidden break-words${overflows ? " [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25rem),transparent)]" : ""}`
          }
        >
          <Markdown content={text} className={QUOTE_MARKDOWN_CLASS} />
        </div>
      </div>
    </div>
  );
}

function SideChatView({
  threadId,
  sourceThreadId,
  sourceMessageText,
}: SideChatPanelParams) {
  const rpc = useRpc<typeof sideChatRpcContract>();
  const messageActions = useMemo<ThreadChatMessageAction[]>(
    () => [
      {
        id: "send-to-main",
        title: "Send to main thread",
        icon: "ArrowTurnBackward",
        roles: ["assistant"],
        async run(message) {
          try {
            await rpc.call("sendToMain", {
              sourceThreadId,
              senderThreadId: threadId,
              text: message.text,
            });
            toast.success("Sent to main thread");
          } catch (error) {
            toast.error(`Failed to send to main thread: ${formatError(error)}`);
          }
        },
      },
    ],
    [rpc, sourceThreadId, threadId],
  );
  const quotedText = sourceMessageText.trim();

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ThreadChat
        threadId={threadId}
        variant="compact"
        layout="contained"
        permissionPolicy="editable"
        className="min-h-0 flex-1"
        leadingContent={
          quotedText ? (
            <ReplyingTo key={`${threadId}\0${quotedText}`} text={quotedText} />
          ) : undefined
        }
        messageActions={messageActions}
      />
    </div>
  );
}

function SideChatPanel({ params }: PluginThreadPanelProps) {
  const parsed = parsePanelParams(params);
  if (!parsed) {
    return (
      <div className="p-3 text-sm text-muted-foreground" role="alert">
        This side chat tab is missing its thread reference.
      </div>
    );
  }
  return <SideChatView {...parsed} />;
}

export default definePluginApp((app) => {
  app.slots.messageAction({
    id: "reply-in-side-chat",
    title: "Side chat",
    icon: "SideChat",
    run(context) {
      return openSideChat(
        context.threadId,
        context.selectedText ?? context.message.text,
        (options) =>
          context.openPanel({ actionId: PANEL_ACTION_ID, ...options }),
      );
    },
  });
  app.slots.threadPanelAction({
    id: PANEL_ACTION_ID,
    title: "Start side chat",
    icon: "SideChat",
    component: SideChatPanel,
    layout: "flush",
    run(context) {
      return openSideChat(context.threadId, "", (options) =>
        context.openPanel(options),
      );
    },
  });
});
