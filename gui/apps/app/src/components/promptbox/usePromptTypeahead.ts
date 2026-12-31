// The `@` and `/` menus: which trigger is being typed, what to suggest, and how a pick lands in the editor.
import {
  commandPillDismissedRangeEnd,
  createCommandSearchIndex,
  DEFAULT_PLUGIN_MENTION_TRIGGER,
  filterCommandSuggestions,
  findActiveTrigger,
  orderCommandSuggestions,
  type ActiveTrigger,
  type PromptMentionSuggestion,
  type ProviderCommandSuggestion,
  type TypeaheadTrigger,
} from "@cloudroom/client-core";
import type { PromptMentionResource } from "@cloudroom/domain";
import {
  CLOUDROOM_COMMANDS,
  findStandaloneSlashCommands,
} from "@cloudroom/server-contract";
import type { Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/react";
import { recordFeatureUse } from "@/lib/feature-usage";
import { appToast } from "@/components/ui/app-toast";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { leaf } from "./editor/composer-text-range";
import {
  pillSpacer,
  promptCommandResourceFromSuggestion,
  promptMentionResourceFromSuggestion,
} from "./editor/prompt-editor-serialization";
import {
  typeaheadSuggestionKey,
  type ComposerCommandMenuState,
  type ComposerCommandSuggestion,
  type ComposerTypeaheadMenuState,
  type ModelShortcutCommandSuggestion,
  type TypeaheadSuggestion,
} from "./mentions/typeahead-types";
import { isExperimentLabel, isSkillMention } from "./mentions/prompt-mention-display";
import {
  isPromptActionAtCursor,
  promptActionCommand,
  promptActionCommandMention,
  promptActionInsertionRange,
  triggersForPromptAction,
} from "./prompt-actions";
import type {
  ControlledTypeaheadConfig,
  PromptBoxAction,
  PromptBoxProps,
} from "./prompt-box-types";
import type { PromptDocument } from "./usePromptEditor";

/** A trigger the user closed. Its menu stays shut until the caret leaves this range and returns. */
interface Dismissal {
  start: number;
  end: number;
  caretLeft: boolean;
}

interface PillInsert {
  editor: Editor;
  range: { from: number; to: number };
  /** Null inserts `serializedText` as plain typed text. */
  resource: PromptMentionResource | null;
  serializedText: string;
  trailingText: string;
  dismissal: Dismissal | null;
  clearQuery: () => void;
}

export type CommandSources = Pick<
  PromptBoxProps,
  "reasoning" | "fastMode" | "modelShortcuts" | "locationCommands"
>;

const DEFAULT_MENTION_TRIGGERS = [DEFAULT_PLUGIN_MENTION_TRIGGER] as const;
/** Any skill's `/name`, alone or right before punctuation. */
const SKILL_NAME = /(?<!\S)\/([\w-]+(?::[\w-]+)*)(?=[.,:;!?)]*(?!\S))/g;

function listOwnCommands(
  query: string,
  {
    reasoning,
    fastMode,
    locationCommands,
  }: Pick<CommandSources, "reasoning" | "fastMode" | "locationCommands">,
): ComposerCommandSuggestion[] {
  const needle = query.trim().toLowerCase();
  const matches = (...words: string[]) =>
    needle.length === 0 || words.join(" ").toLowerCase().includes(needle);

  const own: ComposerCommandSuggestion[] = [];
  for (const { name, description } of locationCommands ?? []) {
    if (matches(name, description)) {
      own.push({ kind: "location", name, description });
    }
  }
  if (fastMode && matches("fast", fastMode.label)) {
    const description = `Turn ${fastMode.enabled ? "off" : "on"} ${fastMode.label} mode`;
    own.push({ kind: "fast-mode", name: "fast", description });
  }
  if (fastMode?.ultra && matches("ultrafast", "Ultra Fast")) {
    const description = `Turn ${fastMode.ultra.enabled ? "off" : "on"} Ultra Fast mode`;
    own.push({ kind: "fast-mode", name: "ultrafast", description });
  }
  for (const { value, label } of reasoning?.options ?? []) {
    if (matches(value, label)) {
      own.push({
        kind: "reasoning",
        name: value,
        description: `${label} reasoning`,
      });
    }
  }
  return own;
}

