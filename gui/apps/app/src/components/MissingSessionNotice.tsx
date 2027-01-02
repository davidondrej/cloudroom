import { useMutation } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import type { Thread } from "@cloudroom/domain";
import type { TimelineRow } from "@cloudroom/server-contract";
import { PromptStackCard } from "@/components/promptbox/banner/PromptStackCard";
import { sdk } from "@/lib/net/sdk";

// The server checks the exact failure again before it starts fresh.
const MISSING_SESSION: Partial<Record<string, RegExp>> = {
  codex: /\bno rollout found for thread id\b/i,
  "claude-code": /^No conversation found with session ID: \S+$/,
};

function latestErrorIsMissingSession(
  rows: readonly TimelineRow[],
  missing: RegExp,
): boolean {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.kind === "turn")
      return latestErrorIsMissingSession(row.children ?? [], missing);
    if (row?.kind === "system" && row.systemKind === "error") {
      // A fork or import that can't open its source fails in thread.start, with no failed turn to start fresh from.
      return (
        row.title !== "Command thread.start failed" &&
        missing.test(row.detail ?? row.title)
      );
    }
  }
  return false;
}

/** Whether Codex or Claude Code runs the failed thread and its latest failure is a session it can no longer find (#335, #5307). */
export function hasMissingSession(
  thread: Pick<Thread, "providerId" | "status">,
  rows: readonly TimelineRow[],
): boolean {
  const missing = MISSING_SESSION[thread.providerId];
  return (
    thread.status === "error" &&
    missing !== undefined &&
    latestErrorIsMissingSession(rows, missing)
  );
}

/** A real conversation whose saved session is gone continues only when the user asks: it loses tool output. */
export function MissingSessionNotice({
  threadId,
  providerId,
}: {
  threadId: string;
  providerId: string;
}) {
  const claude = providerId === "claude-code";
  const startFresh = useMutation({
    mutationFn: () =>
      sdk.threads.retry({
        threadId,
        reason: "Start fresh",
        freshSession: true,
      }),
  });
  return (
    <PromptStackCard
      ariaLabel="Start fresh"
      className="w-full max-w-md justify-self-center p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div>
          <p className="text-sm font-medium">
            {claude ? "Claude Code" : "Codex"} lost this conversation
          </p>
          <p className="text-muted-foreground">
            A new session gets the messages so far, not earlier tool output.
            {claude &&
              " Changed the Claude account or folder? Switch back to keep it."}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          className="h-7 shrink-0 text-xs"
          disabled={startFresh.isPending}
          onClick={() => startFresh.mutate()}
        >
          {startFresh.isPending ? "Starting…" : "Start fresh with the history"}
        </Button>
      </div>
      {startFresh.error && (
        <p role="alert" className="mt-2 text-destructive">
          {startFresh.error.message.replace(/^HTTP \d+: /, "")}
        </p>
      )}
    </PromptStackCard>
  );
}
