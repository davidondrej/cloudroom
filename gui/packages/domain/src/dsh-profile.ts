const provider = "cloudroom-credits";
const model = "deepseek-v4.1-flash-1214";
export const DSH_CREDITS_MODEL = JSON.stringify([provider, model]);

// dsh negotiates image support at initialize, before ACP can select a model.
export function dshAcpModel(provider: string, model: string) {
  return { id: "acp", config: { provider, model } };
}

// A dsh --patch overlay adds one provider without changing the user's profiles.
// JSON is valid YAML. Only credential references belong in this file.
export function dshPatch(baseURL: string, credentials?: string): string {
  return JSON.stringify([
    ...(credentials ? [{ id: "credentials", config: { path: credentials } }] : []),
    { insert: [{
      id: "llm-cloudroom-credits",
      name: "@deepseek-ai/dsh-llm-pi-ai/provider",
      config: {
        provider, baseURL, api: "anthropic-messages", apiKeyEnv: "CLOUDROOM_DSH_KEY",
        compat: { allowEmptySignature: true },
        models: [{ id: model, contextWindow: 256000, maxTokens: 16000, input: ["text", "image"],
          reasoningEfforts: { low: "low", medium: "medium", high: "high" } }],
      },
    }] },
    ...(credentials ? [dshAcpModel(provider, model)] : []),
  ]);
}
