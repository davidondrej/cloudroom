// What plugins get from useComposer(), useComposers() and useComposerView().
import { useContext, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  appendQuoteToDraftText,
  type PromptDraftState,
} from "@cloudroom/client-core";
import {
  promptMentionResourceSchema,
  type PromptMentionResource,
  type PromptTextMention,
} from "@cloudroom/domain";
import type {
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
  ComposerInsertOptions,
  ComposerMention,
  ComposerSubmitOptions,
  ComposerView,
  PluginComposerApi,
  PluginComposerMention,
  PluginComposerTextEffect,
  RoomContext,
} from "@cloudroom/plugin-sdk";
import {
  appendComposerDraft,
  composerInsertValue,
  createComposerDraftActions,
  reconcileComposerMentions,
} from "@cloudroom/plugin-sdk/internal/composer-handle";
import { isComposerDraftEmpty } from "@cloudroom/plugin-sdk/internal/composer-view";
import { uploadedPromptAttachmentSchema } from "@cloudroom/server-contract";
import {
  composerScopeIdentity,
  useOptionalPluginComposerView,
  usePluginComposerHost,
  type ListedPluginComposer,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import {
  PluginSlotOwnershipContext,
  usePluginId,
  type PluginSlotOwnershipRegistry,
} from "@/components/plugin/plugin-context";
import { getPromptDraftAccessor } from "@/hooks/usePromptDraftStorage";
import {
  getComposerOnScreen,
  requestComposerFocus,
  setComposerTextEffect,
} from "@/lib/composer/registry";
import { createKeyedListeners } from "@/lib/shell/listeners";
import { useRoomContext } from "./sdk-hooks";

// --- Input lock: closed while at least one owner holds it ---

const locksByComposer = new Map<string, Set<symbol>>();
const lockListeners = createKeyedListeners<string>();

export const getComposerInputLock = (storageKey: string | null): boolean =>
  storageKey !== null && locksByComposer.has(storageKey);

function holdInputLock(key: string, owner: symbol, hold: boolean): void {
  const wasLocked = getComposerInputLock(key);
  const owners = locksByComposer.get(key) ?? new Set();
  if (hold) owners.add(owner);
  else owners.delete(owner);
  if (owners.size > 0) locksByComposer.set(key, owners);
  else locksByComposer.delete(key);
  if (wasLocked !== getComposerInputLock(key)) lockListeners.notify(key);
}

export const useComposerInputLock = (storageKey: string | null): boolean =>
  useSyncExternalStore(
    (listener) =>
      storageKey === null
        ? () => {}
        : lockListeners.subscribe(storageKey, listener),
    () => getComposerInputLock(storageKey),
  );

// --- Drafts: ours to the plugin's shape and back ---

function toPluginMention(mention: PromptTextMention): ComposerMention {
  const { start: from, end: to, resource } = mention;
  const { label } = resource;
  switch (resource.kind) {
    case "plugin": {
      const { pluginId, itemId, icon = null } = resource;
      const [, provider = pluginId, id = itemId] =
        /^([^:]*):(.*)$/su.exec(itemId) ?? [];
      return { from, to, label, kind: "plugin", pluginId, provider, id, icon };
    }
    case "thread": {
      const { threadId, projectId } = resource;
      const project = projectId === undefined ? {} : { projectId };
      return { from, to, label, kind: "thread", threadId, ...project };
    }
    case "project":
      return {
        from,
        to,
        label,
        kind: "project",
        projectId: resource.projectId,
      };
    case "section":
      return {
        from,
        to,
        label,
        kind: "section",
        sectionId: resource.sectionId,
      };
    case "path": {
      const { path, source, entryKind } = resource;
      return { from, to, label, kind: "path", path, source, entryKind };
    }
    case "command": {
      const { trigger, name, source, origin, argumentHint } = resource;
      const command = { trigger, name, source, origin, argumentHint };
      return { from, to, label, kind: "command", ...command };
    }
  }
}

export function toMentionResource(
  mention: ComposerMention,
): PromptMentionResource {
  const { success, data } = promptMentionResourceSchema.safeParse(
    mention.kind === "plugin"
      ? {
          ...mention,
          icon: mention.icon ?? null,
          itemId: `${mention.provider}:${mention.id}`,
        }
      : mention,
  );
  if (success) return data;
  // The shape was checked before, so only the kinds we don't know end here.
  throw new Error(
    "Attachment mentions and $ commands are not supported in Cloudroom yet.",
  );
}

const mentionIdentity = (mention: ComposerMention): string =>
  JSON.stringify({ ...mention, from: 0, to: 0 });

type DraftSnapshot = ComposerDraftSnapshot & ComposerView["draft"];
const snapshots = new WeakMap<PromptDraftState, DraftSnapshot>();

/** Cached per draft, so plugins see the same object until something changes. */
function getSnapshot(draft: PromptDraftState): DraftSnapshot {
  const known = snapshots.get(draft);
  if (known) return known;
  const snapshot: DraftSnapshot = {
    text: draft.text,
    isEmpty: isComposerDraftEmpty(draft.text, draft.attachments.length),
    attachmentCount: draft.attachments.length,
    mentions: draft.mentions.map(toPluginMention),
    attachments: draft.attachments.map(
      ({ type, path, name, mimeType, sizeBytes }) => ({
        type,
        path,
        name,
        ...(mimeType === undefined ? {} : { mimeType }),
        // We store 0 when we don't know the size.
        ...(sizeBytes ? { sizeBytes } : {}),
      }),
    ),
  };
  snapshots.set(draft, snapshot);
  return snapshot;
}

/** Mentions and files the draft already has keep their full record, which plugins only see a part of. */
function replaceDraft(
  current: PromptDraftState,
  next: ComposerDraftReplacement,
): PromptDraftState {
  const records = new Map<string, PromptMentionResource[]>();
  for (const mention of current.mentions) {
    const identity = mentionIdentity(toPluginMention(mention));
    records.set(identity, [...(records.get(identity) ?? []), mention.resource]);
  }
  const mentions = next.mentions.map((mention) => {
    // Look-alikes take turns. The last record also serves copies.
    const alike = records.get(mentionIdentity(mention)) ?? [];
    const record = alike.length > 1 ? alike.shift() : alike[0];
    const resource = record ?? toMentionResource(mention);
    return { start: mention.from, end: mention.to, resource };
  });
  const attachments = next.attachments?.map((wanted) => {
    const file =
      current.attachments.find(({ path }) => path === wanted.path) ??
      // `projects.attachments.upload` returns a bare file name. Anything else is a path on some computer.
      (/[/\\:]/.test(wanted.path)
        ? undefined
        : uploadedPromptAttachmentSchema.safeParse(wanted).data);
    // A file with an owner is another draft's.
    if (file && !wanted.hostId && !wanted.sourceProjectId) return file;
    throw new Error(
      "Cloudroom can only add files uploaded to this project, or keep ones already in this draft.",
    );
  });
  return {
    ...current,
    text: next.text,
    mentions,
    attachments: attachments ?? current.attachments,
  };
}

// --- The handle ---

/** What a handle talks to. Refreshed in place, so handles always read live values. */
interface ComposerSource {
  host: PluginComposerHost;
  view: ComposerView;
}

type ComposerVisuals = Omit<ReturnType<typeof createVisuals>, "attach">;

function createHandle(
  pluginId: string,
  source: Readonly<ComposerSource>,
  getVisuals: () => ComposerVisuals,
): PluginComposerApi {
  const getDraft = () => getSnapshot(source.host.getCurrent());
  const focus = () => source.host.focus();
  const isAvailable = () => source.host.isOpen?.() ?? true;
  const onScreen = () => getComposerOnScreen(source.host.textEffectKey);
  /** For the older methods: plugins don't expect those to throw. */
  const write = (next: PromptDraftState) => {
    if (isAvailable()) source.host.setDraft(next);
    else
      console.warn(
        `[plugin:${pluginId}] This composer is no longer available.`,
      );
  };
  const updateText = (updater: (current: string) => string) => {
    const current = source.host.getCurrent();
    const text = updater(current.text);
    if (text === current.text) return;
    const mentions = reconcileComposerMentions(
      current.text,
      text,
      current.mentions.map((record) => ({
        from: record.start,
        to: record.end,
        record,
      })),
    ).map(({ from, to, record }) => ({ ...record, start: from, end: to }));
    write({ ...current, text, mentions });
  };
  const { replace } = createComposerDraftActions(() => ({
    getDraft,
    setDraft: (next) =>
      source.host.setDraft(replaceDraft(source.host.getCurrent(), next)),
    isAvailable,
    focus,
  }));
  const submit = async (options: ComposerSubmitOptions) => {
    if (!getVisuals().isActive()) {
      throw new Error("This composer is no longer active.");
    }
    const { host } = source;
    if (!host.submit) {
      throw new Error("This composer cannot submit programmatically.");
    }
    const { sendAt, experimental_data: data } = options;
    if (
      sendAt !== undefined &&
      !(Number.isFinite(sendAt) && sendAt > Date.now())
    ) {
      throw new Error("Pick a time in the future.");
    }
    await host.submit(options, data === undefined ? data : { pluginId, data });
  };
  const handle = {
    updateText,
    setText: (next: string) => updateText(() => next),
    clear: () => updateText(() => ""),
    replace,
    focus,
    addQuote(text: string) {
      const current = source.host.getCurrent();
      const next = appendQuoteToDraftText(current, text);
      if (next !== current) write(next);
      focus();
    },
    insertMention({ provider, id, label }: PluginComposerMention) {
      const providerId = provider.trim();
      if (providerId === "" || providerId.includes(":")) {
        console.warn(
          `[plugin:${pluginId}] useComposer().insertMention: invalid provider id "${provider}"`,
        );
        return;
      }
      const current = source.host.getCurrent();
      const { text, mentions } = current;
      const before = text === "" || /\s$/u.test(text) ? text : `${text} `;
      const shown = label.trim() || id;
      const start = before.length;
      const end = start + shown.length;
      const resource = toMentionResource({
        from: start,
        to: end,
        label: shown,
        kind: "plugin",
        pluginId,
        provider: providerId,
        id,
        icon: null,
      });
      write({
        ...current,
        text: `${before}${shown} `,
        mentions: [...mentions, { start, end, resource }],
      });
      focus();
    },
    insert(
      parts: Parameters<PluginComposerApi["insert"]>[0],
      { at = "cursor", block = false }: ComposerInsertOptions = {},
    ) {
      const value = composerInsertValue(parts, pluginId);
      if (at === "end") {
        replace((current) => appendComposerDraft(current, value, block));
        return;
      }
      if (!onScreen()?.insertAtCaret(value, block)) {
        throw new Error("This composer isn't on screen.");
      }
    },
    submit,
    /** BB's old name. */
    experimental_submit: submit,
    experimental_openPopup: (popupId: string) =>
      onScreen()?.openPopup(pluginId, popupId) ?? false,
    experimental_closePopup: () => onScreen()?.closePopup(pluginId) ?? false,
    // Cloudroom has no pickers for plugins or row status here.
    setThreadRowStatus() {},
    isSubmittingBlocked: false,
    submittingBlockedReason: null,
    selection: null,
    setTextEffect: (effect: PluginComposerTextEffect | null) =>
      getVisuals().setTextEffect(effect),
    setInputLock: (locked: boolean) => getVisuals().setInputLock(locked),
    get scope() {
      return source.host.scope;
    },
    get key() {
      return source.host.textEffectKey;
    },
    get text() {
      return getDraft().text;
    },
    get draft() {
      return getDraft();
    },
    get layout() {
      return source.view.layout === "compact" ? "compact" : "expanded";
    },
    get isRunning() {
      return source.view.run.isRunning;
    },
    get isSubmitting() {
      return source.view.run.isSubmitting;
    },
    get isEmpty() {
      return getDraft().isEmpty;
    },
    get attachmentCount() {
      return getDraft().attachmentCount;
    },
  };
  // What Cloudroom doesn't have stays missing, so plugins can test for it.
  return handle as Partial<PluginComposerApi> as PluginComposerApi;
}

const listedHandles = new WeakMap<
  ListedPluginComposer,
  Map<string, PluginComposerApi>
>();

/** One of useComposers(): stable per composer and plugin. */
export function listedComposerHandle(
  entry: ListedPluginComposer,
  pluginId: string,
): PluginComposerApi {
  const byPlugin = listedHandles.get(entry) ?? new Map();
  listedHandles.set(entry, byPlugin);
  const known = byPlugin.get(pluginId);
  if (known) return known;
  const visuals = {
    isActive: () => entry.mounted,
    setTextEffect() {},
    setInputLock() {},
  };
  const handle = createHandle(pluginId, entry, () => visuals);
  byPlugin.set(pluginId, handle);
  return handle;
}

let nextVisualsOrder = 0;

/** Text effect and input lock of one hook instance on one composer. Gone together with either of them. */
function createVisuals(
  pluginId: string,
  composerKey: string,
  scopeId: string,
  slot: PluginSlotOwnershipRegistry | null,
) {
  const owner = Symbol(`${pluginId}:${scopeId}`);
  const effectOwner = {};
  const order = nextVisualsOrder++;
  let isActive = true;

  const paint = (effect: PluginComposerTextEffect | null) =>
    setComposerTextEffect(composerKey, pluginId, effect, effectOwner, order);
  const release = () => {
    isActive = false;
    paint(null);
    holdInputLock(composerKey, owner, false);
  };
  return {
    isActive: () => isActive,
    setTextEffect(effect: PluginComposerTextEffect | null) {
      if (!isActive) return;
      // The slot releases it when the plugin's component crashes.
      if (effect !== null) slot?.register(owner, release);
      paint(effect);
    },
    setInputLock(locked: boolean) {
      if (!isActive) return;
      if (locked) slot?.register(owner, release);
      holdInputLock(composerKey, owner, locked);
    },
    attach() {
      isActive = true;
      return () => {
        release();
        slot?.unregister(owner);
      };
    },
  };
}

/** Outside a composer, a plugin talks to the draft of the open page. */
function createRouteHost({
  projectId,
  threadId,
}: RoomContext): PluginComposerHost {
  const { storageKey, subscribe, getCurrent, setDraft } =
    getPromptDraftAccessor(
      threadId === null
        ? { kind: "new-thread" }
        : { kind: "thread", projectId: projectId ?? "", threadId },
    );
  return {
    scope:
      threadId === null
        ? { kind: "new-thread", projectId }
        : { kind: "thread", threadId },
    textEffectKey: storageKey,
    getCurrent,
    subscribeDraft: subscribe,
    setDraft,
    focus: () => requestComposerFocus(storageKey),
  };
}

function createView(
  { scope }: PluginComposerHost,
  draft: PromptDraftState,
): ComposerView {
  const { text, isEmpty, attachmentCount } = getSnapshot(draft);
  return {
    scope,
    layout: "expanded",
    draft: { text, isEmpty, attachmentCount },
    run: { isRunning: false, isSubmitting: false },
  };
}

// Memos by hand: plugins put these in effect deps, and the compiler skips values passed on between hooks.
function useComposerSource(): ComposerSource {
  const { projectId, threadId } = useRoomContext();
  const routeHost = useMemo(
    () => createRouteHost({ projectId, threadId }),
    [projectId, threadId],
  );
  const host = usePluginComposerHost() ?? routeHost;
  const draft = useSyncExternalStore(host.subscribeDraft, host.getCurrent);
  const routeView = useMemo(() => createView(host, draft), [host, draft]);
  return { host, view: useOptionalPluginComposerView() ?? routeView };
}

export const useComposerView = (): ComposerView => useComposerSource().view;

export function useComposer(): PluginComposerApi {
  "use no memo"; // The handle stays the same object while what it tells changes.
  const pluginId = usePluginId();
  const slot = useContext(PluginSlotOwnershipContext);
  const { host, view } = useComposerSource();
  const { textEffectKey } = host;
  const scopeId = composerScopeIdentity(host.scope);
  const visuals = useMemo(
    () => createVisuals(pluginId, textEffectKey, scopeId, slot),
    [pluginId, textEffectKey, scopeId, slot],
  );
  useEffect(() => visuals.attach(), [visuals]);

  const latest = { host, view, visuals };
  const { source, handle } = useMemo(() => {
    const source = { ...latest };
    const handle = createHandle(pluginId, source, () => source.visuals);
    return { source, handle };
    // oxlint-disable-next-line react/exhaustive-deps -- a handle belongs to one draft, the rest is refreshed below
  }, [pluginId, textEffectKey]);
  // Not in an effect: the plugin reads the handle right after this call.
  Object.assign(source, latest);
  return handle;
}
