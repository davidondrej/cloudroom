import { RETIRED_AUTO_MODEL } from "./latest-models.js";
import type { ProviderModelCatalogScope } from "./providers.js";

/** These CLIs resolve the requested model on launch, so a spare sandbox's catalog is only a picker hint. */
export function cliSelectsModel(provider: string): boolean {
  return ["codex", "claude-code", "acp-antigravity"].includes(provider);
}

export function providerModelCatalogDependsOnWorkspace(
  catalogScope: ProviderModelCatalogScope | undefined,
): boolean {
  return catalogScope !== "host";
}

/** What an ACP agent lists when Cloudroom can't read its models. */
const ACP_DEFAULT = "acp-default";

type ListedModels = readonly { model: string }[];

/**
 * Why a provider won't run a model, or null (#3815). Claude Code, Pi and ACP
 * defaults also run models their catalog omits, so those load none (#2822). A
 * catalog that failed or lists nothing real refuses nothing: an offline host
 * still starts.
 */
export async function unofferedModelMessage(
  providerId: string,
  model: string,
  loadCatalog: () => Promise<{
    models: ListedModels;
    selectedOnlyModels: ListedModels;
    modelLoadError: unknown;
  }>,
): Promise<string | null> {
  if (providerId === "claude-code" || providerId === "pi") return null;
  // It runs as the model that replaced it (currentModel).
  if (model === RETIRED_AUTO_MODEL) return null;
  if (providerId.startsWith("acp-") && model === ACP_DEFAULT) return null;

  const catalog = await (async () => loadCatalog())().catch(() => null);
  if (!catalog || catalog.modelLoadError !== null) return null;
  const listed = [...catalog.models, ...catalog.selectedOnlyModels].map(
    (entry) => entry.model,
  );
  if (listed.includes(model) || listed.every((id) => id === ACP_DEFAULT)) {
    return null;
  }

  // opencode/x and opencode-go/x are one model through two providers.
  const baseName = (id: string) => id.split("/").at(-1)!.toLowerCase();
  const similar = listed
    .filter((id) => baseName(id) === baseName(model))
    .slice(0, 3)
    .map((id) => `"${id}"`);
  const hint = similar.length ? ` Did you mean ${similar.join(" or ")}?` : "";
  return `Model "${model}" is not offered by ${providerId}.${hint} List its models with room-cli provider models ${providerId}.`;
}

export const RETRY_ACTION_ICON = "RotateCcw";
export const UPDATE_ACTION_ICON = "Download";

const muted = (icon: string, label: string) => ({
  icon,
  label,
  tone: "muted" as const,
});

export type UpdateState =
  | "up-to-date"
  | "in-progress"
  | "update-available"
  | "restart-required"
  | "not-installed"
  | "update-manually"
  | "failed"
  | "offline";

export const UPDATE_STATE_PRESENTATION: Record<
  UpdateState,
  {
    icon: string | null;
    label: string;
    tone: "muted" | "error";
    inFlight?: boolean;
  }
> = {
  "up-to-date": muted("CircleCheck", "Up to date"),
  "in-progress": { ...muted("Loading", "In progress"), inFlight: true },
  "update-available": muted(UPDATE_ACTION_ICON, "Update available"),
  "restart-required": muted("ArrowReloadHorizontal", "Downloaded"),
  "not-installed": muted(UPDATE_ACTION_ICON, "Not installed"),
  "update-manually": muted("Terminal", "Update in terminal"),
  failed: { icon: "CircleX", label: "Failed", tone: "error" },
  offline: muted("CircleX", "Offline"),
};
