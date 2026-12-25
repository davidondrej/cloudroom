import { useEffect, useRef, useState } from "react";
import { sdk } from "@/lib/net/sdk";

export type PromptSuggestionAction = "shown" | "accepted";

const SWITCH_DEBOUNCE_MS = 400;

export function reportPromptSuggestion(
  threadId: string,
  action: PromptSuggestionAction,
): void {
  void sdk.cloudroom
    .promptSuggestionEvent({ threadId, action })
    .catch(() => {});
}

function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}

export function usePromptSuggestion(
  threadId: string,
  active: boolean,
  turnKey: string | number,
): string | null {
  const isVisible = useDocumentVisible();
  const enabled = active && isVisible;
  const requestKey = `${threadId}:${turnKey}`;
  const [result, setResult] = useState<{
    key: string;
    text: string | null;
  } | null>(null);
  const openedRef = useRef<{ threadId: string; at: number } | null>(null);
  useEffect(() => {
    const now = Date.now();
    if (openedRef.current?.threadId !== threadId) {
      openedRef.current = { threadId, at: now };
    }
    if (!enabled) return;
    const controller = new AbortController();
    const request = () => {
      sdk.cloudroom
        .promptSuggestion({ threadId }, controller.signal)
        .then(({ suggestion }) => {
          if (!controller.signal.aborted) {
            setResult({ key: requestKey, text: suggestion });
          }
        })
        .catch(() => {});
    };
    const delayMs = Math.max(
      0,
      SWITCH_DEBOUNCE_MS - (now - openedRef.current.at),
    );
    const timer = delayMs > 0 ? setTimeout(request, delayMs) : null;
    if (!timer) request();
    return () => {
      if (timer) clearTimeout(timer);
      controller.abort();
    };
  }, [threadId, enabled, requestKey]);
  return enabled && result?.key === requestKey ? result.text : null;
}