interface PendingModelPick {
  submit?: () => void;
}

export function usePromptTypeahead({
  editor: api,
  typeahead: { mention, command },
  promptActions,
  hidden,
  scopeKey,
  telemetryExecution = "local",
  ...commandSources
}: CommandSources & {
  editor: PromptDocument;
  scopeKey: string;
  typeahead: ControlledTypeaheadConfig;
  promptActions: readonly PromptBoxAction[] | undefined;
  /** Voice input covers the editor, so no menu shows. */
  hidden: boolean;
  telemetryExecution?: import("@/lib/feature-usage").FeatureUsageExecution;
}) {
  const [active, setActive] = useState<ActiveTrigger | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const pendingPick = useRef<PendingModelPick | null>(null);
  const offeredShortcut = useRef<{
    from: number;
    query: string;
    name: string;
  } | null>(null);
  useLayoutEffect(
    () => () => {
      pendingPick.current = null;
      offeredShortcut.current = null;
    },
    [scopeKey],
  );
  // Caret bookkeeping that must not re-render the menu on plain typing.
  const track = useRef({
    dismissal: null as Dismissal | null,
    /** True from a pill's insert until the editor has focus again. */
    restoringPill: false,
    /** Identity of the trigger the selection belongs to. */
    key: "",
    /** The last trigger `sync` showed. Other paths only ever clear the state. */
    shown: null as ActiveTrigger | null,
    refocusFrame: null as number | null,
  });
  useEffect(
    () => () => {
      if (track.current.refocusFrame !== null) {
        cancelAnimationFrame(track.current.refocusFrame);
      }
    },
    [track],
  );

  const { reasoning, fastMode, modelShortcuts, locationCommands } =
    commandSources;
  const guardSubmit = (submit: () => void) => {
    if (pendingPick.current) {
      pendingPick.current.submit = submit;
      return true;
    }
    if (
      active &&
      offeredShortcut.current &&
      !modelShortcuts?.some(({ name }) => name === offeredShortcut.current?.name)
    ) {
      appToast.error(
        "This model shortcut is no longer available. Edit the draft or wait until the thread is ready.",
      );
      return true;
    }
    return false;
  };
  const mentionChars = mention.triggers ?? DEFAULT_MENTION_TRIGGERS;
  const hasOwnCommands = Boolean(
    reasoning?.options.length ||
      fastMode ||
      modelShortcuts?.length ||
      locationCommands?.length,
  );
  const commandChar = command.trigger ?? (hasOwnCommands ? "/" : null);
  const triggers = useMemo<TypeaheadTrigger[]>(
    () => [
      ...mentionChars.map((char) => ({ char, kind: "mention" as const })),
      ...(commandChar === null
        ? []
        : [{ char: commandChar, kind: "command" as const }]),
    ],
    [commandChar, mentionChars],
  );

  /** Tells the source which query to search for. Null clears a kind's results. */
  const announce = (trigger: ActiveTrigger | null) => {
    const typed = trigger?.kind === "mention" ? trigger : null;
    mention.onQueryChange(typed?.query ?? null, typed?.char ?? null);
    command.onQueryChange(trigger?.kind === "command" ? trigger.query : null);
  };

  /** Re-reads the caret and opens, updates, or closes the menu to match. */
  const sync = (editor: Editor) => {
    const caret = editor.state.selection.from;
    const detected = findActiveTrigger(editor, triggers);
    const restoringPill =
      track.current.restoringPill && track.current.dismissal !== null;
    if (track.current.dismissal && !restoringPill) {
      let dismissal = track.current.dismissal;
      if (!dismissal.caretLeft && detected?.from === dismissal.start) {
        dismissal = { ...dismissal, end: Math.max(dismissal.end, caret) };
      }
      const inside = caret >= dismissal.start && caret <= dismissal.end;
      track.current.dismissal = !inside
        ? { ...dismissal, caretLeft: true }
        : dismissal.caretLeft
          ? null
          : dismissal;
    }
    const dismissal = track.current.dismissal;
    const staysShut =
      dismissal !== null &&
      !dismissal.caretLeft &&
      (restoringPill || (caret >= dismissal.start && caret <= dismissal.end));
    const next = staysShut ? null : detected;

    const key = next
      ? `${next.kind}:${next.from}:${next.to}:${next.query}`
      : "";
    if (key !== track.current.key) {
      track.current.key = key;
      setSelectedKey(null);
    }
    // Plain typing (no menu before, none now) must not set state.
    if (next === null && track.current.shown === null) return;
    track.current.shown = next;
    setActive(next);
    announce(next);
  };

  /** Turns the skills an inserted snippet names into the tags a menu pick makes. */
  const tagSnippetSkills = (snippet: Transaction) => {
    const editor = api.ref.current;
    if (!editor) return;
    const { tr } = editor.state;
    snippet.mapping.maps[0]?.forEach((_oldFrom, _oldTo, from, to) => {
      const $from = tr.doc.resolve(from);
      const { parent } = $from;
      const text = parent.textBetween(0, parent.content.size, "", leaf);
      const named = findStandaloneSlashCommands(text, SKILL_NAME);
      // Last one first, so the positions before it stay right.
      for (const { name, start, end } of named.reverse()) {
        const tagFrom = $from.start() + start;
        const tagTo = $from.start() + end;
        if (tagFrom < from || tagTo > to) continue;
        const resource = (command.catalog ?? command.suggestions)
          .filter((item) => item.name === name)
          .map((suggestion) =>
            promptCommandResourceFromSuggestion({ suggestion, trigger: "/" }),
          )
          .find(isSkillMention);
        if (!resource) continue;
        const attrs = { resource, serializedText: `/${name}` };
        tr.replaceWith(tagFrom, tagTo, editor.schema.node("mention", attrs));
      }
    });
    if (!tr.docChanged) return;
    api.silently(() => editor.view.dispatch(tr.setMeta("snippet", true)));
  };

  /** Keep a dismissed trigger's range attached to its text as the surrounding draft changes. */
  const trackEdit = (transaction: Transaction) => {
    if (transaction.getMeta("snippet")) tagSnippetSkills(transaction);
    const dismissal = track.current.dismissal;
    if (!dismissal || !transaction.docChanged || track.current.restoringPill) {
      return;
    }
    const start = transaction.mapping.mapResult(dismissal.start, 1);
    track.current.dismissal = start.deleted
      ? null
      : {
          ...dismissal,
          start: start.pos,
          end: transaction.mapping.map(dismissal.end, -1),
        };
  };

  const close = () => {
    track.current.key = "";
    track.current.shown = null;
    setActive(null);
    announce(null);
  };
  const closeOnBlur = () => {
    if (track.current.dismissal) {
      track.current.dismissal = { ...track.current.dismissal, caretLeft: true };
    }
    close();
  };
  const dismiss = () => {
    if (active) {
      track.current.dismissal = {
        start: active.from,
        end: active.to,
        caretLeft: false,
      };
    }
    close();
  };
  /**
   * Keeps the menu shut for a trigger the user did not just type, such as the
   * `@file` a recalled prompt ends in. It reopens like any dismissed trigger:
   * once the caret leaves it and comes back.
   */
  const closeAt = (editor: Editor) => {
    const typed = findActiveTrigger(editor, triggers);
    if (typed) {
      track.current.dismissal = {
        start: typed.from,
        end: typed.to,
        caretLeft: false,
      };
    }
    close();
  };
  /** The parent replaced the draft, so nothing remembered about the old text holds. */
  const forget = () => {
    pendingPick.current = null;
    offeredShortcut.current = null;
    track.current.dismissal = null;
    track.current.key = "";
  };

  /** Reports the edit, then returns focus to the editor on the next frame. */
  const settle = (editor: Editor) => {
    api.commit(editor);
    requestAnimationFrame(() => {
      const current = api.ref.current;
      if (current && !current.isDestroyed) {
        current.commands.focus();
        sync(current);
        api.reveal();
      }
      track.current.restoringPill = false;
    });
  };

  const insertPill = (pill: PillInsert) => {
    track.current.key = "";
    track.current.shown = null;
    track.current.dismissal = pill.dismissal;
    track.current.restoringPill = true;
    setActive(null);
    setSelectedKey(null);
    pill.clearQuery();
    api.silently(() =>
      pill.editor
        .chain()
        .focus()
        .deleteRange(pill.range)
        .insertContent([
          pill.resource === null
            ? { type: "text", text: pill.serializedText }
            : {
                type: "mention",
                attrs: {
                  resource: pill.resource,
                  serializedText: pill.serializedText,
                },
              },
          ...(pill.trailingText
            ? [{ type: "text", text: pill.trailingText }]
            : []),
        ])
        .run(),
    );
    settle(pill.editor);
  };

  const applyMention = (item: PromptMentionSuggestion) => {
    const editor = api.ref.current;
    if (!editor || active?.kind !== "mention") return;
    const replacement = item.replacement.trim();
    insertPill({
      editor,
      range: { from: active.from, to: active.to },
      resource: promptMentionResourceFromSuggestion(item),
      serializedText: replacement.startsWith(active.char)
        ? replacement
        : `${active.char}${replacement}`,
      trailingText: pillSpacer(editor.state.doc, active.to),
      dismissal: { start: active.from, end: active.from + 2, caretLeft: false },
      clearQuery: () => mention.onQueryChange(null, null),
    });
  };

  const applyCommand = (item: ProviderCommandSuggestion) => {
    const editor = api.ref.current;
    if (!editor || active === null || active.char !== "/") return;
    const trailingText = pillSpacer(editor.state.doc, active.to);
    const resource = item.insertAsText
      ? null
      : promptCommandResourceFromSuggestion({
          suggestion: item,
          trigger: active.char,
        });
    insertPill({
      editor,
      range: { from: active.from, to: active.to },
      resource,
      serializedText: `${active.char}${item.name}`,
      trailingText,
      dismissal: {
        start: active.from,
        end: commandPillDismissedRangeEnd({
          triggerPosition: active.from,
          trailingText,
        }),
        caretLeft: false,
      },
      clearQuery: () => command.onQueryChange(null),
    });
    // An experiment always runs in Cloud, so a new thread's row says so.
    if (resource && isExperimentLabel(resource)) {
      locationCommands?.find(({ name }) => name === "cloud")?.onSelect();
    }
  };

  // Our own commands change a setting instead of inserting text, so they only
  // remove what was typed.
  const runOwnCommand = (run: (() => void) | undefined) => {
    const editor = api.ref.current;
    if (!run || !editor?.isEditable || active?.kind !== "command") return;
    editor
      .chain()
      .focus()
      .deleteRange({ from: active.from, to: active.to })
      .run();
    run();
    api.reveal();
  };

  const apply = (item: TypeaheadSuggestion) => {
    switch (item.kind) {
      case "location":
        recordFeatureUse("slash_location", telemetryExecution);
        return runOwnCommand(
          locationCommands?.find(({ name }) => name === item.name)?.onSelect,
        );
      case "fast-mode":
        recordFeatureUse("slash_fast", telemetryExecution);
        return runOwnCommand(
          item.name === "ultrafast"
            ? fastMode?.ultra?.onToggle
            : fastMode?.onToggle,
        );
      case "model-shortcut": {
        const shortcut = modelShortcuts?.find(({ name }) => name === item.name);
        if (!shortcut || pendingPick.current) return;
        recordFeatureUse("slash_model", telemetryExecution);
        // Remove the typed text first, like every other own command. Enter waits for the switch.
        return runOwnCommand(() => {
          const saved = shortcut.onSelect();
          if (!saved) return;
          const pick: PendingModelPick = {};
          pendingPick.current = pick;
          void saved.then(
            () => {
              if (pendingPick.current !== pick) return;
              pendingPick.current = null;
              pick.submit?.();
            },
            () => {
              if (pendingPick.current === pick) pendingPick.current = null;
            },
          );
        });
      }
      case "reasoning":
        recordFeatureUse("slash_reasoning", telemetryExecution);
        return runOwnCommand(
          reasoning?.options.some(({ value }) => value === item.name)
            ? () => reasoning.onChange(item.name)
            : undefined,
        );
      case "command":
        recordFeatureUse("slash_skill", telemetryExecution);
        return applyCommand(item);
      default:
        recordFeatureUse(
          item.kind === "thread"
            ? "mention_thread"
            : item.kind === "plugin"
              ? item.pluginId === "snippets"
                ? "snippet"
                : "mention_plugin"
              : "mention_file",
          telemetryExecution,
        );
        return applyMention(item);
    }
  };

  const refocus = (editor: Editor) => {
    const run = () => {
      track.current.refocusFrame = null;
      if (editor.isDestroyed) return;
      editor.commands.focus();
      sync(editor);
      api.reveal();
    };
    if (typeof requestAnimationFrame !== "function") return run();
    if (track.current.refocusFrame !== null) {
      cancelAnimationFrame(track.current.refocusFrame);
    }
    track.current.refocusFrame = requestAnimationFrame(run);
  };

  /** A plus-menu pick: puts the action's text or command pill at the caret. */
  const insertAction = (action: PromptBoxAction) => {
    if (action.text.length === 0) return;
    const actionCommand = promptActionCommand(action);
    const editor = api.ref.current;
    if (!editor || editor.isDestroyed) {
      const { text, mentions, change } = api.draft();
      if (text.endsWith(action.text)) return;
      if (actionCommand) {
        const { serializedText, trailingText } = actionCommand;
        change(`${text}${serializedText}${trailingText}`, [
          ...mentions,
          promptActionCommandMention(actionCommand, text.length),
        ]);
      } else {
        change(`${text}${action.text}`, [...mentions]);
      }
      return;
    }

    if (isPromptActionAtCursor(editor, action)) return refocus(editor);
    const range = promptActionInsertionRange({
      editor,
      action,
      actions: promptActions ?? [],
      triggers: triggersForPromptAction(triggers, actionCommand),
    });
    if (!range) return refocus(editor);

    if (actionCommand) {
      return insertPill({
        editor,
        range,
        resource: promptCommandResourceFromSuggestion({
          suggestion: actionCommand.suggestion,
          trigger: actionCommand.trigger,
        }),
        serializedText: actionCommand.serializedText,
        trailingText: actionCommand.trailingText,
        dismissal: null,
        clearQuery: () => command.onQueryChange(null),
      });
    }
    forget();
    setSelectedKey(null);
    editor.chain().focus().deleteRange(range).insertContent(action.text).run();
    settle(editor);
  };

  const kind = active?.kind ?? null;
  const commandQuery = active?.kind === "command" ? active.query : "";
  // A harness reads its own command (`/swarm`) only at the very start of a message.
  const commandStartsMessage =
    active?.kind === "command" &&
    (api.ref.current?.state.doc.textBetween(0, active.from, "\n", "x").trim() ??
      "") === "";

  const shortcutEntries = useMemo(() => {
    const bySkill = new Map<
      ProviderCommandSuggestion,
      ModelShortcutCommandSuggestion
    >();
    for (const { name, description, icon } of modelShortcuts ?? []) {
      bySkill.set(
        {
          kind: "command",
          name,
          source: "skill",
          origin: "user",
          description,
          argumentHint: null,
        },
        { kind: "model-shortcut", name, description, icon },
      );
    }
    return { skills: [...bySkill.keys()], bySkill };
  }, [modelShortcuts]);

  // Single-pass index built once per catalog/shortcut change when live catalog is provided.
  const catalogSearchIndex = useMemo(
    () =>
      command.catalog !== undefined
        ? createCommandSearchIndex([...command.catalog, ...shortcutEntries.skills])
        : null,
    [command.catalog, shortcutEntries.skills],
  );

  const commands = useMemo<{
    all: ComposerCommandSuggestion[];
    hasOwn: boolean;
  }>(() => {
    if (kind !== "command") {
      return { all: [], hasOwn: false };
    }
    const own = listOwnCommands(commandQuery, {
      reasoning,
      fastMode,
      locationCommands,
    });
    const placed = (skill: ProviderCommandSuggestion) =>
      commandStartsMessage || skill.harness === undefined;
    if (catalogSearchIndex !== null) {
      const ranked = catalogSearchIndex.search(commandQuery).filter(placed);
      let hasShortcut = false;
      const mapped = ranked.map((skill) => {
        const shortcut = shortcutEntries.bySkill.get(skill);
        if (shortcut !== undefined) {
          hasShortcut = true;
          return shortcut;
        }
        return skill;
      });
      return {
        all: [...own, ...mapped],
        hasOwn: own.length > 0 || hasShortcut,
      };
    }
    const shortcutSkills = filterCommandSuggestions(
      shortcutEntries.skills,
      commandQuery,
    );
    const ranked = orderCommandSuggestions(
      [...command.suggestions, ...shortcutSkills],
      commandQuery,
    ).filter(placed);
    return {
      all: [
        ...own,
        ...ranked.map((skill) => shortcutEntries.bySkill.get(skill) ?? skill),
      ],
      hasOwn: own.length > 0 || shortcutSkills.length > 0,
    };
  }, [
    catalogSearchIndex,
    command.suggestions,
    commandQuery,
    commandStartsMessage,
    fastMode,
    kind,
    locationCommands,
    reasoning,
    shortcutEntries.bySkill,
    shortcutEntries.skills,
  ]);

  const suggestions: readonly TypeaheadSuggestion[] =
    kind === "command"
      ? commands.all
      : kind === "mention"
        ? mention.results.suggestions
        : [];
  const selectedAt =
    selectedKey === null
      ? -1
      : suggestions.findIndex(
          (item) => typeaheadSuggestionKey(item) === selectedKey,
        );
  const selectedIndex = Math.max(0, selectedAt);
  const highlighted = suggestions[selectedIndex];
  // If the row disappears between typing and Enter, keep the draft and avoid activating the skill below it.
  useLayoutEffect(() => {
    if (active?.kind === "command" && highlighted?.kind === "model-shortcut") {
      offeredShortcut.current = {
        from: active.from,
        query: active.query,
        name: highlighted.name,
      };
    } else if (
      selectedKey ||
      offeredShortcut.current?.query !== active?.query ||
      offeredShortcut.current?.from !== active?.from
    ) {
      offeredShortcut.current = null;
    }
  }, [active, highlighted, selectedKey]);
  const select = (index: number) => {
    const item = suggestions[index];
    if (item) setSelectedKey(typeaheadSuggestionKey(item));
  };

  // The picked row left the list, so the first row is picked again.
  useEffect(() => {
    if (selectedKey !== null && selectedAt === -1) setSelectedKey(null);
  }, [selectedAt, selectedKey]);

  const mentionQuery = active?.kind === "mention" ? active.query.trim() : "";
  const showCommandFallback =
    command.catalog !== undefined
      ? commands.all.length === 0
      : !commands.hasOwn;
  const commandState: ComposerCommandMenuState =
    showCommandFallback && command.isLoading
      ? { kind: "loading" }
      : showCommandFallback && command.isError
        ? { kind: "error" }
        : { kind: "results", suggestions: commands.all };
  const menuState: ComposerTypeaheadMenuState =
    kind === "command"
      ? { trigger: "command", state: commandState }
      : {
          trigger: "mention",
          state:
            mentionQuery.length === 0
              ? { kind: "hint" }
              : mention.isLoading
                ? { kind: "loading" }
                : mention.isError
                  ? { kind: "error" }
                  : { kind: "results", results: mention.results },
        };

  // A `/` with nothing to offer is just a typed slash, and a plugin's own
  // trigger shows no hint until something follows it.
  const isPlainSlash =
    kind === "command" &&
    !command.isLoading &&
    !command.isError &&
    commands.all.length === 0;
  const isBarePluginTrigger =
    active?.kind === "mention" &&
    active.char !== DEFAULT_PLUGIN_MENTION_TRIGGER &&
    mentionQuery.length === 0;

  return {
    guardSubmit,
    isOpen: !hidden && active !== null && !isPlainSlash && !isBarePluginTrigger,
    menuState,
    suggestions,
    selectedIndex,
    sync,
    trackEdit,
    closeOnBlur,
    closeAt,
    forget,
    dismiss,
    apply,
    insertAction,
    selectNext: () => select((selectedIndex + 1) % suggestions.length),
    selectPrevious: () =>
      select((selectedIndex + suggestions.length - 1) % suggestions.length),
    /** Applies the highlighted row and returns it. */
    applySelected: () => {
      const item = suggestions[selectedIndex] ?? suggestions[0];
      if (item) apply(item);
      return item;
    },
    /** A space after the full name of a Cloudroom command (`/swarm`) picks the menu's row for it: ours, or the user's own. */
    pickTyped: () => {
      if (
        active?.kind !== "command" ||
        !CLOUDROOM_COMMANDS.some(({ name }) => name === commandQuery)
      ) {
        return false;
      }
      const editor = api.ref.current;
      if (editor) {
        const { $from } = editor.state.selection;
        for (let depth = $from.depth; depth > 0; depth -= 1) {
          if ($from.node(depth).type.name === "blockquote") return false;
        }
        if (editor.isActive("code")) return false;
        const blocks: string[] = [];
        editor.state.doc.forEach((node, offset) => {
          if (offset >= active.to) return;
          blocks.push(
            node.type.name === "blockquote"
              ? ""
              : editor.state.doc.textBetween(
                  offset,
                  Math.min(offset + node.nodeSize, active.to),
                  "\n",
                  (leaf) => (leaf.type.name === "hardBreak" ? "\n" : " "),
                ),
          );
        });
        const before = blocks.join("\n");
        const match = findStandaloneSlashCommands(before).at(-1);
        if (
          !match ||
          match.name !== commandQuery ||
          match.end !== before.length
        ) {
          return false;
        }
      }
      const item = commands.all.find(
        (row) => row.kind === "command" && row.name === commandQuery,
      );
      if (item) apply(item);
      return item !== undefined;
    },
  };
}

