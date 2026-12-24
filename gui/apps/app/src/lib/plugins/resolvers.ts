import { useAtom, useAtomValue } from "jotai";
import { atomWithStorage } from "jotai/utils";
import type { PluginComposerScope } from "@cloudroom/plugin-sdk";
import {
  createJsonLocalStorage,
  rawStringLocalStorage,
} from "@/lib/settings/storage";
import type {
  PluginComposerCustomizationSlot,
  PluginFileOpenerSlot,
  PluginMessageDirectiveSlot,
  PluginPendingInteractionSlot,
  PluginTimelineRendererSlot,
} from "./slots";

interface Contribution {
  key: string;
  pluginId: string;
  generation: number;
  customizationId: string;
}
type Item<K extends "actions" | "plusMenu"> = NonNullable<
  PluginComposerCustomizationSlot[K]
>[number];
export type ResolvedComposerAction = Contribution & { action: Item<"actions"> };
export type ResolvedComposerPlusMenuItem = Contribution & {
  item: Item<"plusMenu">;
};

/** Resolves one kind of contribution. The key changes when its plugin loads again. */
function contributionResolver<Value extends object>(
  pick: (
    customization: PluginComposerCustomizationSlot,
  ) => readonly (readonly [id: string, value: Value])[],
) {
  return (
    customizations: readonly PluginComposerCustomizationSlot[],
    scopeKind: PluginComposerScope["kind"],
  ): readonly (Contribution & Value)[] =>
    customizations
      .filter(({ scopes }) => scopes?.includes(scopeKind) ?? true)
      .flatMap((customization) => {
        const { pluginId, generation, id: customizationId } = customization;
        return pick(customization).map(([id, value]) => ({
          key: `${pluginId}/${generation}/${customizationId}/${id}`,
          pluginId,
          generation,
          customizationId,
          ...value,
        }));
      });
}

export const resolveComposerActions = contributionResolver(({ actions = [] }) =>
  actions.map((action) => [action.id, { action }]),
);
export const resolveComposerBanners = contributionResolver(({ banners = [] }) =>
  banners.map((banner) => [banner.id, { banner }]),
);
export const resolveComposerPlusMenuItems = contributionResolver(
  ({ plusMenu = [] }) => plusMenu.map((item) => [item.id, { item }]),
);
export const resolveComposerEditorEffects = contributionResolver(
  ({ richText: { effects = [] } = {} }) =>
    effects.length === 0 ? [] : [["editor-effects", { effects }]],
);
export const resolveComposerDraftObservers = contributionResolver(
  ({ richText: { onDraftChange } = {} }) =>
    onDraftChange === undefined ? [] : [["draft-observer", { onDraftChange }]],
);

export function resolvePendingInteraction(
  registrations: readonly PluginPendingInteractionSlot[],
  pluginId: string,
  rendererId: string,
): PluginPendingInteractionSlot | null {
  return (
    registrations.find(
      (slot) => slot.pluginId === pluginId && slot.id === rendererId,
    ) ?? null
  );
}

/** An extension row belongs to its kind, a tool row only to the provider's own plugin. */
export function resolveTimelineRenderer(
  registrations: readonly PluginTimelineRendererSlot[],
  target:
    | { kind: "extension"; extensionKind: string }
    | { kind: "tool"; providerPluginId: string | null },
): PluginTimelineRendererSlot | null {
  return (
    registrations.find((slot) =>
      target.kind === "extension"
        ? slot.kind === target.extensionKind
        : slot.kind === "tool" && slot.pluginId === target.providerPluginId,
    ) ?? null
  );
}

export type ResolvedMessageDirective =
  | { status: "ok"; slot: PluginMessageDirectiveSlot }
  | { status: "collision"; pluginIds: readonly string[] };

export function resolveMessageDirectiveRegistry(
  registrations: readonly PluginMessageDirectiveSlot[],
): ReadonlyMap<string, ResolvedMessageDirective> {
  const registry = new Map<string, ResolvedMessageDirective>();
  for (const slot of registrations) {
    const known = registry.get(slot.id);
    const others =
      known?.status === "ok" ? [known.slot.pluginId] : known?.pluginIds;
    registry.set(
      slot.id,
      others === undefined
        ? { status: "ok", slot }
        : {
            status: "collision",
            pluginIds: [...others, slot.pluginId].sort(),
          },
    );
  }
  return registry;
}

export type ResolvedReplacement<Registration> =
  | { kind: "owner" }
  | { kind: "plugin"; registration: Registration };
const OWNER: { kind: "owner" } = { kind: "owner" };

export function resolveReplacement<Registration>(
  registrations: readonly Registration[],
  applies: (registration: Registration) => boolean = () => true,
): ResolvedReplacement<Registration> {
  const registration = registrations.find((candidate) => applies(candidate));
  return registration === undefined ? OWNER : { kind: "plugin", registration };
}

