import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { createTasksHandlers, registerTaskMentions } from "./src/api.js";
import { AttachmentService } from "./src/attachments.js";
import { registerTasksCli } from "./src/cli.js";
import { delegationRpcContract, pingRpcContract, tasksRpcContract, TASKS_VERSION } from "./src/contract.js";
import { createDelegationHandlers, registerLifecycle } from "./src/delegate.js";
import { TasksDb } from "./src/store.js";

export const TASKS_PLUGIN_VERSION = TASKS_VERSION;

export default async function registerTasksPlugin(api: RoomPluginApi): Promise<void> {
  api.log.info(`Tasks ${TASKS_VERSION} loaded`);

  const store = new TasksDb(api.storage.database());
  const attachments = new AttachmentService(api, store);
  attachments.registerRoutes();

  const domain = createTasksHandlers(api, store, attachments);
  const delegation = createDelegationHandlers(api, store);

  api.rpc.register(tasksRpcContract, domain);
  api.rpc.register(delegationRpcContract, delegation);
  api.rpc.register(pingRpcContract, {
    ping: () => ({ ok: true as const, version: TASKS_VERSION }),
  });

  registerTaskMentions(api, store);
  registerTasksCli(api, store, domain, delegation, attachments);
  await registerLifecycle(api, store);
}
