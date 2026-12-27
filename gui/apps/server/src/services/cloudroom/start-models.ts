import type { CloudroomClient } from "./client.js";
import { CLOUD_HARNESSES, isCloudProvider } from "./events.js";
import { harnessProfile, type Capabilities } from "./protocol.js";
import type { CloudRuntime } from "./runtime.js";

/** The epoch whose full list is loading now, so a failing start's retries never pile up loads. */
const learning = new WeakMap<CloudRuntime, number>();

/** The one agent to ask Core about, for anything one thread waits on: asking about every agent takes about 10 s. */
export const ownHarness = (agent: string | undefined) => isCloudProvider(agent) ? CLOUD_HARNESSES[agent] : undefined;

/** What a delivery needs to know before it sends. With no saved list, a start waits only for its own agent's models.
 *  `learnAll` asks about every agent once the message is sent or fails. Only that full list is saved, as the short one
 *  hides the others' models. Null once the account changed or the app stopped. */
export async function startCapabilities(rt: CloudRuntime, client: CloudroomClient, sandbox: boolean, agent: string | undefined, epoch: number): Promise<{ capabilities: Capabilities; learnAll?: () => void } | null> {
  const known = sandbox ? await rt.savedCapabilities() : null;
  const cached = known && harnessProfile(known, agent ?? "") ? known : null;
  const harness = !cached && sandbox ? ownHarness(agent) : undefined;
  const capabilities = cached ?? await rt.capabilities(client, undefined, { harness });
  if (epoch !== rt.epoch) return null;
  if (harness) return { capabilities, learnAll: () => void learnAll(rt, client, epoch) };
  if (!cached) await rt.rememberCapabilities(capabilities, sandbox);
  return { capabilities };
}

async function learnAll(rt: CloudRuntime, client: CloudroomClient, epoch: number): Promise<void> {
  if (epoch !== rt.epoch || learning.get(rt) === epoch) return;
  learning.set(rt, epoch);
  try {
    const all = await rt.capabilities(client);
    if (epoch === rt.epoch) await rt.rememberCapabilities(all, true);
  } catch { /* The next start or status check asks again. */ }
  finally { if (learning.get(rt) === epoch) learning.delete(rt); }
}
