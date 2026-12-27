import { useState } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";

/** The most a report sends (web/lib/desktop.ts REPLY_REPORT_CHARS): a longer reply sends its start, as shown. */
export const REPORT_REPLY_CHARS = 3500;

/** What a report sends: this reply's text and its thread's ID, nothing else (#4747). */
export const reportedReplyText = (text: string) =>
  text.trim().slice(0, REPORT_REPLY_CHARS).replace(/[\uD800-\uDBFF]$/, "");

/** Through the phone relay's `/__cloud/report`, which works with the Mac on or off and whether or not the thread can run. */
export async function sendReplyReport(text: string, threadId: string): Promise<void> {
  const response = await fetch("/__cloud/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text, thread: threadId }),
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);
  const body = (await response?.json().catch(() => null)) as { received?: unknown; error?: unknown } | null;
  // Only the website's own answer counts as delivered, not any page that answers 200.
  if (response?.ok && body?.received === true) return;
  throw new Error(
    response?.status === 401
      ? "Sign in again to send the report."
      : response && !response.ok && typeof body?.error === "string" && body.error
        ? body.error
        : "The report wasn't sent. Check your connection and try again.",
  );
}

type Status = { kind: "idle" | "sending" | "sent" } | { kind: "error"; message: string };

/** Asks before a phone reports an AI reply, showing exactly the text that will be sent. */
export function ReportReplyDialog({
  text,
  threadId,
  open,
  onOpenChange,
}: {
  text: string;
  threadId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const sent = reportedReplyText(text);
  const cut = sent.length < text.trim().length;
  const close = (next: boolean) => {
    if (next || status.kind === "sending") return;
    onOpenChange(false);
    setStatus({ kind: "idle" });
  };
  const send = () => {
    setStatus({ kind: "sending" });
    sendReplyReport(sent, threadId).then(
      () => setStatus({ kind: "sent" }),
      (error: unknown) => setStatus({ kind: "error", message: error instanceof Error ? error.message : String(error) }),
    );
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-[420px]">
        {status.kind === "sent" ? (
          <>
            <DialogHeader>
              <DialogTitle>Report sent</DialogTitle>
              <DialogDescription>Thanks. The Cloudroom team will review this reply.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="button" onClick={() => close(false)}>
                Done
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>Report this reply</DialogTitle>
              <DialogDescription>
                Report offensive or harmful content to the Cloudroom team. Only the text below is sent, with your account
                and this thread&apos;s ID. No other messages, files or attachments. Before saving, we try to remove emails,
                keys and private paths.
              </DialogDescription>
            </DialogHeader>
            <pre
              className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-surface-recessed px-3.5 py-3 font-sans text-xs text-foreground"
              data-testid="report-reply-text"
            >
              {sent}
            </pre>
            {cut ? (
              <p className="text-xs text-muted-foreground">
                This reply is long: only its first {REPORT_REPLY_CHARS.toLocaleString("en-US")} characters are sent.
              </p>
            ) : null}
            {status.kind === "error" ? (
              <p role="alert" className="text-xs text-destructive">
                {status.message}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="button" variant="secondary" onClick={() => close(false)} disabled={status.kind === "sending"}>
                Cancel
              </Button>
              <Button type="button" variant="destructive" onClick={send} disabled={status.kind === "sending"}>
                {status.kind === "sending" ? "Sending..." : status.kind === "error" ? "Try again" : "Send report"}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
