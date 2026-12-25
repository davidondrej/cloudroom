import { expect, it } from "vitest";
import { HttpError } from "@/lib/net/http";
import { describeLifecycleError } from "./errors";

/** What every refusal carries here, next to its own reason. */
const FACTS = {
  environmentStatus: "destroyed",
  hasPath: false,
  archivedAt: null,
  threadStatus: "idle",
  hostStatus: null,
  suspendedAt: null,
  destroyedAt: null,
  deletedAt: null,
  subject: "sender",
  pluginId: "guard",
};

it.each([
  ["environment_not_ready", "", "Workspace no longer exists."],
  ["thread_environment_unavailable", "errored", "Workspace setup failed."],
  ["thread_not_writable", "archived", "Unarchive the thread first."],
  ["host_unavailable", "disconnected", "Host is offline."],
  ["project_unavailable", "deleted", "This project was deleted."],
  ["parent_thread_invalid", "archived", "The sender thread is archived."],
  ["dispatch_rejected", "", 'Blocked by the "guard" plugin: Too big.'],
  ["dispatch_hook_failed", "", "Too big. Disable that plugin to continue."],
])("explains %s (%s)", (code, reason, body) => {
  const message = "Too big.";
  const refusal = { code, message, details: { ...FACTS, reason } };
  const error = new HttpError({ status: 409, message, body: refusal });
  expect(
    describeLifecycleError({ error, operation: "send_message" }),
  ).toMatchObject({ title: "Failed to send message", body });
});
