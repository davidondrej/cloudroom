import { useEffect, useRef } from "react";
import { Editor } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import Placeholder from "@tiptap/extension-placeholder";
import { Table } from "@tiptap/extension-table";
import { TableCell } from "@tiptap/extension-table";
import { TableHeader } from "@tiptap/extension-table";
import { TableRow } from "@tiptap/extension-table";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "./markdown.js";

interface MarkdownStorage {
  markdown?: { getMarkdown(): string };
}

export function TasksMarkdownEditor({
  value,
  placeholder = "Write a description in Markdown…",
  onChange,
  onUploadFile,
  minHeightClass = "min-h-32",
}: {
  value: string;
  placeholder?: string;
  onChange: (markdown: string) => void;
  onUploadFile?: (file: File) => Promise<string | null>;
  minHeightClass?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const lastEmitted = useRef(value);
  const onChangeRef = useRef(onChange);
  const onUploadRef = useRef(onUploadFile);
  onChangeRef.current = onChange;
  onUploadRef.current = onUploadFile;

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;

    const editor = new Editor({
      element: el,
      content: value,
      extensions: [
        StarterKit,
        Placeholder.configure({ placeholder }),
        Image.configure({ inline: false, HTMLAttributes: { "data-streamer-mode-hide": "Picture" } }),
        Table.configure({ resizable: false }),
        TableRow,
        TableHeader,
        TableCell,
        Markdown.configure({ html: false, tightLists: true }),
      ],
      editorProps: {
        attributes: {
          class: `prose prose-sm dark:prose-invert max-w-none focus:outline-none px-3 py-2 text-sm ${minHeightClass}`,
        },
        handleDrop(_view, event) {
          const files = Array.from(event.dataTransfer?.files ?? []);
          if (!files.length || !onUploadRef.current) return false;
          event.preventDefault();
          for (const file of files) {
            void onUploadRef.current(file).then((url) => {
              if (url && file.type.startsWith("image/")) {
                editor.chain().focus().setImage({ src: url, alt: file.name }).run();
              }
            });
          }
          return true;
        },
        handlePaste(_view, event) {
          const files = Array.from(event.clipboardData?.files ?? []);
          if (!files.length || !onUploadRef.current) return false;
          event.preventDefault();
          for (const file of files) {
            void onUploadRef.current(file).then((url) => {
              if (url && file.type.startsWith("image/")) {
                editor.chain().focus().setImage({ src: url, alt: file.name }).run();
              }
            });
          }
          return true;
        },
      },
      onUpdate({ editor: ed }) {
        const md = (ed.storage as unknown as MarkdownStorage).markdown?.getMarkdown() ?? ed.getText();
        lastEmitted.current = md;
        onChangeRef.current(md);
      },
    });
    editorRef.current = editor;
    return () => {
      editorRef.current = null;
      editor.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const ed = editorRef.current;
    if (!ed || value === lastEmitted.current) return;
    lastEmitted.current = value;
    ed.commands.setContent(value);
  }, [value]);

  const cmd = (fn: (e: Editor) => void) => {
    if (editorRef.current) fn(editorRef.current);
  };

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-background">
      <div className="flex flex-wrap items-center gap-1 border-b border-border bg-muted/30 px-2 py-1 text-xs">
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted font-semibold" onClick={() => cmd((e) => e.chain().focus().toggleBold().run())}>
          B
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted italic" onClick={() => cmd((e) => e.chain().focus().toggleItalic().run())}>
          I
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted font-mono" onClick={() => cmd((e) => e.chain().focus().toggleCode().run())}>
          {"</>"}
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted" onClick={() => cmd((e) => e.chain().focus().toggleHeading({ level: 2 }).run())}>
          H2
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted" onClick={() => cmd((e) => e.chain().focus().toggleBulletList().run())}>
          List
        </button>
        <button type="button" className="rounded px-1.5 py-0.5 hover:bg-muted" onClick={() => cmd((e) => e.chain().focus().toggleCodeBlock().run())}>
          Code
        </button>
      </div>
      <div ref={hostRef} />
    </div>
  );
}
