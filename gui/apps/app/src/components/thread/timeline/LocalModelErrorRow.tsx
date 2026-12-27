import { createContext, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { ThreadTimelineViewRow } from "@cloudroom/thread-view";
import { sdk } from "@/lib/net/sdk";
import { failedStart } from "./CloudLoginRow";
import { FallbackAgentActions, useFallbackSwitch } from "./ErrorRecoveryRow";
import { LogoIcon } from "./PlanLimitRow";

const ALWAYS_LOCAL_MODEL_ERROR_RE =
  /the local model (?:ran out of memory|failed to load|process stopped|returned invalid tool call arguments|stopped mid-reply|spent its entire output budget thinking|hit its output token limit)|model name=.* failed to load|llama-server is not installed|could not start (?:ollama|llama\.cpp|lm studio)|ollama (?:did not respond within|exited during startup)|there is not enough memory|context size has been exceeded|exceeds the available context size|longer than the context length currently available|connect ECONNREFUSED 127\.0\.0\.1:(?:11434|31415|1234)/iu;
const LOCAL_PI_ONLY_ERROR_RE =
  /context compaction failed|context overflow recovery failed|during auto-compaction|connect ECONNREFUSED 127\.0\.0\.1:8080|does not support tools|tools param requires --jinja|not supported by the chat template/iu;
const LOCAL_PI_MODEL_PREFIX_RE =
  /^(?:custom:)?(?:ollama|lmstudio|lm-studio|llamacpp|llama\.cpp|vllm|mlx|localai|local)[:/]/iu;

export const LatestLocalModelErrorRowIdContext = createContext<string | null>(
  null,
);

export function isLocalModelLoadErrorRow(
  row: { title?: string | null; detail?: string | null } | null | undefined,
): boolean {
  if (!row) return false;
  const text = `${row.title ?? ""} ${row.detail ?? ""}`;
  return ALWAYS_LOCAL_MODEL_ERROR_RE.test(text) || LOCAL_PI_ONLY_ERROR_RE.test(text);
}

function isLocalPiThread(
  thread: { providerId?: string | null; model?: string | null } | null | undefined,
  resolvedModel?: string | null,
): boolean {
  const model = resolvedModel?.trim() || thread?.model?.trim() || "";
  return thread?.providerId === "pi" && LOCAL_PI_MODEL_PREFIX_RE.test(model);
}

function lastRowBeforeWarningsOrCompaction(
  rows: readonly ThreadTimelineViewRow[],
): ThreadTimelineViewRow | undefined {
  return rows.findLast(
    (row) =>
      row.kind !== "system" ||
      row.systemKind !== "operation" ||
      (row.operationKind !== "warning" && row.operationKind !== "compaction"),
  );
}

/** Latest stopped local-model error row gets the one-click fallback buttons. */
export function findLatestLocalModelErrorRowId(
  rows: readonly ThreadTimelineViewRow[],
  running: boolean,
): string | null {
  if (running) return null;
  let candidates = rows;
  for (;;) {
    const last = lastRowBeforeWarningsOrCompaction(candidates);
    if (last?.kind === "turn" && last.children) {
      candidates = last.children;
      continue;
    }
    if (
      !last ||
      last.kind !== "system" ||
      (last.systemKind !== "error" && !failedStart(last))
    ) {
      return null;
    }
    return isLocalModelLoadErrorRow(last) ? last.id : null;
  }
}

function summarizeLocalModelError(
  title: string,
  detail: string | null,
): { heading: string; subtitle: string | null } {
  const text = `${title}\n${detail ?? ""}`;
  const ctxLimit = /available context size \((\d+) tokens\)/iu.exec(text)?.[1];
  if (
    /context size has been exceeded|exceeds the available context size|longer than the context length currently available|context (?:compaction|overflow recovery) failed/iu.test(
      text,
    )
  ) {
    return {
      heading: "Local model ran out of context",
      subtitle: ctxLimit ? `${Number(ctxLimit).toLocaleString()} token limit` : null,
    };
  }
  if (/ran out of memory|not enough memory/iu.test(text)) {
    return { heading: "Local model ran out of memory", subtitle: null };
  }
  if (/connect ECONNREFUSED|could not start (?:ollama|llama\.cpp|lm studio)|ollama (?:did not respond|exited)|llama-server is not installed/iu.test(text)) {
    return { heading: "Local model isn't running", subtitle: null };
  }
  if (/does not support tools|tools param requires|chat template|invalid tool call/iu.test(text)) {
    return { heading: "Local model couldn't run this turn", subtitle: null };
  }
  if (/failed to load/iu.test(text)) {
    return { heading: "Local model failed to load", subtitle: null };
  }
  if (/stopped mid-reply|process stopped/iu.test(text)) {
    return { heading: "Local model stopped mid-reply", subtitle: null };
  }
  return {
    heading: title === "Provider error" ? "Local model error" : title,
    subtitle: null,
  };
}

function isPlainHelpText(detail: string | null): detail is string {
  if (!detail) return false;
  const trimmed = detail.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 220 &&
    !trimmed.includes("\n") &&
    !/^(?:\d{3}\s*[:{]|\{)/u.test(trimmed)
  );
}

/** A local model could not load, overflowed context, or stopped: PlanLimitRow-style one-click switch + resend. */
export function LocalModelErrorRow({
  threadId,
  title,
  detail,
  errorProvider,
  latest,
  className,
}: {
  threadId: string;
  title: string;
  detail: string | null;
  errorProvider?: string | undefined;
  latest: boolean;
  className?: string;
}) {
  const alwaysLocal = ALWAYS_LOCAL_MODEL_ERROR_RE.test(`${title} ${detail ?? ""}`);
  const sw = useFallbackSwitch(threadId, latest);
  const [showDetail, setShowDetail] = useState(false);
  const retry = useMutation({
    mutationFn: () =>
      sdk.threads.retry({ threadId, reason: "Retried local model turn" }),
    meta: { showErrorToast: false },
  });
  const isLocal = alwaysLocal || isLocalPiThread(sw.thread, sw.model);
  const showFallback = latest && isLocal;
  const { heading, subtitle } = isLocal
    ? summarizeLocalModelError(title, detail)
    : { heading: title, subtitle: null };
  const providerId = errorProvider ?? (alwaysLocal ? "pi" : (sw.thread?.providerId ?? "pi"));
  const agent = sw.agentOf(providerId);
  const inlineHelp = isPlainHelpText(detail) ? detail.trim() : null;
  const fullDetail = inlineHelp ? null : (detail ?? (title !== heading ? title : null));
  const hasFallbackAgents =
    sw.offersCloudroom || sw.uncensoredAgent !== null || sw.primary !== null;

  if (sw.switchingChecklist) {
    return sw.switchingChecklist(heading, className);
  }

  if (!latest) {
    return (
      <p
        className={cn(
          "flex flex-wrap items-center gap-2 py-1 text-sm text-muted-foreground",
          className,
        )}
      >
        <LogoIcon logo={agent} className="size-3.5" />
        <span>
          {heading}
          {subtitle ? ` · ${subtitle}` : ""}
        </span>
      </p>
    );
  }

  return (
    <div className={cn("flex flex-col gap-3 py-1", className)}>
      <p className="flex flex-wrap items-center gap-2.5 text-base font-semibold text-foreground">
        <LogoIcon logo={agent} className="size-[18px]" />
        <span>{heading}</span>
        {subtitle ? (
          <span className="text-sm font-normal text-muted-foreground">
            {subtitle}
          </span>
        ) : null}
      </p>
      {inlineHelp ? (
        <p className="-mt-1.5 max-w-[620px] pl-7 text-sm text-muted-foreground">
          {inlineHelp}
        </p>
      ) : null}
      {showFallback ? (
        <div className="flex flex-wrap items-center gap-2 pl-7">
          {hasFallbackAgents ? (
            <FallbackAgentActions
              sw={sw}
              cloudroomVariant="default"
              disabled={retry.isPending}
            />
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={hasFallbackAgents ? "ghost" : "outline"}
            disabled={retry.isPending || sw.busy}
            onClick={() => retry.mutate()}
          >
            <Icon
              name={retry.isPending ? "Spinner" : "RotateCcw"}
              className={cn("size-3.5", retry.isPending && "animate-spin")}
              aria-hidden
            />
            {retry.isPending ? "Retrying…" : "Retry"}
          </Button>
        </div>
      ) : null}
      {retry.error ? (
        <p role="alert" className="-mt-1 pl-7 text-xs text-destructive">
          {retry.error.message.replace(/^HTTP \d+: /, "")}
        </p>
      ) : null}
      {fullDetail ? (
        <div className="pl-7 text-sm text-muted-foreground">
          <button
            type="button"
            className="flex cursor-pointer items-center gap-1 hover:text-foreground"
            onClick={() => setShowDetail((open) => !open)}
          >
            {agent.name}&apos;s message
            <Icon
              name={showDetail ? "ChevronDown" : "ChevronRight"}
              className="size-3.5"
              aria-hidden
            />
          </button>
          {showDetail ? (
            <p className="mt-2 max-w-[620px] whitespace-pre-wrap font-mono text-xs leading-relaxed">
              {fullDetail}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
