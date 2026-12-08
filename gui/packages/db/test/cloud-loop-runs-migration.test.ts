import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { createProject, createThread, noopNotifier, upsertHost } from "../src/index.js";
import { createMigratedConnection } from "./helpers/migrated-connection.js";

it("0144 tags only Cloud threads with a Loop run's session, not launches, phone threads or tagged ones", () => {
  const db = createMigratedConnection();
  try {
    const host = upsertHost(db, noopNotifier, { name: "test-host" });
    const { project } = createProject(db, noopNotifier, {
      name: "test-project",
      source: { type: "local_path", hostId: host.id, path: "/tmp/test" },
    });
    const bind = db.$client.prepare("INSERT INTO cloudroom_threads (thread_id, core_url, start_request_id, session_id, model, reasoning) VALUES (?, ?, ?, ?, 'm', 'high')");
    const thread = (input: { executionTarget?: "cloud" | "local"; titleFallback?: string; parentThreadId?: string; originPluginId?: string }, session?: string) => {
      const id = createThread(db, noopNotifier, { projectId: project.id, providerId: "codex", ...input }).id;
      if (session) bind.run(id, `sandbox://${id}`, session.replace(/^cr_/, ""), session);
      return id;
    };
    const auto = (n: number) => `cr_auto_${"a".repeat(31)}${n}_1796756633`;
    const run = thread({ executionTarget: "cloud", titleFallback: "Loop run" }, auto(1));
    const ids = [
      run,
      thread({ executionTarget: "cloud", titleFallback: "Loop run", parentThreadId: run }, auto(2)),
      thread({ executionTarget: "cloud", titleFallback: "Automation run" }, auto(3)),
      thread({ executionTarget: "cloud", titleFallback: "Loop run", originPluginId: "director" }, auto(4)),
      thread({ executionTarget: "cloud" }),
      thread({ executionTarget: "local", titleFallback: "Loop run" }),
      thread({ executionTarget: "cloud", titleFallback: "Loop run" }, "cr_launch_abc"),
      thread({ executionTarget: "cloud", titleFallback: "Loop run" }, "cr_phone_abc"),
      // A launch after an agent switch: a plain session, no proof it's a Loop run.
      thread({ executionTarget: "cloud", titleFallback: "Loop run" }, "cr_9f3c2a7e"),
      thread({ executionTarget: "cloud", titleFallback: "Loop run" }, "cr_auto_notes"),
    ];
    db.$client.exec(readFileSync(new URL("../drizzle/0144_tag_cloud_loop_runs.sql", import.meta.url), "utf8"));
    const read = db.$client.prepare("SELECT origin_plugin_id FROM threads WHERE id = ?");
    expect(ids.map((id) => (read.get(id) as { origin_plugin_id: string | null }).origin_plugin_id))
      .toEqual(["automations", "automations", "automations", "director", null, null, null, null, null, null]);
  } finally {
    db.$client.close();
  }
});
