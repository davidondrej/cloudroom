// POST /api/desktop/sandboxes: the app's SandboxDirectory (gui/apps/server/src/services/cloudroom/sandboxes.ts).
import type { Host } from "../context.js";
import { HttpError } from "../http.js";
import type { User } from "../users.js";

const THREAD = /^[A-Za-z0-9_-]{1,100}$/;

function threadOf(input: Record<string, unknown>): string {
  const thread = input.thread;
  if (typeof thread !== "string" || !THREAD.test(thread)) {
    throw new HttpError(400, "A thread id is required.");
  }
  return thread;
}

export async function handleSandboxes(
  host: Host,
  user: User,
  action: string,
  input: Record<string, unknown>,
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
        agents: host.sandboxes.awakeRecords(user.id).length,
        agents_limit: host.capacity.capOf(user),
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
      return {
        sandboxes: host.sandboxes.awake(user.id),
        runs: [],
        recheck_ms: 60_000,
      };
    case "wake": {
      // project, repository, folder, harnesses, trigger and launch are ignored: Core clones the repository itself.
      const thread = threadOf(input);
      if (host.config.mode !== "sandboxes") {
        throw new HttpError(503, "Sandboxes are off", "sandbox_outage");
      }
      return host.sandboxes.wake(user, thread);
    }
    case "lookup":
      return host.sandboxes.view(user.id, threadOf(input));
    // In either mode: a thread that got a sandbox keeps it after a switch to vm.
    case "archive":
      return host.lifecycle.archive(user.id, threadOf(input));
    case "restore":
      // `session` names the session the user restored; Core resumes its own loops at the next wake.
      return host.lifecycle.restore(user.id, threadOf(input));
    case "remove":
      return host.lifecycle.remove(user.id, threadOf(input));
    default:
      throw new HttpError(
        404,
        "Not supported by sandbox-host",
        "not_supported",
      );
  }
}
