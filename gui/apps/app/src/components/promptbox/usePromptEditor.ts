// Owns the rich-text editor: creates it, keeps it in step with the `value` prop, and moves focus and the caret.
import { listenForComposerRange } from "./editor/composer-text-range";
import type { PromptTextMention } from "@cloudroom/domain";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { Editor, type EditorOptions } from "@tiptap/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import {
  flushPromptDraftNotifies,
  hasPendingPromptDraftNotifies,
} from "@/hooks/usePromptDraftStorage";
import { useRichTextEditingPreference } from "@/lib/settings/preferences";
import { recordEditorCreate, recordSlowWork } from "@/lib/perf";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { blurPromptEditor } from "./ComposerEditorSlot";
import { removeEmptyBlockquotes } from "./editor/prompt-editor-blockquote";
import {
  refreshPromptDecorations,
  type PromptDecorationSource,
  type PromptDraftObserver,
} from "./editor/prompt-decoration-extension";
import { promptEditorExtensions } from "./editor/prompt-editor-extensions";
import {
  pillSpacer,
  promptEditorClipboardTextFromSlice,
  promptEditorContentFromValue,
  promptEditorInlineContentFromValue,
  promptEditorValueFromDoc,
  type PromptEditorValue,
} from "./editor/prompt-editor-serialization";
import { modifierSubmitShortcutAria } from "./modifier-submit-shortcut";
import { textBeforeCursor } from "./prompt-actions";
import {
  arePromptEditorValuesEqual,
  type PromptBoxAction,
} from "./prompt-box-types";
import {
  clipboardFiles,
  largeTextPasteFile,
  readPromptPaste,
  trimTrailingPromptNewlines,
} from "./prompt-paste";

const CARET_REVEAL_MARGIN_PX = 12;
// Safari re-sends the Enter that confirmed an IME word. Within this window it is not a submit.
const IME_CONFIRM_ENTER_WINDOW_MS = 500;
const KEYS_THAT_ACT_ON_THE_DRAFT = new Set([
  "Enter",
  "Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
]);

/**
 * The editor instance is created once, so its handlers cannot close over props.
 * They read the newest committed props through this ref instead.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}

/** The draft as plain text plus the ranges that are mention pills. */
export interface PromptValue {
  text: string;
  mentions: readonly PromptTextMention[];
}

/** The handle every feature edits the prompt through. */
export interface PromptDocument {
  ref: RefObject<Editor | null>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** Sends the editor's content up to the parent. */
  commit: (editor: Editor, value?: PromptEditorValue) => void;
  /** Runs an edit the parent only hears about through a later `commit`. */
  silently: (run: () => void) => void;
  /** Scrolls the caret into view on the next frame. */
  reveal: () => void;
  /** The parent's copy of the draft, for when no editor is mounted. */
  draft: () => {
    text: string;
    mentions: readonly PromptTextMention[];
    change: (text: string, mentions: PromptTextMention[]) => void;
  };
  /** The last value the editor and the parent agreed on. */
  agreed: RefObject<PromptValue | null>;
  isSilent: () => boolean;
}

export function usePromptDocument(
  text: string,
  mentions: readonly PromptTextMention[],
  onChange: (text: string, mentions: PromptTextMention[]) => void,
): PromptDocument {
  const latest = useLatest({ text, mentions, onChange });
  const ref = useRef<Editor | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const agreed = useRef<PromptValue | null>(null);
  const silent = useRef(false);
  const revealFrame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (revealFrame.current !== null) {
        cancelAnimationFrame(revealFrame.current);
        revealFrame.current = null;
      }
    },
    [],
  );

  return useMemo<PromptDocument>(() => {
    const revealNow = () => {
      const editor = ref.current;
      const container = scrollContainerRef.current;
      if (editor && !editor.isDestroyed && container)
        scrollCaretIntoView(editor, container);
    };
    return {
      ref,
      scrollContainerRef,
      agreed,
      isSilent: () => silent.current,
      commit: (editor, value = promptEditorValueFromDoc(editor.state.doc)) => {
        agreed.current = value;
        latest.current.onChange(value.text, value.mentions);
      },
      silently: (run) => {
        silent.current = true;
        try {
          run();
        } finally {
          silent.current = false;
        }
      },
      reveal: () => {
        if (typeof requestAnimationFrame !== "function") return revealNow();
        if (revealFrame.current !== null) return;
        revealFrame.current = requestAnimationFrame(() => {
          revealFrame.current = null;
          revealNow();
        });
      },
      draft: () => {
        const { text, mentions, onChange } = latest.current;
        return { text, mentions, change: onChange };
      },
    };
  }, [latest]);
}

