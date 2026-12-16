// Awake limits: each user has a cap, and the host has a memory budget. A wake takes a slot first.
import { globalCap, type Config } from "./config.js";
import { HttpError } from "./http.js";
import type { Lifecycle } from "./lifecycle.js";
import { recordKey, type Key, type Sandboxes } from "./sandboxes.js";
import type { User } from "./users.js";

export class Capacity {
  /** Wakes admitted but not yet awake; counted against the caps. */
  private readonly waking = new Map<Key, string>();
  private turn: Promise<void> = Promise.resolve();

  constructor(
    private readonly config: Config,
    private readonly sandboxes: Sandboxes,
    private readonly lifecycle: Lifecycle,
  ) {}

  capOf(user: User): number {
    return user.awakeCap ?? this.config.defaultAwakeCap;
  }

  /** Reserves a slot for `key` or throws 503 sandbox_full. One admission runs at a time.
   *  At the user's cap it puts that user's least recently active other sandbox to sleep, if it drains. */
  admit(user: User, key: Key): Promise<() => void> {
    const next = this.turn.then(() => this.take(user, key));
    this.turn = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async take(user: User, key: Key): Promise<() => void> {
    const cap = this.capOf(user);
    if (cap < 1) {
      throw new HttpError(
        503,
        "Your account may not run cloud threads. Ask the admin.",
        "sandbox_full",
      );
    }
    const others = (owner?: string) => ({
      records: this.sandboxes
        .awakeRecords(owner)
        .filter((record) => recordKey(record) !== key),
      waking: [...this.waking].filter(
        ([each, who]) => each !== key && (owner === undefined || who === owner),
      ).length,
    });
    const all = others();
    if (all.records.length + all.waking >= globalCap(this.config)) {
      throw new HttpError(
        503,
        "Every sandbox slot is in use. Try again soon.",
        "sandbox_full",
      );
    }
    const mine = () => {
      const own = others(user.id);
      return { count: own.records.length + own.waking, records: own.records };
    };
    while (mine().count >= cap) {
      const oldest = mine().records.sort((a, b) => a.lastActive - b.lastActive);
      let slept = false;
      for (const record of oldest) {
        slept = await this.sandboxes.serial(recordKey(record), () =>
          this.lifecycle.sleep(record, false),
        );
        if (slept) break;
      }
      if (!slept) {
        throw new HttpError(
          503,
          "Your other cloud threads are busy. Close one, or try again soon.",
          "sandbox_full",
        );
      }
    }
    this.waking.set(key, user.id);
    return () => {
      this.waking.delete(key);
    };
  }
}
