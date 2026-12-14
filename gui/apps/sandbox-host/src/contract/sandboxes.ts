// POST /api/desktop/sandboxes: the app's SandboxDirectory (gui/apps/server/src/services/cloudroom/sandboxes.ts).
import type { Host } from "../context.js";
import { HttpError } from "../http.js";

export async function handleSandboxes(
  host: Host,
  action: string,
  _input: Record<string, unknown>,
): Promise<unknown> {
  switch (action) {
    case "mode":
      return {
        sandboxes: host.config.mode === "sandboxes",
        limited: false,
        queue: null,
        capacity: null,
        region_blocked: false,
        plan: null,
        preload: false,
      };
    case "threads":
      // A 400 reads as a website without thread listing: the app then skips `records` and cross-device sync.
      throw new HttpError(400, "threads are not supported");
    case "usage":
      return {
        plan: "self-hosted",
        credits: 0,
        credits_limit: 1_000_000,
        resets_at: null,
        extra_credits: 0,
        extra_credits_total: 0,
        threads_left: 1000,
        threads_hour_left: 1000,
        agents: 0,
        agents_limit: 1000,
        cpu_hours: 0,
        cpu_hours_limit: 1_000_000,
        recheck_seconds: 600,
        call_eligible: false,
        burning: [],
      };
    case "capabilities":
      return { capabilities: null };
    case "warm":
      return { warming: true };
    case "label":
      return { saved: true };
    case "secrets":
      return {
        secrets: null,
        keys: null,
        allow_mac: true,
        found: true,
        environment: null,
      };
    case "awake":
      return { sandboxes: [], runs: [], recheck_ms: 60_000 };
    case "wake":
    case "lookup":
    case "archive":
    case "restore":
    case "remove":
      throw new HttpError(503, "Sandboxes are off", "sandbox_outage");
    default:
      throw new HttpError(
        404,
        "Not supported by sandbox-host",
        "not_supported",
      );
  }
}