function scrollCaretIntoView(editor: Editor, container: HTMLElement): void {
  const box = container.getBoundingClientRect();
  if (box.height <= 0) return;
  let caret: { top: number; bottom: number };
  try {
    caret = editor.view.coordsAtPos(editor.state.selection.head);
  } catch {
    return;
  }
  const above = caret.top - box.top - CARET_REVEAL_MARGIN_PX;
  const below = caret.bottom - box.bottom + CARET_REVEAL_MARGIN_PX;
  if (above < 0) {
    container.scrollTop = Math.max(0, container.scrollTop + above);
  } else if (below > 0) {
    container.scrollTop += below;
  }
}

const parkedEditors = new Map<Editor, HTMLElement | null>();

function sweepDisconnectedParkedEditors(): void {
  for (const [editor, host] of parkedEditors) {
    if (!host || !host.isConnected) {
      parkedEditors.delete(editor);
      if (!editor.isDestroyed) editor.destroy();
    }
  }
}

function editorNeedsCaretScroll(editor: Editor): boolean {
  return editor.state.doc.textContent.length > 0;
}

export function focusEditorAtEnd(editor: Editor): void {
  const { state, view } = editor;
  const end = TextSelection.atEnd(state.doc);
  const moved = !state.selection.eq(end);
  if (moved) {
    const tr = state.tr.setSelection(end);
    if (editorNeedsCaretScroll(editor)) tr.scrollIntoView();
    view.dispatch(tr);
  }
  if (moved || !view.hasFocus()) {
    view.focus();
  }
}

/** Links inside the prompt are text to edit, never somewhere to go. */
export function suppressPromptEditorAnchorActivation(event: Event): boolean {
  if (!(event.target instanceof Element) || !event.target.closest("a[href]"))
    return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}

/**
 * Typing reaches React after paint (see usePromptDraftStorage). A key that acts
 * on the draft catches React up first, so it sees every typed letter.
 */
function flushTypedDraftBefore(event: KeyboardEvent): void {
  if (!hasPendingPromptDraftNotifies()) return;
  const isShortcut = (event.metaKey || event.ctrlKey) && event.key.length === 1;
  if (isShortcut || KEYS_THAT_ACT_ON_THE_DRAFT.has(event.key)) {
    flushSync(flushPromptDraftNotifies);
  }
}

function isIPadWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const { vendor, userAgent, platform, maxTouchPoints } = navigator;
  const isIPad =
    platform === "iPad" || (platform === "MacIntel" && maxTouchPoints > 2);
  return (
    isIPad &&
    /Apple Computer/u.test(vendor) &&
    /\bAppleWebKit\//u.test(userAgent)
  );
}

export interface PromptEditorOptions {
  id: string | undefined;
  text: string;
  mentions: readonly PromptTextMention[];
  placeholder: string;
  hasModifierSubmit: boolean;
  editable: boolean;
  isPointerCoarse: boolean;
  autoFocus: boolean;
  allowSoftKeyboardAutoFocus: boolean;
  /** Changing either key moves focus: the scope key re-runs autofocus, the end key puts the caret last. */
  focusScopeKey: string | number | undefined;
  focusEndKey: string | number | undefined;
  minHeight: number;
  promptActions: readonly PromptBoxAction[] | undefined;
  /** Plugin text effects. A new object repaints them. */
  decorations: {
    sources: readonly PromptDecorationSource[];
    observers: readonly PromptDraftObserver[];
  };
  decorationScopeKey: string;
  /** Files found in a paste. Absent when the box takes no attachments. */
  onPasteFiles: ((files: File[]) => void) | undefined;
  onFocus: (() => void) | undefined;
  onBlur: () => void;
  /** Returns true when it handled the key. */
  onKeyDown: (event: KeyboardEvent, isIPadHardwareEnter: boolean) => boolean;
  /** Phones: Space in an empty box takes the suggestion. */
  onEmptySpace: (() => void) | undefined;
  onCaretMove: (editor: Editor) => void;
  onEdit: (transaction: Transaction) => void;
  /** The parent replaced the draft with a value the editor did not produce. */
  onValueReplaced: (editor: Editor) => void;
}

