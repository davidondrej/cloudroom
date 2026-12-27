import { experimental_detectLocalInference as detectLocalInference } from "@cloudroom/plugin-sdk/provider-bridge";

/**
 * Probes localhost inference servers (Ollama, LM Studio, llama.cpp, vLLM, MLX) and serializes
 * Pi `registerProvider` payloads for `room-pi-extension.ts`. Skips hosted Pi wrappers and tests.
 */
export async function buildPiLocalProvidersEnv(): Promise<string | undefined> {
  if (
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS === "1" ||
    process.env.ROOM_PI_BRIDGE_COMMAND ||
    process.env.VITEST
  ) {
    return undefined;
  }
  const state = await detectLocalInference({ autoStartManaged: true }).catch(() => null);
  if (!state || state.models.length === 0) return undefined;

  const grouped = new Map<
    string,
    {
      id: string;
      baseUrl: string;
      apiKey: string;
      models: Array<{
        id: string;
        name: string;
        tools: boolean;
        reasoning: boolean;
        input: string[];
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
        contextWindow: number;
        maxTokens: number;
      }>;
    }
  >();
  for (const model of state.models) {
    const entry = grouped.get(model.engine) ?? {
      id: model.engine,
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      models: [],
    };
    // Ollama refuses every request with tools for these models. LM Studio has its own fallback.
    const tools = model.tools || model.engine !== "ollama";
    entry.models.push({
      id: model.id,
      name: tools ? model.name : `${model.name} (chat only)`,
      tools,
      reasoning: model.reasoning,
      input: model.vision ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
    });
    grouped.set(model.engine, entry);
  }
  return JSON.stringify([...grouped.values()]);
}
