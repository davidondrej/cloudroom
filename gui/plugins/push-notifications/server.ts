import { randomUUID } from "node:crypto";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  CLIENT_NOTIFICATION_CHANNEL,
  clientChannelSchema,
  pushNotificationsRpcContract,
  type ClientChannel,
  type ClientNotification,
} from "./contract.js";
import {
  describeInteraction,
  firstLine,
  resolveNotification,
  type Kind,
  type PendingEvents,
  type Thread,
} from "./rules.js";

const DEFAULT_COALESCE_MS = 2_000;
const PHONES_MS = 10 * 60_000;
// A Cloud loop run's own thread (recordCloudRun in the automations plugin) and what #704's alert remembers.
const LOOP_RUN_TITLES = new Set(["Loop run", "Automation run"]);
const ALERTED_KEY = "loop-runs-alerted";
const ALERTED_MAX = 200;
const USAGE =
  "Usage: room-cli push-notifications <status [--json]|test <web|desktop>>";

interface PluginOptions {
  coalesceMs?: number;
  now?: () => number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createPushNotificationsPlugin(options: PluginOptions = {}) {
  const coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
  const now = options.now ?? Date.now;

  return async function pushNotificationsPlugin(
    room: RoomPluginApi,
  ): Promise<void> {
    const settings = room.settings.define({
      webEnabled: {
        type: "boolean",
        label: "Web notifications",
        description:
          "Show system notifications while Cloudroom is open in a browser. Each browser needs notification permission.",
        default: true,
      },
      desktopEnabled: {
        type: "boolean",
        label: "Desktop notifications",
        description:
          "Show system notifications while the Cloudroom desktop app is running.",
        default: true,
      },
      phoneText: {
        type: "boolean",
        label: "Show Local thread text on my phone",
        description:
          "Phone notifications for Local threads show the thread's title and first line. Off: they only say a Local thread finished or needs you, so its text stays on this computer.",
        default: false,
      },
    });
    const pending = new Map<
      string,
      PendingEvents & { timer: ReturnType<typeof setTimeout>; dueAt: number }
    >();
    let running = false;

    async function enabledChannels(): Promise<ClientChannel[]> {
      const { webEnabled, desktopEnabled } = await settings.get();
      return clientChannelSchema.options.filter((channel) =>
        channel === "web" ? webEnabled : desktopEnabled,
      );
    }

    function publish(message: Omit<ClientNotification, "id">): void {
      room.realtime.publish(CLIENT_NOTIFICATION_CHANNEL, {
        id: randomUUID(),
        ...message,
      } satisfies ClientNotification);
    }

    // A Local thread's notification also goes to the account's phones, through the website (ADR 20261119-190200).
    // Cloud threads' come from their Core. Only when the account has a phone: the Mac asks that, with no thread data,
    // at most every `PHONES_MS` or when a phone turns push on or off. Text only with `phoneText` on.
    let phones: { any: boolean; until: number } | null = null;
    async function anyPhones(): Promise<boolean> {
      if (phones && now() < phones.until) return phones.any;
      const answer = (await room.sdk.cloudroom
        .phonePush({ action: "phones" })
        .catch(() => null)) as { phones?: unknown } | null;
      const count = answer?.phones;
      phones = {
        any: typeof count === "number" && count > 0,
        until: now() + PHONES_MS,
      };
      return phones.any;
    }
    async function toPhones(
      thread: { id: string },
      notification: { kind: Exclude<Kind, "loop">; title: string; body: string },
    ) {
      if (!(await anyPhones())) return;
      const { phoneText } = await settings.get();
      await room.sdk.cloudroom.phonePush({
        request_id: `local_${randomUUID().replaceAll("-", "")}`,
        thread: thread.id,
        kind: notification.kind,
        ...(phoneText
          ? { title: notification.title, text: notification.body }
          : {}),
      });
    }

    // Loop runs this app already alerted (#704): read once, saved one update at a time.
    const lists = new Map<string, Promise<string[]>>();
    let saving = Promise.resolve();
    const list = (key: string) => {
      let loaded = lists.get(key);
      if (!loaded) lists.set(key, (loaded = room.storage.kv.get<string[]>(key).then((ids) => ids ?? [], () => [])));
      return loaded;
    };
    /** Adds an ID to a loaded list at once, so a check just before it sees it, then saves the list after any earlier save. */
    function save(key: string, ids: string[], id: string, max: number): Promise<void> {
      ids.push(id);
      ids.splice(0, ids.length - max);
      saving = saving.then(() => room.storage.kv.set(key, [...ids])).catch((error: unknown) => room.log.warn(`Notification state not saved: ${errorMessage(error)}`));
      return saving;
    }

    type Loop = { request: string; text: string };
    // Each base-alerted run's lookup, filled in once it answers; its flush reads it once, at its start.
    const lookups = new Map<string, { loop: Loop | null }>();

    /** A Cloud loop run's needs-you report (#704), not alerted yet. Started at idle with a deadline of `waitMs`; a
     *  failed or late read alerts nothing new. */
    function loopNeedsYou(thread: Thread, waitMs: number): Promise<Loop | null> {
      const late = new Promise<null>((resolve) => setTimeout(resolve, waitMs, null).unref?.());
      const read = async () => {
        const { reports } = await room.sdk.cloudroom.automations({ action: "reports", runs: [], threads: [thread.id] });
        const report = reports?.find((row) => row.thread_id === thread.id && row.outcome === "needs_you");
        if (!report || !/^auto_[0-9a-f]{32}_/.test(report.request) || (await list(ALERTED_KEY)).includes(report.request)) return null;
        const name = thread.title?.split(" · ")[0]?.trim() || "Cloud loop";
        return { request: report.request, text: `Loop ${name} needs you: ${firstLine(report.reason) || "open the run"}` };
      };
      return Promise.race([read(), late]).catch(() => null);
    }

    /** Recorded only once published, in the same step as the check, so a second flush never sends it again. */
    async function publishLoop(loop: Loop, message: Omit<ClientNotification, "id">): Promise<void> {
      const alerted = await list(ALERTED_KEY);
      if (alerted.includes(loop.request) || !running) return;
      publish(message);
      await save(ALERTED_KEY, alerted, loop.request, ALERTED_MAX);
    }

    /** A managed run (no alert of its own): only its needs-you alert, never with an open question, and nothing when
     *  the read misses. */
    async function alertLoop(threadId: string, loop: Loop, eventAt: number): Promise<void> {
      const channels = await enabledChannels();
      const thread = channels.length ? await room.sdk.threads.get({ threadId }).catch(() => null) : null;
      if (thread === null) return;
      const interactions = await room.sdk.threads.interactions.list({ threadId }).catch(() => null);
      if (interactions === null || interactions.some((interaction) => interaction.status === "pending")) return;
      const notification = resolveNotification(thread, { bodies: { loop: loop.text }, eventAt }, null);
      if (notification?.kind === "loop") await publishLoop(loop, { title: notification.title, body: notification.body, threadId, channels });
    }

    async function flush(threadId: string, events: PendingEvents) {
      // Taken once, now: a report that answers later leaves the usual alert, at its usual time.
      const loop = lookups.get(threadId)?.loop ?? null;
      lookups.delete(threadId);
      const channels = await enabledChannels();
      const thread = await room.sdk.threads.get({ threadId }).catch(() => null);
      if (thread === null) return;
      const openInteraction =
        events.bodies.question === undefined
          ? null
          : ((await room.sdk.threads.interactions.list({ threadId })).find(
              (interaction) => interaction.status === "pending",
            ) ?? null);
      const notification = resolveNotification(thread, loop ? { ...events, bodies: { ...events.bodies, loop: loop.text } } : events, openInteraction);
      if (notification === null || !running) return;
      const { kind, ...message } = notification;
      // This computer's alerts only with a channel on; a Local thread's phones get theirs either way.
      if (channels.length > 0) {
        if (kind === "loop" && loop) return publishLoop(loop, { ...message, threadId, channels });
        publish({ ...message, threadId, channels });
      }
      // Loop alerts are Cloud runs; their phone push comes from Core.
      if (thread.executionTarget !== "cloud" && kind !== "loop") {
        await toPhones(thread, { kind, ...message }).catch((error: unknown) => {
          room.log.warn(`Phone notification not sent: ${errorMessage(error)}`);
        });
      }
    }

    function queue(threadId: string, kind: Kind, body: string): void {
      if (!running) return;
      const existing = pending.get(threadId);
      if (existing) {
        existing.bodies[kind] = body;
        existing.eventAt = Math.max(existing.eventAt, now());
        return;
      }
      const timer = setTimeout(() => {
        const events = pending.get(threadId);
        pending.delete(threadId);
        if (events === undefined || !running) return;
        flush(threadId, events).catch((error: unknown) => {
          room.log.error(
            `Notification failed for thread ${threadId}: ${errorMessage(error)}`,
          );
        });
      }, coalesceMs);
      timer.unref?.();
      pending.set(threadId, {
        bodies: { [kind]: body },
        eventAt: now(),
        timer,
        dueAt: now() + coalesceMs,
      });
    }

    async function sendTest(channel: ClientChannel) {
      if (!(await enabledChannels()).includes(channel)) {
        throw new Error(`${channel} notifications are disabled`);
      }
      publish({
        title: "Cloudroom notifications are working",
        body: "You’ll be notified when a thread needs your attention.",
        threadId: null,
        channels: [channel],
      });
      return { ok: true as const };
    }

    room.rpc.register(pushNotificationsRpcContract, {
      "notifications.test": ({ channel }) => sendTest(channel),
      "notifications.phonesChanged": () => {
        phones = null;
        return { ok: true as const };
      },
      "notifications.quiet": (input) => room.sdk.cloudroom.quietNudge(input),
    });

    room.cli.register({
      name: "push-notifications",
      summary: "Web and desktop notifications",
      commands: [
        {
          name: "status",
          summary: "Show which notification channels are on",
          usage: "room-cli push-notifications status [--json]",
        },
        {
          name: "test",
          summary:
            "Send a test to connected web or desktop clients with permission",
          usage: "room-cli push-notifications test <web|desktop>",
        },
      ],
      async run([command, ...args]) {
        if (command === "test" && args.length === 1) {
          const channel = clientChannelSchema.safeParse(args[0]);
          if (!channel.success) {
            return { exitCode: 1, stderr: "Use web or desktop" };
          }
          try {
            await sendTest(channel.data);
          } catch (error) {
            return { exitCode: 1, stderr: errorMessage(error) };
          }
          return {
            exitCode: 0,
            stdout: `Test sent to connected ${channel.data} clients with notification permission`,
          };
        }
        const json = args.length === 1 && args[0] === "--json";
        if (command === "status" && (args.length === 0 || json)) {
          const { webEnabled, desktopEnabled } = await settings.get();
          return {
            exitCode: 0,
            stdout: json
              ? JSON.stringify({ webEnabled, desktopEnabled })
              : `Web: ${webEnabled}\nDesktop: ${desktopEnabled}`,
          };
        }
        return { exitCode: 1, stderr: USAGE };
      },
    });

    room.events.on("interaction.pending", ({ thread, interaction }) => {
      queue(thread.id, "question", describeInteraction(interaction));
    });
    room.events.on("thread.failed", ({ thread, error, notify }) => {
      if (notify === false) return;
      queue(thread.id, "error", firstLine(error) || "The thread hit an error");
    });
    room.events.on("thread.idle", ({ thread, lastAssistantText, notify }) => {
      // `notify: false`: another computer sent this turn and alerts for it, loop runs too (home, docs/scopes/cloud-threads.md).
      if (notify === false || thread.visibility !== "visible" || !running) return;
      const base = thread.parentThreadId === null;
      // A Cloud loop run, managed ones too, is read for a needs-you report at once, beside the usual window (#704).
      if (thread.executionTarget === "cloud" && LOOP_RUN_TITLES.has(thread.titleFallback ?? "")) {
        // Its deadline is the alert timer already running for this thread, else a new window's.
        const eventAt = now(), lookup = loopNeedsYou(thread, (pending.get(thread.id)?.dueAt ?? eventAt + coalesceMs) - eventAt);
        if (base) {
          const entry: { loop: Loop | null } = { loop: null };
          lookups.set(thread.id, entry);
          void lookup.then((loop) => { entry.loop = loop; });
        } else void lookup.then((loop) => loop && alertLoop(thread.id, loop, eventAt)).catch((error: unknown) => room.log.error(`Loop alert failed for thread ${thread.id}: ${errorMessage(error)}`));
      }
      if (!base) return;
      queue(
        thread.id,
        "finished",
        firstLine(lastAssistantText) || "Finished and waiting for you",
      );
    });

    room.background.service("notifier", {
      async start(signal) {
        running = true;
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else
            signal.addEventListener("abort", () => resolve(), { once: true });
        });
        running = false;
        for (const { timer } of pending.values()) clearTimeout(timer);
        pending.clear();
        lookups.clear();
      },
    });
  };
}

export default createPushNotificationsPlugin();
