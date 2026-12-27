import { Node, mergeAttributes } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { PromptMentionPillNodeView } from "./PromptMentionPillNodeView";
import { parsePromptEditorMentionAttrs } from "./prompt-editor-serialization";
import {
  PROMPT_MENTION_PILL_CLASS,
  promptMentionDisplayLabel,
  promptMentionTooltipLabel,
} from "@/components/promptbox/mentions/prompt-mention-display";
import {
  parsePromptMentionClipboardElement,
  promptMentionClipboardDataAttributes,
} from "@/components/promptbox/mentions/prompt-mention-clipboard";

interface MentionRenderArgs {
  node: Pick<ProseMirrorNode, "attrs">;
}

type ParsedMentionAttrs = ReturnType<typeof parsePromptEditorMentionAttrs>;

const MENTION_CLIPBOARD_TAGS = ["span", "a", "button"] as const;

function renderMentionText({ node }: MentionRenderArgs): string {
  const attrs = parsePromptEditorMentionAttrs(node.attrs);
  return attrs?.serializedText ?? "";
}

function renderMentionLabel(attrs: ParsedMentionAttrs): string {
  return attrs ? promptMentionDisplayLabel(attrs.resource) : "@mention";
}

function renderMentionTitle(attrs: ParsedMentionAttrs): string {
  return attrs ? promptMentionTooltipLabel(attrs.resource) : "@mention";
}

function parseMentionHtmlElement(element: HTMLElement) {
  const parsed = parsePromptMentionClipboardElement({ element });
  if (!parsed) {
    return false as const;
  }
  return {
    resource: parsed.resource,
    serializedText: parsed.serializedText,
  };
}

export const PromptMentionExtension = Node.create({
  name: "mention",
  priority: 101,
  group: "inline",
  inline: true,
  selectable: false,
  atom: true,
  addAttributes() {
    return {
      resource: {
        default: null,
        rendered: false,
        parseHTML: () => null,
      },
      serializedText: {
        default: null,
        rendered: false,
        parseHTML: () => null,
      },
    };
  },
  parseHTML() {
    return MENTION_CLIPBOARD_TAGS.map((tag) => ({
      tag: `${tag}[data-prompt-mention="true"]`,
      getAttrs: parseMentionHtmlElement,
    }));
  },
  renderHTML({ node, HTMLAttributes }) {
    const attrs = parsePromptEditorMentionAttrs(node.attrs);
    const clipboardAttributes = attrs
      ? promptMentionClipboardDataAttributes(attrs)
      : { "data-prompt-mention": "true" };
    return [
      "span",
      mergeAttributes({ "data-type": this.name }, HTMLAttributes, {
        class: PROMPT_MENTION_PILL_CLASS,
        ...clipboardAttributes,
        title: renderMentionTitle(attrs),
      }),
      renderMentionLabel(attrs),
    ];
  },
  renderText: renderMentionText,
  addNodeView() {
    return ReactNodeViewRenderer(PromptMentionPillNodeView);
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        if (!this.editor.isEditable) {
          return false;
        }
        const { selection } = this.editor.state;
        if (!selection.empty) {
          return false;
        }
        const { $from } = selection;
        const before = $from.nodeBefore;
        if (!before || before.type.name !== this.name) {
          return false;
        }
        return this.editor.commands.deleteRange({
          from: $from.pos - before.nodeSize,
          to: $from.pos,
        });
      },
    };
  },
  addProseMirrorPlugins() {
    const mentionName = this.name;
    return [
      new Plugin({
        props: {
          decorations(state) {
            const { selection } = state;
            const decorations: Decoration[] = [];
            if (!selection.empty) {
              state.doc.nodesBetween(
                selection.from,
                selection.to,
                (node, pos) => {
                  if (
                    node.type.name === mentionName &&
                    pos >= selection.from &&
                    pos + node.nodeSize <= selection.to
                  ) {
                    // A class on the node's own DOM, not a prop: TipTap does
                    // not re-render a node view when only decorations change.
                    decorations.push(
                      Decoration.node(pos, pos + node.nodeSize, {
                        class: "prompt-mention-selected",
                      }),
                    );
                  }
                },
              );
            }

            return decorations.length > 0
              ? DecorationSet.create(state.doc, decorations)
              : null;
          },
        },
      }),
    ];
  },
});
