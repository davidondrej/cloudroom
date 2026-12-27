import { jsonValueSchema } from "@cloudroom/domain";
import type { StandardSchemaV1 } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import type { PluginHookInvocation } from "../plugins/plugin-hook-registry.js";

const statusMessage = z.string().min(1).max(500);

const availabilityResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("available") }).strict(),
  z
    .object({ message: statusMessage, status: z.literal("setup-required") })
    .strict(),
  z
    .object({ message: statusMessage, status: z.literal("unavailable") })
    .strict(),
]);

type ParsedAvailability =
  | { ok: true; availability: z.infer<typeof availabilityResultSchema> }
  | { ok: false; message: string };

type ProbeRunner = <T>(
  run: () => Promise<T>,
) => Promise<PluginHookInvocation<T>>;

export function parseProviderAvailabilityInvocation(
  pluginId: string,
  invocation: PluginHookInvocation<PluginHookInvocation<unknown>>,
): ParsedAvailability {
  if (!invocation.ok) {
    return {
      ok: false,
      message: `Plugin "${pluginId}" could not determine availability: ${invocation.error}`,
    };
  }
  if (!invocation.value.ok) {
    return {
      ok: false,
      message: `Plugin "${pluginId}" could not determine availability: ${invocation.value.error}`,
    };
  }

  const parsed = availabilityResultSchema.safeParse(invocation.value.value);
  if (!parsed.success) {
    return {
      ok: false,
      message: `Plugin "${pluginId}" returned an invalid availability result.`,
    };
  }
  return { ok: true, availability: parsed.data };
}

const emptyInputProbes = new WeakMap<object, Promise<boolean>>();

async function probeEmptyInputs(
  provider: { inputs: StandardSchemaV1 | null },
  invoke: ProbeRunner,
): Promise<{ accepts: boolean; cacheable: boolean }> {
  const schema = provider.inputs;
  if (schema === null) return { accepts: true, cacheable: true };

  const invocation = await invoke(async () => schema["~standard"].validate({}));
  if (!invocation.ok) return { accepts: false, cacheable: false };

  const accepts =
    invocation.value.issues === undefined &&
    jsonValueSchema.safeParse(invocation.value.value).success;
  return { accepts, cacheable: true };
}

export function acceptsEmptyInputs(
  provider: { inputs: StandardSchemaV1 | null },
  invoke: ProbeRunner,
): Promise<boolean> {
  const cached = emptyInputProbes.get(provider);
  if (cached !== undefined) return cached;

  const probe = probeEmptyInputs(provider, invoke).then(
    (outcome) => {
      if (!outcome.cacheable && emptyInputProbes.get(provider) === probe) {
        emptyInputProbes.delete(provider);
      }
      return outcome.accepts;
    },
    (error: unknown) => {
      if (emptyInputProbes.get(provider) === probe) {
        emptyInputProbes.delete(provider);
      }
      throw error;
    },
  );
  emptyInputProbes.set(provider, probe);
  return probe;
}