export function usePromptEditor(
  doc: PromptDocument,
  options: PromptEditorOptions,
) {
  const {
    text,
    mentions,
    placeholder,
    editable,
    isPointerCoarse,
    autoFocus,
    focusScopeKey,
    focusEndKey,
    minHeight,
    decorations,
    decorationScopeKey,
  } = options;
  const latest = useLatest(options);
  const [richText] = useRichTextEditingPreference();
  const [isIPad] = useState(isIPadWebKit);
  const enterKeyHint = isPointerCoarse ? "enter" : "send";
  const avoidSoftKeyboard =
    isPointerCoarse && !options.allowSoftKeyboardAutoFocus;
  const imeConfirmedAt = useRef(Number.NEGATIVE_INFINITY);
  const [imeConfirmKeys] = useState(() => new WeakSet<KeyboardEvent>());
  /** A focus-at-end request that arrived before the editor existed. */
  const wantsFocusAtEnd = useRef(false);

  const extensions = useMemo(
    () =>
      promptEditorExtensions({
        richTextEditing: richText,
        getPlaceholder: () => latest.current.placeholder,
        getDecorationSources: () => latest.current.decorations.sources,
        getDraftObservers: () => latest.current.decorations.observers,
      }),
    [latest, richText],
  );
  const keyDown = (event: KeyboardEvent, isIPadHardwareEnter: boolean) => {
    const isComposing =
      event.isComposing || event.keyCode === 229 || imeConfirmKeys.has(event);
    return isComposing
      ? false
      : latest.current.onKeyDown(event, isIPadHardwareEnter);
  };

  const editorOptions = useLatest<Partial<EditorOptions>>({
    extensions,
    editorProps: {
        attributes: {
          "data-cloudroom-composer": "",
          "aria-label": placeholder,
          "data-placeholder": placeholder,
          ...(options.hasModifierSubmit
            ? { "aria-keyshortcuts": modifierSubmitShortcutAria() }
            : {}),
          autocomplete: "off",
          class: cn(
            "min-h-full whitespace-pre-wrap break-words outline-none",
            "placeholder:select-none placeholder:text-subtle-foreground",
          ),
          enterkeyhint: enterKeyHint,
          ...(options.id ? { id: options.id } : {}),
          role: "textbox",
        },
        clipboardTextSerializer: (slice, view) =>
          promptEditorClipboardTextFromSlice(slice, view.state.schema),
        handleDOMEvents: {
          auxclick: (_view, event) =>
            suppressPromptEditorAnchorActivation(event),
          click: (_view, event) => suppressPromptEditorAnchorActivation(event),
          focus: () => {
            latest.current.onFocus?.();
            return false;
          },
          blur: () => {
            latest.current.onBlur();
            return false;
          },
          cut: () => {
            // After the cut has removed its text, a quote may be left empty.
            queueMicrotask(() => {
              const current = doc.ref.current;
              if (current && !current.isDestroyed)
                removeEmptyBlockquotes(current);
            });
            return false;
          },
          // Not a key handler: Android keyboards send no Space key.
          beforeinput: (_view, event) => {
            const { onEmptySpace } = latest.current;
            if (!onEmptySpace || event.data !== " " || !doc.ref.current?.isEmpty) return false;
            event.preventDefault();
            onEmptySpace();
            return true;
          },
          compositionend: (view, event) => {
            if (view.composing) imeConfirmedAt.current = event.timeStamp;
            return false;
          },
          // Runs before the editor's own key handling, so it covers every key path.
          keydown: (view, event) => {
            flushTypedDraftBefore(event);
            // An iPad's hardware keyboard reports a coarse pointer, where Enter
            // would otherwise mean "new line". Its real Enter key still submits.
            const isHardwareEnter =
              isIPad &&
              view.editable &&
              event.key === "Enter" &&
              (event.code === "Enter" || event.code === "NumpadEnter") &&
              !view.composing &&
              !event.isComposing &&
              event.keyCode !== 229;
            if (!isHardwareEnter) return false;
            if (
              Math.abs(event.timeStamp - imeConfirmedAt.current) <
              IME_CONFIRM_ENTER_WINDOW_MS
            ) {
              imeConfirmedAt.current = Number.NEGATIVE_INFINITY;
              imeConfirmKeys.add(event);
              return false;
            }
            return keyDown(event, true);
          },
        },
        handleClick: () => {
          if (doc.ref.current) latest.current.onCaretMove(doc.ref.current);
          return false;
        },
        handleKeyDown: (_view, event) => keyDown(event, false),
        handlePaste: (view, event, slice) => {
          const { onPasteFiles, promptActions } = latest.current;
          const files = clipboardFiles(event.clipboardData);
          const tookFiles = onPasteFiles !== undefined && files.length > 0;
          if (tookFiles) {
            event.preventDefault();
            onPasteFiles(files);
          }
          const paste = readPromptPaste({
            clipboard: event.clipboardData,
            slice,
            schema: view.state.schema,
            actions: promptActions,
          });
          if (onPasteFiles && !tookFiles) {
            const textFile = largeTextPasteFile(event.clipboardData, paste);
            if (textFile) {
              event.preventDefault();
              onPasteFiles([textFile]);
              return true;
            }
          }
          if (!paste) return tookFiles;
          event.preventDefault();
          const current = doc.ref.current;
          if (paste.value.text.length === 0 || !current) return true;

          const [onlyMention] = paste.value.mentions;
          const trailingSpace =
            paste.kind === "inline" &&
            paste.value.mentions.length === 1 &&
            onlyMention !== undefined &&
            onlyMention.start === 0 &&
            onlyMention.end === paste.value.text.length
              ? pillSpacer(view.state.doc, view.state.selection.to)
              : "";
          const pasteValue = trailingSpace
            ? { ...paste.value, text: `${paste.value.text}${trailingSpace}` }
            : paste.value;

          const content =
            paste.kind === "quote"
              ? (promptEditorContentFromValue(pasteValue, {
                  richTextMarkdown: richText,
                }).content ?? [])
              : promptEditorInlineContentFromValue(pasteValue);
          current
            .chain()
            .focus()
            .insertContent(content)
            .setMeta("uiEvent", "paste")
            .run();
          if (paste.kind === "quote" && !current.isDestroyed) {
            // A pasted quote ends in an empty line the prompt should not keep.
            doc.commit(
              current,
              trimTrailingPromptNewlines(
                promptEditorValueFromDoc(current.state.doc),
              ),
            );
          }
          return true;
        },
      },
      onCreate({ editor: created }) {
        doc.ref.current = created;
      },
      onSelectionUpdate({ editor: moved, transaction }) {
        if (transaction.docChanged) return;
        latest.current.onCaretMove(moved);
        doc.reveal();
      },
      onUpdate({ editor: edited, transaction }) {
        if (doc.isSilent()) return;
        latest.current.onEdit(transaction);
        doc.commit(edited);
        latest.current.onCaretMove(edited);
        if (transaction.getMeta("uiEvent") !== undefined) doc.reveal();
      },
    });

  // Keep the ProseMirror Editor alive while React <Activity> hides this pane
  // (its scroll container stays connected in the DOM with display: none) and
  // destroy it on true unmount or when richText extensions change.
  const [editor, setEditor] = useState<Editor | null>(null);
  const persistentRef = useRef<{
    editor: Editor;
    richText: boolean;
    createdValue: PromptValue;
  } | null>(null);
  const hostRef = useRef<HTMLElement | null>(null);
  const destroyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    sweepDisconnectedParkedEditors();
    if (destroyTimerRef.current !== null) {
      clearTimeout(destroyTimerRef.current);
      destroyTimerRef.current = null;
    }
    hostRef.current = doc.scrollContainerRef.current;
    const current = persistentRef.current;
    if (current && current.richText === richText && !current.editor.isDestroyed) {
      parkedEditors.delete(current.editor);
      doc.ref.current = current.editor;
      setEditor(current.editor);
    } else {
      if (current && !current.editor.isDestroyed) {
        parkedEditors.delete(current.editor);
        current.editor.destroy();
      }
      const createdValue: PromptValue = {
        text: latest.current.text,
        mentions: latest.current.mentions,
      };
      const editorStartedAt = performance.now();
      const next = new Editor({
        ...editorOptions.current,
        content: promptEditorContentFromValue(createdValue, {
          richTextMarkdown: richText,
        }),
      });
      recordEditorCreate(editorStartedAt);
      persistentRef.current = { editor: next, richText, createdValue };
      doc.ref.current = next;
      setEditor(next);
    }
    return () => {
      const entry = persistentRef.current;
      if (!entry || entry.editor.isDestroyed) return;
      const host = hostRef.current;
      parkedEditors.set(entry.editor, host);
      destroyTimerRef.current = setTimeout(() => {
        destroyTimerRef.current = null;
        sweepDisconnectedParkedEditors();
        if (!host || !host.isConnected) {
          parkedEditors.delete(entry.editor);
          if (!entry.editor.isDestroyed) entry.editor.destroy();
          if (persistentRef.current === entry) persistentRef.current = null;
        }
      }, 0);
    };
  }, [doc, editorOptions, latest, richText]);

  useEffect(() => editor ? listenForComposerRange(editor) : undefined, [editor]);

  useEffect(() => {
    if (editor) doc.ref.current = editor;
  }, [doc, editor]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (editor.isEditable !== editable) editor.setEditable(editable, false);
    editor.view.dom.tabIndex = editable ? 0 : -1;
    if (editable) editor.view.dom.removeAttribute("aria-readonly");
    else editor.view.dom.setAttribute("aria-readonly", "true");
  }, [editable, editor]);

  useEffect(() => {
    if (editor && !editor.isDestroyed) refreshPromptDecorations(editor);
  }, [decorationScopeKey, decorations, editor]);

  const focusAtEnd = useCallback(
    (target: Editor) => {
      focusEditorAtEnd(target);
      if (
        editorNeedsCaretScroll(target) ||
        (doc.scrollContainerRef.current?.scrollTop ?? 0) > 0
      ) {
        doc.reveal();
      }
    },
    [doc],
  );

  useLayoutEffect(() => {
    if (!wantsFocusAtEnd.current) return;
    if (isPointerCoarse) {
      wantsFocusAtEnd.current = false;
    } else if (editor) {
      wantsFocusAtEnd.current = false;
      focusAtEnd(editor);
    }
  }, [editor, focusAtEnd, isPointerCoarse]);

  // The attributes above are set once, at creation. These three follow the props.
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    if (
      dom.getAttribute("aria-label") === placeholder &&
      dom.getAttribute("data-placeholder") === placeholder &&
      dom.getAttribute("enterkeyhint") === enterKeyHint
    ) {
      return;
    }
    dom.setAttribute("aria-label", placeholder);
    dom.setAttribute("data-placeholder", placeholder);
    dom.setAttribute("enterkeyhint", enterKeyHint);
    editor.view.dispatch(editor.state.tr);
  }, [editor, enterKeyHint, placeholder]);

  // Typing reaches the parent after paint, so a re-render can still carry an
  // older `text`. Only a prop that changed may overwrite the editor.
  const appliedProps = useRef<{
    editor: Editor;
    text: string;
    mentions: readonly PromptTextMention[];
  } | null>(null);
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const applied = appliedProps.current;
    const sameEditor = applied?.editor === editor;
    if (sameEditor && applied.text === text && applied.mentions === mentions) {
      return;
    }
    appliedProps.current = { editor, text, mentions };
    const next = { text, mentions };
    if (sameEditor && arePromptEditorValuesEqual(doc.agreed.current, next))
      return;
    if (
      !sameEditor &&
      persistentRef.current?.editor === editor &&
      arePromptEditorValuesEqual(persistentRef.current.createdValue, next)
    ) {
      doc.agreed.current = next;
      if (next.text.length > 0) {
        const end = TextSelection.atEnd(editor.state.doc);
        if (!editor.state.selection.eq(end)) {
          editor.view.dispatch(editor.state.tr.setSelection(end));
        }
        latest.current.onValueReplaced(editor);
      }
      return;
    }
    const startedAt = performance.now();
    doc.silently(() => {
      // A new editor's first sync is not an edit: Undo must not bring back its stale start.
      editor
        .chain()
        .setMeta("addToHistory", sameEditor)
        .setContent(
          promptEditorContentFromValue(next, { richTextMarkdown: richText }),
        )
        .run();
      doc.agreed.current = next;
    });
    latest.current.onValueReplaced(editor);
    doc.reveal();
    recordSlowWork("composer_sync", startedAt);
  }, [doc, editor, latest, mentions, richText, text]);

  const lastFocusEndKey = useRef(focusEndKey);
  useLayoutEffect(() => {
    if (focusEndKey === undefined || focusEndKey === lastFocusEndKey.current)
      return;
    if (!isPointerCoarse && !editor) return;
    lastFocusEndKey.current = focusEndKey;
    if (!isPointerCoarse && editor) focusAtEnd(editor);
  }, [editor, focusAtEnd, focusEndKey, isPointerCoarse]);

  useLayoutEffect(() => {
    const current = doc.ref.current;
    if (
      !current ||
      current.isDestroyed ||
      (!editorNeedsCaretScroll(current) &&
        (doc.scrollContainerRef.current?.scrollTop ?? 0) === 0)
    ) {
      return;
    }
    doc.reveal();
  }, [doc, minHeight]);

  useEffect(() => {
    if (!editor) return;
    if (!autoFocus) {
      if (editor.view.dom.contains(document.activeElement))
        blurPromptEditor(editor);
      return;
    }
    if (avoidSoftKeyboard) return;
    const focusNow = () => {
      if (editor.isDestroyed) return;
      const startedAt = performance.now();
      focusAtEnd(editor);
      recordSlowWork("composer_focus", startedAt);
    };
    if (typeof window.requestAnimationFrame !== "function") {
      focusNow();
      return;
    }
    // Wait until after the thread switch paints, so view.focus() does not force a
    // synchronous style/layout pass inside the keydown animation frame.
    let postPaintTimer: number | undefined;
    const frame = window.requestAnimationFrame(() => {
      postPaintTimer = window.setTimeout(focusNow, 0);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (postPaintTimer !== undefined) window.clearTimeout(postPaintTimer);
    };
  }, [autoFocus, avoidSoftKeyboard, editor, focusAtEnd, focusScopeKey]);

  const focus = useCallback(() => {
    const current = doc.ref.current;
    if (!isPointerCoarse && current && !current.isDestroyed)
      current.commands.focus();
  }, [doc, isPointerCoarse]);

  /** Puts the caret at the end. Touch devices are left alone: focus there opens the keyboard. */
  const focusEnd = useCallback(() => {
    const current = doc.ref.current;
    const ready = current && !current.isDestroyed ? current : null;
    wantsFocusAtEnd.current = !isPointerCoarse && !ready;
    if (!isPointerCoarse && ready) focusAtEnd(ready);
  }, [doc, focusAtEnd, isPointerCoarse]);

  /** Inserts dictated or quoted text at the caret, padded with spaces where words would touch. */
  const insertText = useCallback(
    (raw: string, options?: { atEnd?: boolean }) => {
      const words = raw.replace(/\s+/g, " ").trim();
      if (words.length === 0) return;
      const current = doc.ref.current;
      if (!current) {
        const draft = doc.draft();
        const gap =
          draft.text.length === 0 || /\s$/.test(draft.text) ? "" : " ";
        draft.change(`${draft.text}${gap}${words}`, [...draft.mentions]);
        return;
      }
      if (options?.atEnd) {
        const { state, view } = current;
        view.dispatch(state.tr.setSelection(TextSelection.atEnd(state.doc)));
      }
      const { doc: content, selection } = current.state;
      const before = textBeforeCursor(current);
      const after = content.textBetween(
        selection.to,
        content.content.size,
        "\n",
        "\n",
      );
      const lead = before.length > 0 && !/\s$/.test(before) ? " " : "";
      const trail = after.length > 0 && !/^\s/.test(after) ? " " : "";
      const chain = current.chain();
      if (!isPointerCoarse) chain.focus();
      chain.insertContent(`${lead}${words}${trail}`).run();
      if (!isPointerCoarse) doc.reveal();
    },
    [doc, isPointerCoarse],
  );

  const getTextBeforeCursor = useCallback((): string | undefined => {
    const current = doc.ref.current;
    const before = (
      current ? textBeforeCursor(current) : doc.draft().text
    ).trim();
    return before.length > 0 ? before : undefined;
  }, [doc]);

  return { editor, focus, focusEnd, insertText, getTextBeforeCursor };
}
