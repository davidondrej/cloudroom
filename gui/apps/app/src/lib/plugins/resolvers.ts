import { useAtom, useAtomValue } from "jotai";
import { atomWithStorage } from "jotai/utils";
import type { PendingInteraction } from "@cloudroom/domain";
import type { PluginComposerScope } from "@cloudroom/plugin-sdk";
import {
  createJsonLocalStorage,
  rawStringLocalStorage,
} from "@/lib/settings/storage";
import type {
  PluginCodeFenceRendererSlot,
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
type Item<K extends "actions" | "plusMenu" | "sendMenu"> = NonNullable<
  PluginComposerCustomizationSlot[K]
>[number];
export type ResolvedComposerAction = Contribution & { action: Item<"actions"> };
export type ResolvedComposerMenuItem = Contribution & {
  item: Item<"plusMenu" | "sendMenu">;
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
export const resolveComposerSendMenuItems = contributionResolver(
  ({ sendMenu = [] }) => sendMenu.map((item) => [item.id, { item }]),
);
export const resolveComposerPopups = contributionResolver(
  ({ experimental_popups: popups = [] }) =>
    popups.map((popup) => [popup.id, { popup }]),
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

export type CodeFenceRenderers = ReadonlyMap<
  string,
  PluginCodeFenceRendererSlot | null
>;
/** Our own blocks that people act on. */
const OUR_CODE_FENCES = new Set(["draft", "choices"]);

/** By language. Null where two plugins want the same one: our code block shows. */
export function resolveCodeFenceRenderers(
  registrations: readonly PluginCodeFenceRendererSlot[],
): CodeFenceRenderers {
  const renderers = new Map<string, PluginCodeFenceRendererSlot | null>();
  for (const slot of registrations) {
    for (const language of slot.languages) {
      const other = renderers.get(language);
      const isOurs = OUR_CODE_FENCES.has(language);
      renderers.set(language, isOurs || other !== undefined ? null : slot);
      if (isOurs || other) {
        console.warn(
          `plugin ${slot.pluginId}: code blocks in "${language}" ignored, ${isOurs ? "Cloudroom" : `plugin ${other?.pluginId}`} draws them too`,
        );
      }
    }
  }
  return renderers;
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
  "computer-use:computer-use-approval",
  "computer-use:computer-use-browser-setup",
  "connect:computer-pick",
  "connect:mac-access",
  "connect:access-unlock",
  "secrets:secret-request",
]);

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

/** Computer use asks the user first. The step that waits for the answer stays hidden behind the request. */
export function isComputerUseRequest(
  interaction: Pick<PendingInteraction, "origin"> | null,
): boolean {
  const origin = interaction?.origin;
  return (
    origin?.kind === "plugin" &&
    origin.pluginId === "computer-use" &&
    origin.rendererId === "computer-use-approval"
  );
}
