export interface MarkdownTextEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface MarkdownOffsetMaps {
  /** Final-body offset for each unchanged source UTF-16 code unit, or -1. */
  characters: number[];
}

/** Maps unchanged source characters around a sorted edit list. */
export function markdownOffsetMaps(
  source: string,
  edits: readonly MarkdownTextEdit[],
): MarkdownOffsetMaps {
  const characters = new Array<number>(source.length).fill(-1);
  let sourceCursor = 0;
  let outputCursor = 0;

  const copyUnchanged = (through: number) => {
    for (let offset = sourceCursor; offset <= through; offset++) {
      if (offset < source.length) {
        characters[offset] = outputCursor + offset - sourceCursor;
      }
    }
  };

  const expandedEdits: MarkdownTextEdit[] = [];
  for (const edit of edits) {
    if (
      edit.end > edit.start &&
      source[edit.end - 1] === "\r" &&
      !edit.replacement.endsWith("\r")
    ) {
      expandedEdits.push(
        { ...edit, end: edit.end - 1 },
        { start: edit.end - 1, end: edit.end, replacement: "" },
      );
    } else {
      expandedEdits.push(edit);
    }
  }

  for (const original of expandedEdits) {
    let { start, end, replacement } = original;
    let prefix = 0;
    while (
      start + prefix < end &&
      source[start + prefix] === replacement[prefix]
    ) {
      prefix++;
    }
    start += prefix;
    replacement = replacement.slice(prefix);
    let suffix = 0;
    while (
      end - suffix > start &&
      source[end - suffix - 1] === replacement[replacement.length - suffix - 1]
    ) {
      suffix++;
    }
    end -= suffix;
    replacement = replacement.slice(0, replacement.length - suffix);
    if (start === end && replacement === "") continue;

    copyUnchanged(start - 1);
    outputCursor += start - sourceCursor;
    outputCursor += replacement.length;
    sourceCursor = end;
  }
  copyUnchanged(source.length - 1);
  return { characters };
}

export function composeMarkdownOffsetMaps(
  first: MarkdownOffsetMaps,
  second: MarkdownOffsetMaps,
): MarkdownOffsetMaps {
  return {
    characters: first.characters.map((offset) =>
      offset < 0 ? -1 : (second.characters[offset] ?? -1),
    ),
  };
}