export const AUTOMATIC_REPLACEMENT_PROVIDER = "__automatic__";
export const BUILT_IN_REPLACEMENT_PROVIDER = "__builtin__";

interface ReplacementIdentity {
  pluginId: string;
  id: string;
}

export function replacementProviderKey(slot: ReplacementIdentity): string {
  return `${slot.pluginId}/${slot.id}`;
}

export function createReplacementPreferenceAtom(storageKey: string) {
  return atomWithStorage<string>(
    storageKey,
    AUTOMATIC_REPLACEMENT_PROVIDER,
    rawStringLocalStorage,
    { getOnInit: true },
  );
}

export function resolvePreferredReplacement<Slot extends ReplacementIdentity>(
  slots: readonly Slot[],
  preference: string = AUTOMATIC_REPLACEMENT_PROVIDER,
): ResolvedReplacement<Slot> {
  return resolveReplacement(
    slots,
    (slot) =>
      preference === AUTOMATIC_REPLACEMENT_PROVIDER ||
      preference === replacementProviderKey(slot),
  );
}

export type FileOpenerPreferenceMap = Record<string, string>;
export type FileOpenerOverride =
  | "builtin"
  | { pluginId: string; openerId: string };

export const BUILT_IN_FILE_OPENER_PREFERENCE = "__builtin__";
/** Ours unless the user chose: the bundled File Editor would show these as source. */
export const BUILT_IN_PREVIEW_EXTENSIONS: ReadonlySet<string> = new Set([
  "md",
  "markdown",
  "csv",
  "html",
]);

const fileOpenerPreferenceAtom = atomWithStorage<FileOpenerPreferenceMap>(
  "room.fileOpenerByExtension",
  {},
  createJsonLocalStorage<FileOpenerPreferenceMap>(),
  { getOnInit: true },
);

export function useFileOpenerPreference() {
  return useAtom(fileOpenerPreferenceAtom);
}

export function useFileOpenerPreferenceValue(): FileOpenerPreferenceMap {
  return useAtomValue(fileOpenerPreferenceAtom);
}

/** Lower case, without the dot. A name that only starts with a dot has none. */
export function getFileExtension(path: string): string | null {
  return /[^/]\.([^./]+)$/u.exec(path)?.[1]?.toLowerCase() ?? null;
}

export function buildFileOpenerRef(opener: {
  pluginId: string;
  id: string;
}): string {
  return `${opener.pluginId}:${opener.id}`;
}

export function resolveFileOpenerReplacement({
  registrations,
  preference = {},
  path,
  override,
  builtInRendersHtml = true,
}: {
  registrations: readonly PluginFileOpenerSlot[];
  preference?: FileOpenerPreferenceMap;
  path: string;
  override?: FileOpenerOverride;
  /** Our own HTML preview only works in a thread. */
  builtInRendersHtml?: boolean;
}): ResolvedReplacement<PluginFileOpenerSlot> {
  if (override === "builtin") return OWNER;
  if (override !== undefined) {
    return resolveReplacement(
      registrations,
      ({ pluginId, id }) =>
        pluginId === override.pluginId && id === override.openerId,
    );
  }
  const extension = getFileExtension(path);
  if (extension === null) return OWNER;
  const chosen = preference[extension];
  const oursIsBetter =
    BUILT_IN_PREVIEW_EXTENSIONS.has(extension) &&
    (extension !== "html" || builtInRendersHtml);
  if (chosen === undefined && oursIsBetter) return OWNER;
  // The user's choice is final: when its plugin is gone, ours opens the file.
  return resolveReplacement(
    registrations,
    (slot) =>
      slot.extensions.includes(extension) &&
      (chosen === undefined || chosen === buildFileOpenerRef(slot)),
  );
}

/**
 * Requests shown as a card at the end of the chat, not in place of the composer. See docs/scopes: gpus,
 * deepapi-credits, computer-use, mac-to-mac, local-access and cloud-threads (secret forms).
 */
const CHAT_CARD_PLUGINS = new Set(["gpu"]);
const CHAT_CARD_RENDERERS = new Set([
  "accounts:deepapi-consent",
  "computer-use:computer-use-browser-setup",
  "connect:computer-pick",
  "connect:mac-access",
  "connect:access-unlock",
  "secrets:secret-request",
]);
/** These draw their whole own card (docs/scopes/computer-use.md). */
const OWN_CARD_RENDERERS = new Set(["computer-use:computer-use-approval"]);

export function isChatCardPluginInteraction(
  pluginId: string | undefined,
  rendererId?: string,
): boolean {
  return (
    pluginId !== undefined &&
    (CHAT_CARD_PLUGINS.has(pluginId) ||
      CHAT_CARD_RENDERERS.has(`${pluginId}:${rendererId}`))
  );
}

export function drawsOwnPluginInteractionCard(
  pluginId: string,
  rendererId: string,
): boolean {
  return OWN_CARD_RENDERERS.has(`${pluginId}:${rendererId}`);
}
