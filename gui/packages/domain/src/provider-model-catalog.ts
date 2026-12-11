import type { ProviderModelCatalogScope } from "./provider-types.js";

/** These CLIs resolve the requested model on launch. A spare sandbox's catalog is only a picker hint. */
export function cliSelectsModel(provider: string): boolean {
  return provider === "codex" || provider === "claude-code" || provider === "acp-antigravity";
}

export function providerModelCatalogDependsOnWorkspace(
  scope: ProviderModelCatalogScope | undefined,
): boolean {
  return scope !== "host";
}

interface OfferedModelCatalog {
  models: readonly { model: string }[];
  selectedOnlyModels: readonly { model: string }[];
  modelLoadError: unknown;
}

/**
 * Why `providerId` won't run `model`, as PATCH /threads/:id checks it, or null (#3815). Thread create, send, and Local
 * loops check a new model with it. Claude Code runs IDs its catalog omits (claude-opus-5-5, dated IDs), Pi bare Ollama
 * and hidden llama.cpp IDs (its bridge resolves them), and ACP agents their own default (#2822), so none loads a catalog.
 * A catalog that failed, timed out, or listed nothing real (ACP's acp-default placeholder) refuses nothing, so an
 * offline or slow host still starts.
 */
export async function unofferedModelMessage(
  providerId: string,
  model: string,
  loadCatalog: () => Promise<OfferedModelCatalog>,
): Promise<string | null> {
  if (
    providerId === "claude-code" ||
    providerId === "pi" ||
    (providerId.startsWith("acp-") && model === "acp-default")
  )
    return null;
  const catalog = await Promise.resolve()
    .then(loadCatalog)
    .catch(() => null);
  if (catalog === null || catalog.modelLoadError !== null) return null;
  const listed = [...catalog.models, ...catalog.selectedOnlyModels].map(
    (entry) => entry.model,
  );
  if (listed.every((id) => id === "acp-default") || listed.includes(model))
    return null;
  // opencode/x and opencode-go/x are one model through two providers.
  const name = (id: string) => id.slice(id.lastIndexOf("/") + 1).toLowerCase();
  const close = listed.filter((id) => name(id) === name(model)).slice(0, 3);
  const hint =
    close.length > 0
      ? ` Did you mean ${close.map((id) => `"${id}"`).join(" or ")}?`
      : "";
  return `Model "${model}" is not offered by ${providerId}.${hint} List its models with room-cli provider models ${providerId}.`;
}
