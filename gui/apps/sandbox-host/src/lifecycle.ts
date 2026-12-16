// Idle sandboxes sleep, and the app archives, restores and removes them. Core keeps its journal on the container's
// disk, which `docker stop` keeps, so history survives a sleep; a wake resumes the same container.
import type { Config } from "./config.js";
import { coreOrigin } from "./core-origin.js";
import type { Driver } from "./driver/index.js";
import {
  containerName,
  keyOf,
  recordKey,
  type SandboxRecord,
  type Sandboxes,
  type View,
} from "./sandboxes.js";

const SWEEP_MS = 60_000;
/** Core's drain saves pending history within 10 s; a little more for the round trip. */
const DRAIN_TIMEOUT_MS = 12_000;
/** Like the hosted service (Core's ADR 0031 note): background jobs keep a sandbox awake, but not past this. */
export const FORCE_AFTER_MS = 2 * 60 * 60 * 1000;

type Drained = { drained: boolean; reason?: string };

export class Lifecycle {
  /** When a sandbox whose drain was refused is tried again; in memory, so a restart tries at once. */
  private readonly retryAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private sweeping: Promise<void> | null = null;

  constructor(
    private readonly config: Config,
    private readonly sandboxes: Sandboxes,
    private readonly driver: Driver,
  ) {}

  /** Activity is seen only by the proxy, so the sweeper runs only behind it (an https publicOrigin). */
  start(): void {
    if (new URL(this.config.publicOrigin).protocol !== "https:") return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Puts to sleep every awake sandbox idle for longer than idleMs, one at a time. */
  sweep(now = Date.now()): Promise<void> {
    this.sweeping ??= this.sweepAll(now).finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async sweepAll(now: number): Promise<void> {
    for (const record of this.sandboxes.awakeRecords()) {
      const idle = now - record.lastActive;
      if (idle <= this.config.idleMs) continue;
      if ((this.retryAt.get(recordKey(record)) ?? 0) > now) continue;
      await this.sandboxes
        .serial(recordKey(record), async () => {
          // A wake or a request while waiting for the turn makes it busy again.
          if (record.state !== "awake") return;
          const stillIdle = now - record.lastActive;
          if (stillIdle <= this.config.idleMs) return;
          const slept = await this.sleep(
            record,
            stillIdle > FORCE_AFTER_MS,
            false,
            now,
          );
          if (slept) this.retryAt.delete(recordKey(record));
          else this.retryAt.set(recordKey(record), now + this.config.idleMs);
        })
        .catch((error: unknown) =>
          console.error(
            JSON.stringify({
              sleep_failed: record.thread,
              error: String(error),
            }),
          ),
        );
    }
  }

  /** Drains Core, stops the container and marks the record asleep. Without `force`, a Core that refuses
   *  the drain (a turn or background job still running) keeps the sandbox awake: false. Call inside serial(). */
  async sleep(
    record: SandboxRecord,
    force: boolean,
    archive = false,
    now = Date.now(),
  ): Promise<boolean> {
    const name = containerName(record);
    if ((await this.driver.status(name)) === "running") {
      const drained = await this.drain(record, archive);
      if (!drained.drained && !force) {
        console.log(
          JSON.stringify({
            sleep_deferred: record.thread,
            reason: drained.reason ?? null,
            idle_ms: now - record.lastActive,
          }),
        );
        return false;
      }
      await this.driver.stop(name);
    }
    record.state = "asleep";
    await this.sandboxes.save(record);
    console.log(JSON.stringify({ slept: record.thread, archive, force }));
    return true;
  }

  /** A drain call that fails, or a Core that does not answer, counts as drained: the sandbox stops anyway. */
  private async drain(
    record: SandboxRecord,
    archive: boolean,
  ): Promise<Drained> {
    try {
      const response = await fetch(
        `${coreOrigin(record)}/v1/drain${archive ? "?archive=true" : ""}`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${record.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ hold: true }),
          signal: AbortSignal.timeout(DRAIN_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        return { drained: true };
      }
      const answer = (await response.json()) as Partial<Drained>;
      return answer.drained === false
        ? {
            drained: false,
            ...(answer.reason ? { reason: answer.reason } : {}),
          }
        : { drained: true };
    } catch {
      return { drained: true };
    }
  }

  /** Stops the sandbox even if busy, and keeps it archived until restore. */
  archive(owner: string, thread: string): Promise<View> {
    return this.sandboxes.serial(keyOf(owner, thread), async () => {
      const record = this.sandboxes.record(owner, thread);
      if (!record)
        return { thread, state: "archived", generation: 0, issue: null };
      await this.sleep(record, true, true);
      record.state = "archived";
      await this.sandboxes.save(record);
      this.retryAt.delete(keyOf(owner, thread));
      return this.sandboxes.view(owner, thread);
    });
  }

  /** An archived sandbox becomes asleep, so the next message wakes it. Other states stay as they are. */
  restore(owner: string, thread: string): Promise<View> {
    return this.sandboxes.serial(keyOf(owner, thread), async () => {
      const record = this.sandboxes.record(owner, thread);
      if (record?.state === "archived") {
        record.state = "asleep";
        await this.sandboxes.save(record);
      }
      return this.sandboxes.view(owner, thread);
    });
  }

  /** Deletes the container with its disk, and the record. An unknown thread gets the same reply. */
  remove(
    owner: string,
    thread: string,
  ): Promise<{ thread: string; state: "deleted" }> {
    return this.sandboxes.serial(keyOf(owner, thread), async () => {
      const record = this.sandboxes.record(owner, thread);
      if (record) {
        await this.driver.remove(containerName(record));
        await this.sandboxes.forget(record);
        this.retryAt.delete(keyOf(owner, thread));
        console.log(JSON.stringify({ removed: thread }));
      }
      return { thread, state: "deleted" as const };
    });
  }

  /** Removes every sandbox of one user: their containers, disks and records. */
  async removeAll(owner: string): Promise<void> {
    for (const record of this.sandboxes.ownedBy(owner)) {
      await this.remove(owner, record.thread);
    }
  }
}
