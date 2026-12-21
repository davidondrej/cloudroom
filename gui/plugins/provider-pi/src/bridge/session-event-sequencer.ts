export type SequencedRpcEvent = Record<string, unknown> & { type: string };

export interface LeafReport {
  readonly leafId: string | null;
  readonly continuing: boolean;
}

interface PendingLeafPairing {
  readonly event: SequencedRpcEvent;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface HeldOverflowAgentEnd {
  readonly event: SequencedRpcEvent;
  readonly leafId: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

const LEAF_PAIR_WAIT_MS = 5_000;
/** Pi launches overflow compaction right after agent_end; past this window it won't. */
const OVERFLOW_CONFIRM_WINDOW_MS = 2_000;

function isOverflowCandidateAgentEnd(event: SequencedRpcEvent): boolean {
  if (event.type !== "agent_end" || event["willRetry"] === true) {
    return false;
  }
  const messages = Array.isArray(event["messages"]) ? event["messages"] : [];
  const tail = messages[messages.length - 1] as
    | { role?: unknown; stopReason?: unknown }
    | undefined;
  return (
    tail?.role === "assistant" &&
    (tail.stopReason === "error" || tail.stopReason === "length")
  );
}

/**
 * Coordinates stdout `agent_end` pairing with fd-3 `agent-end-leaf` reports,
 * holds overflow-candidate failures briefly until Pi confirms overflow compaction,
 * and serializes async event delivery in arrival order.
 */
export class PiSessionEventSequencer {
  private readonly unmatchedLeafReports: LeafReport[] = [];
  private readonly queuedAfterPendingEnd: SequencedRpcEvent[] = [];
  private pendingLeafPair: PendingLeafPairing | null = null;
  private timedOutLeafSlots = 0;
  private heldOverflow: HeldOverflowAgentEnd | null = null;
  private deliveryTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly onReleasedEvent: (
      event: SequencedRpcEvent,
      pairedLeafId: string | null,
    ) => void,
  ) {}

  acceptStdoutEvent(event: SequencedRpcEvent): void {
    if (this.pendingLeafPair !== null) {
      this.queuedAfterPendingEnd.push(event);
      return;
    }

    if (event.type === "agent_end") {
      const report = this.unmatchedLeafReports.shift();
      if (report !== undefined) {
        this.finishLeafPair(event, report);
      } else {
        const timer = setTimeout(() => {
          this.timedOutLeafSlots += 1;
          this.completePendingLeafPair({ leafId: null, continuing: false });
        }, LEAF_PAIR_WAIT_MS);
        timer.unref?.();
        this.pendingLeafPair = { event, timer };
      }
      return;
    }

    this.checkHeldOverflowBeforeForward(event);
    this.onReleasedEvent(event, null);
  }

  acceptLeafReport(report: LeafReport): void {
    if (this.timedOutLeafSlots > 0) {
      this.timedOutLeafSlots -= 1;
      return;
    }
    if (this.pendingLeafPair !== null) {
      this.completePendingLeafPair(report);
    } else {
      this.unmatchedLeafReports.push(report);
    }
  }

  enqueueDelivery(step: () => void | Promise<void>): Promise<void> {
    const next = this.deliveryTail.then(step, step);
    this.deliveryTail = next.catch(() => undefined);
    return this.deliveryTail;
  }

  reset(): void {
    if (this.heldOverflow?.timer) {
      clearTimeout(this.heldOverflow.timer);
    }
    this.heldOverflow = null;
    if (this.pendingLeafPair !== null) {
      clearTimeout(this.pendingLeafPair.timer);
      this.pendingLeafPair = null;
    }
    this.queuedAfterPendingEnd.length = 0;
    this.unmatchedLeafReports.length = 0;
    this.timedOutLeafSlots = 0;
  }

  private finishLeafPair(event: SequencedRpcEvent, report: LeafReport): void {
    if (report.continuing) {
      this.onReleasedEvent({ ...event, willRetry: true }, report.leafId);
      return;
    }
    if (this.heldOverflow === null && isOverflowCandidateAgentEnd(event)) {
      const timer = setTimeout(() => {
        this.flushHeldOverflow(false);
      }, OVERFLOW_CONFIRM_WINDOW_MS);
      this.heldOverflow = { event, leafId: report.leafId, timer };
      return;
    }
    if (this.heldOverflow !== null) {
      this.flushHeldOverflow(false);
    }
    this.onReleasedEvent(event, report.leafId);
  }

  private completePendingLeafPair(report: LeafReport): void {
    const pending = this.pendingLeafPair;
    if (!pending) return;
    this.pendingLeafPair = null;
    clearTimeout(pending.timer);
    this.finishLeafPair(pending.event, report);

    while (
      this.pendingLeafPair === null &&
      this.queuedAfterPendingEnd.length > 0
    ) {
      const deferred = this.queuedAfterPendingEnd.shift()!;
      this.acceptStdoutEvent(deferred);
    }
  }

  private checkHeldOverflowBeforeForward(event: SequencedRpcEvent): void {
    const held = this.heldOverflow;
    if (!held) return;

    if (event["reason"] === "overflow" && event.type === "compaction_start") {
      if (held.timer !== null) {
        clearTimeout(held.timer);
        held.timer = null;
      }
      return;
    }

    if (event["reason"] === "overflow" && event.type === "compaction_end") {
      const willRetry =
        event["willRetry"] === true && event["aborted"] !== true;
      const recoveryError =
        willRetry || event["aborted"] === true
          ? undefined
          : event["errorMessage"];
      this.flushHeldOverflow(willRetry, recoveryError);
      return;
    }

    if (
      event.type === "agent_start" ||
      event.type === "agent_end" ||
      event.type === "compaction_start"
    ) {
      this.flushHeldOverflow(false);
    }
  }

  private flushHeldOverflow(willRetry: boolean, recoveryError?: unknown): void {
    const held = this.heldOverflow;
    if (!held) return;
    this.heldOverflow = null;
    if (held.timer !== null) {
      clearTimeout(held.timer);
    }
    const annotated: SequencedRpcEvent = willRetry
      ? { ...held.event, willRetry: true }
      : typeof recoveryError === "string"
        ? { ...held.event, recoveryError }
        : held.event;
    this.onReleasedEvent(annotated, held.leafId);
  }
}
