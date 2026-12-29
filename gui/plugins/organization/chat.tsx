import { useEffect, useRef, useState } from "react";
import { experimental_Icon as Icon, Markdown, useRpc } from "@cloudroom/plugin-sdk/app";
import type { OrgMessage, orgRpcContract } from "./contract.js";
import { errorText, primary } from "./settings.js";

// Multiplayer threads (docs/scopes/organizations.md#multiplayer-threads): a teammate's messages, and for a guest, who
// was tagged in the chat with @, a live view and a box to type in.

export function Messages({ messages, ownerName }: { messages: OrgMessage[]; ownerName: string }) {
  return messages.map((item, index) => (
    <div key={item.id ?? index} className={item.role === "user" ? "rounded-xl bg-muted/50 px-4 py-3" : "px-1"}>
      <div className="mb-1 text-xs text-muted-foreground">{item.role === "user" ? (item.from ?? ownerName) : "Agent"}</div>
      <Markdown content={words(item)} />
    </div>
  ));
}
const words = ({ text, from }: OrgMessage) => (from && text.startsWith(`${from}: `) ? text.slice(from.length + 2) : text);
/** Later answers hold only the newest messages: they replace the end of what shows. */
const joined = (shown: OrgMessage[], newest: OrgMessage[]) => {
  const at = shown.findIndex((item) => item.id === newest[0]?.id);
  return newest.length ? [...(at < 0 ? shown : shown.slice(0, at)), ...newest] : shown;
};

export function GuestChat({ owner, ownerName, thread }: { owner: string; ownerName: string; thread: string }) {
  const rpc = useRpc<typeof orgRpcContract>();
  const [messages, setMessages] = useState<OrgMessage[] | null>(null);
  const [working, setWorking] = useState(false);
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState<{ id: string; text: string; busy: boolean; failed?: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const askNow = useRef(() => {}), bottom = useRef<HTMLDivElement>(null), atBottom = useRef(true);

  // Asks for new messages one request at a time, only while the window shows. The website sets the pace.
  useEffect(() => {
    let stopped = false, seen: string | undefined;
    const shows = () => document.visibilityState === "visible";
    void (async () => {
      while (!stopped) {
        let next = 20_000;
        if (shows()) {
          try {
            const first = !seen, view = await rpc.call("view", { owner, thread, ...(seen ? { seen } : {}) });
            if (stopped) return;
            setMessages((shown) => (first || !shown ? view.messages : joined(shown, view.messages)));
            setWorking(view.working);
            setProblem(null);
            seen = view.seen;
            next = view.next_ms;
          } catch (failure) { if (stopped) return; setProblem(errorText(failure)); }
        }
        await new Promise<void>((resolve) => { const timer = setTimeout(resolve, next); askNow.current = () => { clearTimeout(timer); resolve(); }; });
      }
    })();
    const onShow = () => { if (shows()) askNow.current(); };
    document.addEventListener("visibilitychange", onShow);
    return () => { stopped = true; askNow.current(); document.removeEventListener("visibilitychange", onShow); };
  }, [rpc, owner, thread]);

  // As the chat grows, its end stays in sight, unless you scrolled up to read.
  useEffect(() => {
    const end = bottom.current, list = end?.parentElement;
    if (!end || !list) return;
    const seen = new IntersectionObserver(([entry]) => { atBottom.current = Boolean(entry?.isIntersecting); });
    const grown = new ResizeObserver(() => { if (atBottom.current) end.scrollIntoView({ block: "end" }); });
    seen.observe(end); grown.observe(list);
    return () => { seen.disconnect(); grown.disconnect(); };
  }, []);
  const shown = messages?.some((item) => item.id === `guest_${sent?.id}`) ? null : sent;

  const send = async () => {
    const text = draft.trim();
    if (!text || sent?.busy) return;
    // The same words sent again after an error keep their ID, so they never arrive twice.
    const id = sent?.failed && sent.text === text ? sent.id : crypto.randomUUID();
    setSent({ id, text, busy: true }); setDraft("");
    atBottom.current = true;
    try {
      await rpc.call("say", { owner, thread, id, text });
      setSent({ id, text, busy: false });
      askNow.current();
    } catch (failure) {
      setDraft((now) => now || text);
      setSent({ id, text, busy: false, failed: errorText(failure) });
    }
  };

  return (
    <>
      {messages === null && !problem && <p className="text-xs text-muted-foreground">Loading…</p>}
      {messages && <Messages messages={messages} ownerName={ownerName} />}
      {shown && !shown.failed && (
        <div className="rounded-xl bg-muted/50 px-4 py-3 opacity-60">
          <div className="mb-1 text-xs text-muted-foreground">Sending…</div>
          <Markdown content={shown.text} />
        </div>
      )}
      {working && <p className="flex items-center gap-2 px-1 text-xs text-muted-foreground"><Icon name="Spinner" className="size-3.5 animate-spin" />Agent is working</p>}
      <div className="sticky bottom-0 -mx-1 bg-background px-1 pb-5 pt-1">
        {(shown?.failed || problem) && <p role="alert" className="mb-2 text-xs text-destructive">{shown?.failed ?? problem}</p>}
        <form onSubmit={(event) => { event.preventDefault(); void send(); }} className="flex items-end gap-2 rounded-xl border border-border bg-surface-raised p-2 focus-within:border-foreground/30">
          <textarea value={draft} rows={Math.min(8, draft.split("\n").length)} maxLength={20_000} autoFocus placeholder={`Message ${ownerName} and the agent`} aria-label={`Message ${ownerName} and the agent`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }}
            className="min-w-0 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground" />
          <button type="submit" className={primary} disabled={!draft.trim() || sent?.busy}>Send</button>
        </form>
      </div>
      <div ref={bottom} className="h-px" />
    </>
  );
}
