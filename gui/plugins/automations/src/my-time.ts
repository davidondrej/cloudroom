import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  getAutomation,
  parseAutomationTrigger,
  updateAutomation,
  type Db,
} from "./data.js";
import { MY_TIME } from "./limits.js";
import { publishAutomationChange } from "./realtime.js";
import { computeNextRecurringTime } from "./schedule-helpers.js";

// Loops on "My time" run on the user's time zone (Settings → General) and move with it (docs/scopes/loops.md). A loop
// still saves a real zone, so the website and older apps run it as before. This computer remembers which loops follow,
// and the zone it last gave each. One that has another zone since, set here or elsewhere, no longer follows.

const CLOUD_ID = /^[0-9a-f]{8}-/i;

type Sdk = RoomPluginApi["sdk"];
type WithConfig = { system?: Pick<Sdk["system"], "config"> };

/** The user's time zone now. */
export async function myTimeZone(room: { sdk: WithConfig }): Promise<string> {
  const config = await room.sdk.system?.config();
  return (
    config?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  );
}

export function onMyTime(db: Db, id: string, timezone: string): boolean {
  return (
    db
      .prepare("SELECT 1 FROM my_time_loops WHERE loop_id = ? AND timezone = ?")
      .get(id, timezone) !== undefined
  );
}

/** Null: the loop stays in its zone from now on. */
export function setMyTime(db: Db, id: string, timezone: string | null): void {
  if (timezone === null)
    db.prepare("DELETE FROM my_time_loops WHERE loop_id = ?").run(id);
  else
    db.prepare(
      "INSERT OR REPLACE INTO my_time_loops (loop_id, timezone) VALUES (?, ?)",
    ).run(id, timezone);
}

/** The plugin's API, whose Cloud loop calls know My time: `timezone: "mine"` saves the user's zone and follows it,
 *  another zone stops that, and answers mark the loops that follow with `my_time`. */
export function withMyTime(room: RoomPluginApi, db: Db): RoomPluginApi {
  const automations: Sdk["cloudroom"]["automations"] = async (request) => {
    const zone = "timezone" in request ? request.timezone : undefined;
    const mine = zone === MY_TIME;
    const answer = await room.sdk.cloudroom.automations(
      mine
        ? ({ ...request, timezone: await myTimeZone(room) } as typeof request)
        : request,
    );
    const { automation, automations: loops } = answer;
    // Creating a loop that already exists returns that one, unchanged.
    if (automation && zone !== undefined && !("existing" in automation))
      setMyTime(db, automation.id, mine ? automation.timezone : null);
    const mark = <T extends { id: string; timezone: string }>(loop: T) =>
      onMyTime(db, loop.id, loop.timezone)
        ? { ...loop, my_time: true as const }
        : loop;
    return {
      ...answer,
      ...(automation ? { automation: mark(automation) } : {}),
      ...(loops ? { automations: loops.map(mark) } : {}),
    };
  };
  // Everything else passes through to the live API, which the host may not have ready yet.
  return Object.create(room, {
    sdk: {
      get: () =>
        Object.create(room.sdk, {
          cloudroom: {
            value: Object.create(room.sdk.cloudroom ?? null, {
              automations: { value: automations },
            }),
          },
        }),
    },
  }) as RoomPluginApi;
}

/** Moves the loops on My time to the user's zone now. Throws if one couldn't move, so the server tries again later. */
export async function moveMyTime(
  room: Pick<RoomPluginApi, "realtime"> & {
    sdk: WithConfig & { cloudroom?: Pick<Sdk["cloudroom"], "automations"> };
  },
  db: Db,
): Promise<void> {
  const zone = await myTimeZone(room);
  const behind = db
    .prepare(
      "SELECT loop_id AS id, timezone FROM my_time_loops WHERE timezone <> ?",
    )
    .all(zone) as { id: string; timezone: string }[];
  const cloud = behind.filter(({ id }) => CLOUD_ID.test(id));
  for (const { id, timezone } of behind) {
    if (CLOUD_ID.test(id)) continue;
    const row = getAutomation(db, id);
    const trigger = row && parseAutomationTrigger(row.triggerConfig);
    if (trigger?.triggerType !== "schedule" || trigger.timezone !== timezone) {
      setMyTime(db, id, null);
      continue;
    }
    const moved = { ...trigger, timezone: zone };
    const now = Date.now();
    updateAutomation(db, {
      projectId: row!.projectId,
      automationId: id,
      patch: {
        trigger: moved,
        // Only a normal slot moves. A late run, a retry, or a `--next` keeps its time.
        ...(row!.nextRunAt === computeNextRecurringTime(trigger, now) && {
          nextRunAt: computeNextRecurringTime(moved, now),
        }),
      },
      keepPauseAge: true,
    });
    setMyTime(db, id, zone);
    publishAutomationChange(room, row!.projectId, "automations-changed");
  }
  if (cloud.length === 0) return;
  const { automations = [] } = await room.sdk.cloudroom!.automations({
    action: "list",
  });
  let failed: unknown;
  for (const { id, timezone } of cloud) {
    const saved = automations.find((loop) => loop.id === id)?.timezone;
    if (saved === timezone)
      await room.sdk
        .cloudroom!.automations({ action: "update", id, timezone: MY_TIME })
        .catch((error: unknown) => (failed = error));
    // It moved last time, and only the answer got lost.
    else if (saved === zone) setMyTime(db, id, zone);
    // Changed elsewhere. A loop that isn't listed is another account's, so it keeps its mark.
    else if (saved !== undefined) setMyTime(db, id, null);
  }
  if (failed) throw failed;
}
