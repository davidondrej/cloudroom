import { createContext, useContext, useRef, useState } from "react";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { appToast } from "@/components/ui/app-toast";
import { useSendThreadMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { useThread } from "@/hooks/queries/thread-queries";
import { ThreadRunningContext } from "./CloudLoginRow";

export interface ChoiceMessage {
  threadId: string;
  streaming: boolean;
  isLatestMessage: boolean;
}

export interface ChoiceItem {
  title: string;
  detail: string;
}

const ChoiceMessageContext = createContext<ChoiceMessage | null>(null);

export const ChoiceMessageProvider = ChoiceMessageContext.Provider;

export function useChoiceMessage(): ChoiceMessage | null {
  return useContext(ChoiceMessageContext);
}

const CODE_LIKE_PREFIX = /^(?:\{|\}|\[|\]|\/\/|\/\*)/u;
const CHOICE_SEPARATOR = /\s+(?:—|–|-)\s+|:\s+/u;

function cleanFragment(value: string): string {
  return value
    .trim()
    .replace(/^\*\*(.*)\*\*$/u, "$1")
    .replace(/^`(.*)`$/u, "$1")
    .trim();
}

/** Parses a ```choices fenced block (`Title — short detail`, one per line) into clickable buttons. */
export function parseChoices(
  code: string,
  streaming = false,
): ChoiceItem[] | null {
  const lines = code
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length < (streaming ? 1 : 2) || lines.length > 6) return null;

  const items: ChoiceItem[] = [];
  for (const raw of lines) {
    if (CODE_LIKE_PREFIX.test(raw)) return null;
    const stripped = raw
      .replace(/^(?:[-*•]|\d+[.)])\s+/u, "")
      .replace(/^`(.*)`$/u, "$1")
      .trim();
    if (!stripped) return null;
    const match = CHOICE_SEPARATOR.exec(stripped);
    const title = cleanFragment(
      match ? stripped.slice(0, match.index) : stripped,
    );
    const detail = match
      ? cleanFragment(stripped.slice(match.index + match[0].length))
      : "";
    if (!title) return null;
    items.push({ title, detail });
  }
  return items;
}

/** A ```choices block in an agent reply: clickable options that send the chosen reply in one click. */
export function ChoiceList({
  choices,
  message,
}: {
  choices: readonly ChoiceItem[];
  message: ChoiceMessage;
}) {
  const thread = useThread(message.threadId).data;
  const threadRunning = useContext(ThreadRunningContext);
  const sendMessage = useSendThreadMessage();
  const [pickedIndex, setPickedIndex] = useState<number | null>(null);
  const sendingRef = useRef(false);

  const closed = thread?.archivedAt != null || thread?.deletedAt != null;
  const interactive =
    message.isLatestMessage &&
    !message.streaming &&
    !threadRunning &&
    !closed &&
    pickedIndex === null;

  const handlePick = (index: number, item: ChoiceItem) => {
    if (!interactive || sendingRef.current) return;
    sendingRef.current = true;
    setPickedIndex(index);
    const text = item.detail ? `${item.title} — ${item.detail}` : item.title;
    void sendMessage
      .mutateAsync({
        id: message.threadId,
        input: [{ type: "text", text, mentions: [] }],
        mode: "queue-if-active",
        requestId: crypto.randomUUID(),
      })
      .catch((error: unknown) => {
        sendingRef.current = false;
        setPickedIndex(null);
        appToast.error(
          error instanceof Error ? error.message : "Failed to send message.",
        );
      });
  };

  return (
    <div
      className="my-3 flex flex-col gap-2"
      role="group"
      aria-label="Suggested options"
    >
      {choices.map((item, index) => {
        const picked = pickedIndex === index;
        const muted =
          (!interactive && !picked) || (pickedIndex !== null && !picked);
        return (
          <button
            key={`${index}:${item.title}`}
            type="button"
            disabled={!interactive}
            onClick={() => handlePick(index, item)}
            className={cn(
              "group/choice flex w-full items-center gap-3 rounded-lg border px-3.5 py-2.5 text-left transition-colors",
              picked
                ? "border-primary/50 bg-primary/10 text-foreground"
                : interactive
                  ? "cursor-pointer border-foreground/10 bg-surface-recessed text-foreground hover:border-foreground/40 hover:bg-foreground/[0.04]"
                  : "cursor-default border-foreground/10 bg-surface-recessed text-foreground",
              muted && "opacity-60",
            )}
          >
            <span
              className={cn(
                "flex size-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold transition-colors",
                picked
                  ? "bg-primary text-primary-foreground"
                  : interactive
                    ? "bg-foreground/[0.08] text-muted-foreground group-hover/choice:bg-primary/20 group-hover/choice:text-primary-text"
                    : "bg-foreground/[0.08] text-muted-foreground",
              )}
            >
              {index + 1}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[13.5px] font-medium leading-snug text-foreground">
                {item.title}
              </span>
              {item.detail ? (
                <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                  {item.detail}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">
              {picked && sendMessage.isPending ? (
                "Sending…"
              ) : (
                <Icon
                  name={picked ? "Check" : "ArrowRight"}
                  className={cn(
                    "size-3.5 transition-colors",
                    picked
                      ? "text-primary-text"
                      : interactive && "group-hover/choice:text-primary-text",
                  )}
                  aria-hidden
                />
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}
