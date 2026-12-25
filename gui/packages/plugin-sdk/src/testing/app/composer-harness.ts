import type {
  ComposerAttachment,
  ComposerDraftSnapshot,
  ComposerMention,
  ComposerSelection,
  PluginComposerApi,
  PluginComposerMention,
  PluginComposerScope,
} from "@cloudroom/plugin-sdk";
import {
  appendComposerDraft,
  createComposerHandleBinding,
  reconcileComposerMentions,
  type ComposerHandleTarget,
} from "../../internal/composer-handle.js";
import type {
  ComposerLog,
  RenderSlotOptions,
  TestComposerStore,
} from "./types.js";

export interface TestComposerHarness {
  readonly store: TestComposerStore;
  readonly log: ComposerLog;
  readonly isActive: () => boolean;
  releaseOwnership(): void;
  setText(next: string): void;
  setScope(next: PluginComposerScope): void;
}

interface ComposerMutableState {
  scope: PluginComposerScope;
  selection: ComposerSelection | null;
  text: string;
  mentions: ComposerMention[];
  attachments: ComposerAttachment[];
  attachmentCount: number;
  readonly layout: "expanded" | "compact";
  readonly isRunning: boolean;
  readonly isSubmitting: boolean;
  readonly submittingBlockedReason: string | null | undefined;
  readonly pluginId: string;
  version: number;
  active: boolean;
  cachedDraft: { version: number; draft: ComposerDraftSnapshot } | null;
  readonly storeListeners: Set<() => void>;
  readonly submitListeners: Set<() => void>;
}

function formatComposerKey(scope: PluginComposerScope): string {
  switch (scope.kind) {
    case "thread":
      return `test-composer:thread:${scope.threadId}`;
    case "queued-message":
      return `test-composer:queued-message:${scope.threadId}:${scope.queuedMessageId}`;
    case "side-chat":
      return `test-composer:side-chat:${scope.parentThreadId}:${scope.tabId}`;
    case "new-thread":
      return `test-composer:new-thread:${scope.projectId ?? ""}`;
  }
}

function formatMentionDisplayText(mention: ComposerMention): string {
  switch (mention.kind) {
    case "thread":
      return `@thread:${mention.threadId}`;
    case "project":
      return `@project:${mention.projectId}`;
    case "section":
      return `@section:${mention.sectionId}`;
    case "command":
      return `${mention.trigger}${mention.name}`;
    case "plugin":
    case "attachment":
      return `@${mention.label}`;
    case "path": {
      const displayPath =
        mention.source === "thread-storage"
          ? `thread-storage:${mention.path}`
          : mention.path;
      const suffix =
        mention.entryKind === "directory" && !displayPath.endsWith("/")
          ? "/"
          : "";
      return `@${displayPath}${suffix}`;
    }
  }
}