export type PromptTypeahead = ReturnType<typeof usePromptTypeahead>;

/**
 * Stable handle PromptBoxInternal uses to talk to the isolated typeahead island
 * without owning menu state or re-rendering on keystrokes / arrow navigation.
 */
export interface TypeaheadBridge {
  readonly isOpen: boolean;
  readonly suggestions: readonly TypeaheadSuggestion[];
  guardSubmit: (submit: () => void) => boolean;
  sync: (editor: Editor) => void;
  trackEdit: (transaction: Transaction) => void;
  closeOnBlur: () => void;
  closeAt: (editor: Editor) => void;
  forget: () => void;
  dismiss: () => void;
  insertAction: (action: PromptBoxAction) => void;
  selectNext: () => void;
  selectPrevious: () => void;
  applySelected: () => TypeaheadSuggestion | undefined;
  pickTyped: () => boolean;
  onEditorFocus: () => void;
  /** @internal Connects the mounted island's latest handlers. */
  connect: (handlers: TypeaheadBridgeTarget | null) => void;
}

export interface TypeaheadBridgeTarget {
  typeahead: PromptTypeahead;
  onEditorFocus?: () => void;
}

export function createTypeaheadBridge(): TypeaheadBridge {
  let target: TypeaheadBridgeTarget | null = null;
  let focusedBeforeConnect = false;
  return {
    get isOpen() {
      return target?.typeahead.isOpen ?? false;
    },
    get suggestions() {
      return target?.typeahead.suggestions ?? [];
    },
    guardSubmit: (submit) => target?.typeahead.guardSubmit(submit) ?? false,
    sync: (editor) => target?.typeahead.sync(editor),
    trackEdit: (transaction) => target?.typeahead.trackEdit(transaction),
    closeOnBlur: () => target?.typeahead.closeOnBlur(),
    closeAt: (editor) => target?.typeahead.closeAt(editor),
    forget: () => target?.typeahead.forget(),
    dismiss: () => target?.typeahead.dismiss(),
    insertAction: (action) => target?.typeahead.insertAction(action),
    selectNext: () => target?.typeahead.selectNext(),
    selectPrevious: () => target?.typeahead.selectPrevious(),
    applySelected: () => target?.typeahead.applySelected(),
    pickTyped: () => target?.typeahead.pickTyped() ?? false,
    onEditorFocus: () => {
      if (target?.onEditorFocus) {
        target.onEditorFocus();
      } else {
        focusedBeforeConnect = true;
      }
    },
    connect: (next) => {
      target = next;
      if (focusedBeforeConnect && next?.onEditorFocus) {
        focusedBeforeConnect = false;
        next.onEditorFocus();
      }
    },
  };
}
