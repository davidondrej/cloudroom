// POST /api/desktop/config: the app's upload of skills and instruction files (SandboxDirectory.copyMacConfig).
import { applyConfig } from "../config-sync.js";
import type { Host } from "../context.js";
import { HttpError } from "../http.js";
import { recordKey } from "../sandboxes.js";
import type { User } from "../users.js";

export async function handleConfig(
  host: Host,
  user: User,
  input: Record<string, unknown>,
): Promise<unknown> {
  switch (input.action) {
    case "upload":
      // `computer` and `claim` are ignored: every computer of a user uploads to the same place.
      return {
        url: `${host.config.publicOrigin}/upload/${host.configs.issueUpload(user.id)}`,
      };
    case "push": {
      const current = await host.configs.current(user.id);
      const records = host.sandboxes.awakeRecords(user.id);
      if (current) {
        for (const record of records) {
          void host.sandboxes
            .serial(recordKey(record), async () => {
              if (record.state !== "awake") return;
              await applyConfig(host.driver, record, current);
              await host.sandboxes.save(record);
            })
            .catch((error: unknown) =>
              console.error(
                JSON.stringify({
                  config_apply_failed: record.thread,
                  error: String(error),
                }),
              ),
            );
        }
      }
      return { pushed: records.length };
    }
    default:
      throw new HttpError(
        404,
        "Not supported by sandbox-host",
        "not_supported",
      );
  }
}