function formatQuoteBlock(raw: string): string | null {
  const trimmed = raw.replace(/\r\n|\r/gu, "\n").trim();
  if (trimmed === "") return null;
  return trimmed
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

function removeLoggedMentions(
  list: PluginComposerMention[],
  target: { provider: string; id: string },
): void {
  for (let idx = list.length - 1; idx >= 0; idx -= 1) {
    const entry = list[idx];
    if (entry?.provider === target.provider && entry.id === target.id) {
      list.splice(idx, 1);
    }
  }
}

function notifyStoreListeners(state: ComposerMutableState): void {
  state.version += 1;
  for (const listener of state.storeListeners) listener();
}

function commitDraft(
  state: ComposerMutableState,
  nextText: string,
  nextMentions: ComposerMention[],
): void {
  if (nextText === state.text && nextMentions === state.mentions) return;
  state.text = nextText;
  state.mentions = nextMentions;
  notifyStoreListeners(state);
}

function commitText(state: ComposerMutableState, nextText: string): void {
  if (nextText === state.text) return;
  commitDraft(
    state,
    nextText,
    reconcileComposerMentions(state.text, nextText, state.mentions),
  );
}

function readDraftSnapshot(state: ComposerMutableState): ComposerDraftSnapshot {
  if (state.cachedDraft?.version !== state.version) {
    state.cachedDraft = {
      version: state.version,
      draft: {
        text: state.text,
        mentions: state.mentions,
        attachments: state.attachments,
      },
    };
  }
  return state.cachedDraft.draft;
}

function computeBlockedReason(state: ComposerMutableState): string | null {
  if (state.submittingBlockedReason !== undefined) {
    return state.submittingBlockedReason;
  }
  if (state.isSubmitting) return "Submitting...";
  return state.text.trim() === "" && state.attachmentCount === 0
    ? "Type a message first."
    : null;
}

function buildComposerTarget(
  state: ComposerMutableState,
  log: ComposerLog,
): ComposerHandleTarget {
  const target: ComposerHandleTarget = {
    get key() {
      return formatComposerKey(state.scope);
    },
    get scope() {
      return state.scope;
    },
    getDraft: () => readDraftSnapshot(state),
    getAttachmentCount: () => state.attachmentCount,
    getSelection: () => state.selection,
    setDraft(next) {
      if (next.attachments !== undefined) {
        state.attachments = [...next.attachments];
        state.attachmentCount = state.attachments.length;
      }
      commitDraft(state, next.text, [...next.mentions]);
    },
    addQuote(quoteText) {
      const block = formatQuoteBlock(quoteText);
      if (block === null) return;
      commitText(
        state,
        state.text === "" ? `${block}\n` : `${state.text}\n${block}\n`,
      );
      log.quotes.push(quoteText);
    },
    getEditorState() {
      const reason = computeBlockedReason(state);
      return {
        layout: state.layout,
        isRunning: state.isRunning,
        isSubmitting: state.isSubmitting,
        isSubmittingBlocked: reason !== null,
        submittingBlockedReason: reason,
        isAttaching: false,
        attachmentError: null,
      };
    },
    subscribeEditorState: () => () => {},
    insertAtCursor(value, block) {
      target.setDraft(
        appendComposerDraft(readDraftSnapshot(state), value, block),
      );
      return true;
    },
    isAvailable: () => state.active || state.scope.kind !== "queued-message",
    focus() {
      log.focusCount += 1;
    },
    async submit(submitOptions) {
      log.submits.push(submitOptions);
      commitDraft(state, "", []);
      for (const listener of state.submitListeners) listener();
    },
    async setSelection(nextSelection) {
      if (state.scope.kind === "queued-message") {
        throw new Error("This composer has no pickers to set.");
      }
      const {
        projectId: _ignoredProject,
        environment: _ignoredEnvironment,
        ...threadAllowed
      } = nextSelection;
      const accepted: ComposerSelection =
        state.scope.kind === "thread" ? threadAllowed : { ...nextSelection };
      log.selections.push(accepted);
      state.selection = { ...state.selection, ...accepted };
      notifyStoreListeners(state);
      return state.selection;
    },
  };
  return target;
}

function bindComposerHandle(
  state: ComposerMutableState,
  target: ComposerHandleTarget,
  log: ComposerLog,
): PluginComposerApi {
  const handle = createComposerHandleBinding(formatComposerKey(state.scope), {
    pluginId: state.pluginId,
    target,
    mentionText: formatMentionDisplayText,
    setTextEffect(effect) {
      if (!state.active) return;
      log.textEffect = effect;
      log.textEffectCalls.push(effect);
    },
    setInputLock(locked) {
      if (!state.active) return;
      log.inputLocked = locked;
      log.inputLockCalls.push(locked);
    },
    onSubmitted(listener) {
      state.submitListeners.add(listener);
      return () => {
        state.submitListeners.delete(listener);
      };
    },
  }).handle;

  const origInsert = handle.insertMention;
  const origRemove = handle.removeMention;
  const origExpRemove = handle.experimental_removeMention;
  Object.assign(handle, {
    insertMention(mention: PluginComposerMention) {
      origInsert(mention);
      log.mentions.push(mention);
    },
    removeMention(mention: { provider: string; id: string }) {
      origRemove(mention);
      removeLoggedMentions(log.mentions, mention);
    },
    experimental_removeMention(mention: { provider: string; id: string }) {
      origExpRemove(mention);
      removeLoggedMentions(log.mentions, mention);
    },
  });
  return handle;
}

export function createTestComposerHarness(
  options: RenderSlotOptions<never>,
  projectId: string | null,
  threadId: string | null,
): TestComposerHarness {
  const cfg = options.composer;
  const initialScope: PluginComposerScope =
    cfg?.scope ??
    (threadId !== null
      ? { kind: "thread", threadId }
      : { kind: "new-thread", projectId });
  const initialAttachments = [...(cfg?.attachments ?? [])];
  const state: ComposerMutableState = {
    scope: initialScope,
    selection:
      initialScope.kind === "queued-message"
        ? null
        : {
            ...(initialScope.kind === "new-thread" && projectId !== null
              ? { projectId }
              : {}),
            ...cfg?.selection,
          },
    text: cfg?.text ?? "",
    mentions: [...(cfg?.mentions ?? [])],
    attachments: initialAttachments,
    attachmentCount: cfg?.attachmentCount ?? initialAttachments.length,
    layout: cfg?.layout ?? "expanded",
    isRunning: cfg?.isRunning ?? false,
    isSubmitting: cfg?.isSubmitting ?? false,
    submittingBlockedReason: cfg?.submittingBlockedReason,
    pluginId: options.pluginId ?? "test-plugin",
    version: 0,
    active: true,
    cachedDraft: null,
    storeListeners: new Set(),
    submitListeners: new Set(),
  };

  let handle!: PluginComposerApi;
  const log: ComposerLog = {
    get text() {
      return state.text;
    },
    get draft() {
      return handle.draft;
    },
    get key() {
      return formatComposerKey(state.scope);
    },
    get scope() {
      return state.scope;
    },
    get selection() {
      return state.selection;
    },
    get attachmentCount() {
      return state.attachmentCount;
    },
    textEffect: null,
    textEffectCalls: [],
    inputLocked: false,
    inputLockCalls: [],
    quotes: [],
    mentions: [],
    focusCount: 0,
    submits: [],
    selections: [],
  };

  const target = buildComposerTarget(state, log);
  handle = bindComposerHandle(state, target, log);

  const store: TestComposerStore = {
    api: handle,
    apiList: [handle],
    getAttachmentCount: () => state.attachmentCount,
    getLayout: () => state.layout,
    getRun: () => ({
      isRunning: state.isRunning,
      isSubmitting: state.isSubmitting,
    }),
    getScope: () => state.scope,
    getText: () => state.text,
    getVersionSnapshot: () => state.version,
    subscribe(listener) {
      state.storeListeners.add(listener);
      return () => {
        state.storeListeners.delete(listener);
      };
    },
  };

  return {
    store,
    log,
    isActive: () => state.active,
    releaseOwnership() {
      if (!state.active) return;
      state.active = false;
      log.textEffect = null;
      log.inputLocked = false;
    },
    setText: (nextText) => commitText(state, nextText),
    setScope(nextScope) {
      state.scope = nextScope;
      notifyStoreListeners(state);
    },
  };
}
