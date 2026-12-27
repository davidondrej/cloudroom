import type { z } from "zod";
import { CHILD_REPORTS, childReportSchema } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";

export type ChildReport = z.infer<typeof childReportSchema>;

/** Child turn reports that couldn't go when the turn ended, in one durable queue sent in order per child: one held
 *  for a moving parent goes once it lands, and one kept after a failed parent check (#5045) waits for one retry timer,
 *  a minute later and at most twice, and for the next turn's end. While a drain waits on a Teleport, it is asked about
 *  again each minute instead, never more often. A stop, or a sign-out and sign-in, ends a drain: nothing after it
 *  sends, saves or keeps a report. */
export class ChildReports {
  private delivering?: Promise<void>;
  /** Set while reports wait for a retry, with its one timer. */
  private kept?: { retry?: NodeJS.Timeout };

  /** `send` answers "waiting" while the report's parent moves, and throws when it couldn't go now. */
  constructor(private readonly rt: CloudRuntime, private readonly send: (report: ChildReport) => Promise<"done" | "waiting">) {}

  hold(child: string, status: string, turn: string, error?: string): Promise<void> {
    return this.rt.updateRecords(CHILD_REPORTS, childReportSchema, (reports) => ({ ...reports, [`${child}:${turn}`]: { child, status, turn, ...(error ? { error } : {}) } }));
  }

  deliver(tries = 0): Promise<void> {
    this.delivering ??= (async () => {
      const epoch = this.rt.epoch, live = () => !this.rt.stopped && this.rt.epoch === epoch;
      // Children whose report couldn't go: their later ones wait behind it. While this drain waits on a Teleport, they
      // are asked about again each minute, as the timer would, so a long Teleport doesn't hold them too.
      const failed = new Set<string>();
      let since = Date.now();
      try {
        for (;;) {
          if (Date.now() - since >= 60_000) {
            failed.clear();
            since = Date.now();
          }
          const reports = Object.entries(await this.rt.records(CHILD_REPORTS, childReportSchema));
          if (!live()) return;
          if (!reports.length) return this.clear();
          const behind = new Set(failed);
          for (const [key, report] of reports) {
            if (behind.has(report.child) || !live()) continue;
            const sent = await this.send(report).catch((error: unknown) => { this.rt.host.warn("A child report could not be sent", error, { threadId: report.child }); return null; });
            if (sent === "done") await this.rt.updateRecords(CHILD_REPORTS, childReportSchema, ({ [key]: _done, ...rest }) => rest);
            else behind.add(report.child);
            if (!sent) failed.add(report.child);
          }
          // Only reports waiting on a Teleport (`behind` past `failed`) are looked at again, every 2 s; failed ones each minute.
          if (behind.size > failed.size) await new Promise((resolve) => setTimeout(resolve, 2000));
          else if (failed.size) return this.keep(tries, epoch);
        }
      } finally {
        this.delivering = undefined;
        // A sign-in while this drain ran: its start's drain found this one, so the new session's starts now.
        if (this.rt.epoch !== epoch && !this.rt.stopped) void this.deliver().catch(() => {});
      }
    })();
    return this.delivering;
  }

  /** Whether this child has a report queued, which its newer ones go behind. Read only while one waits or a drain runs. */
  async queued(child: string): Promise<boolean> {
    return Boolean((this.kept || this.delivering) && Object.values(await this.rt.records(CHILD_REPORTS, childReportSchema)).some((report) => report.child === child));
  }

  /** After a drain under way ends, a report a turn's end held goes now when it wasn't tried yet (`now`: behind a queued
   *  one, or for a moving parent), as at a later turn's end. One whose check failed waits for a retry, renewed if spent. */
  wait(now = false): void {
    if (this.delivering) void this.delivering.catch(() => {}).then(() => this.wait(now && !this.kept));
    else if (now) void this.deliver().catch(() => {});
    else if (!this.kept?.retry) this.keep();
  }

  /** A later turn's end retries what waits. */
  retryKept(): void { if (this.kept) void this.deliver().catch(() => {}); }

  private keep(tries = 0, epoch = this.rt.epoch): void {
    if (this.rt.stopped || this.rt.epoch !== epoch) return;
    this.clear();
    this.kept = { retry: tries < 2 ? setTimeout(() => void this.deliver(tries + 1).catch(() => {}), 60_000).unref() : undefined };
  }

  /** On stop, once the queue is empty, and before a newer retry: no timer outlives them. */
  clear(): void { clearTimeout(this.kept?.retry); this.kept = undefined; }
}
