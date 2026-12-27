import type { PluginTelemetry, PluginTelemetryValue } from "@cloudroom/plugin-sdk";

type Props = Record<string, PluginTelemetryValue>;

/** Clicks only the app knows about. Every other click is counted from its RPC call. */
export const UI_KEYS = ["tour_1", "tour_2", "tour_3", "tour_skip", "tour_on", "modal", "learnings", "logs", "log_row", "digest"] as const;

/** Director usage tracking (docs/scopes/director.md → Tracking). Rare key moments go out one by one. Anything frequent
 *  is only added up in memory and leaves as one `director_usage` event an hour. Never text, titles, or IDs. */
export function createTracker(telemetry: PluginTelemetry) {
  let counts: Record<string, number> = {};
  const send = (name: string, props: Props) => {
    try {
      telemetry.capture(name, props);
    } catch {
      // Tracking must never break the Director: an event the app refuses is dropped.
    }
  };
  return {
    event: (action: string, props: Props = {}) => send("director", { action, ...props }),
    snapshot: (props: Props) => send("director_snapshot", props),
    /** `pingNow` is counted as `ping_now`, so every name reads the same way. */
    count(key: string, by = 1) {
      const name = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
      counts[name] = (counts[name] ?? 0) + by;
    },
    /** One event takes 32 properties, so a very busy hour leaves as two or three events. */
    flush(props: Props) {
      const entries = Object.entries(counts);
      counts = {};
      for (let i = 0; i < entries.length; i += 30) send("director_usage", { ...props, ...Object.fromEntries(entries.slice(i, i + 30)) });
    },
  };
}
