import type { DeltaPresentation } from "@cloudroom/provider-bridge-protocol";
import {
  presentationFileName,
  presentationTitle,
  withTitle,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { AcpToolKind } from "./wire.js";

export type AcpFileChangeVerb = "add" | "update" | "delete";

interface PresentationDescriptor {
  pending: string;
  completed: string;
  glyph: string;
}

const FILE_CHANGE_DESCRIPTORS: Readonly<
  Record<
    AcpFileChangeVerb,
    {
      singular: DeltaPresentation["label"];
      plural: DeltaPresentation["label"];
      glyph: string;
    }
  >
> = {
  add: {
    singular: { pending: "Writing file", completed: "Wrote file" },
    plural: { pending: "Writing files", completed: "Wrote files" },
    glyph: "EditFile",
  },
  update: {
    singular: { pending: "Editing file", completed: "Edited file" },
    plural: { pending: "Editing files", completed: "Edited files" },
    glyph: "EditFile",
  },
  delete: {
    singular: { pending: "Deleting file", completed: "Deleted file" },
    plural: { pending: "Deleting files", completed: "Deleted files" },
    glyph: "Trash2",
  },
};

const TOOL_KIND_DESCRIPTORS: Readonly<
  Record<AcpToolKind, PresentationDescriptor>
> = {
  read: { pending: "Reading file", completed: "Read file", glyph: "FileText" },
  edit: {
    pending: "Editing file",
    completed: "Edited file",
    glyph: "EditFile",
  },
  delete: {
    pending: "Deleting file",
    completed: "Deleted file",
    glyph: "Trash2",
  },
  move: {
    pending: "Moving file",
    completed: "Moved file",
    glyph: "FolderEdit",
  },
  search: { pending: "Searching", completed: "Searched", glyph: "Search" },
  execute: {
    pending: "Running command",
    completed: "Ran command",
    glyph: "Terminal",
  },
  think: { pending: "Thinking", completed: "Thought", glyph: "Brain" },
  fetch: { pending: "Fetching", completed: "Fetched", glyph: "Globe" },
  switch_mode: {
    pending: "Switching mode",
    completed: "Switched mode",
    glyph: "SlidersHorizontal",
  },
  other: {
    pending: "Running tool",
    completed: "Ran tool",
    glyph: "Toolbox",
  },
};

function unwrapOuterBackticks(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function commandPresentation(command: string): DeltaPresentation {
  return withTitle(
    {
      label: { pending: "Running command", completed: "Ran command" },
      icon: { glyph: "Terminal" },
    },
    presentationTitle(unwrapOuterBackticks(command)),
  );
}

export function fileChangePresentation(args: {
  verb: AcpFileChangeVerb;
  paths: readonly string[];
}): DeltaPresentation {
  const uniqueNames = Array.from(new Set(args.paths.map(presentationFileName)));
  const entry = FILE_CHANGE_DESCRIPTORS[args.verb];
  const label = uniqueNames.length > 1 ? entry.plural : entry.singular;
  const title =
    uniqueNames.length > 0
      ? presentationTitle(uniqueNames.join(", "))
      : undefined;
  return withTitle({ label, icon: { glyph: entry.glyph } }, title);
}

export function delegationPresentation(args: {
  label: string;
  detail?: string;
}): DeltaPresentation {
  const base = withTitle(
    {
      label: { pending: "Running subagent", completed: "Subagent finished" },
      icon: { glyph: "UserRound" },
    },
    presentationTitle(args.label),
  );
  return args.detail !== undefined ? { ...base, detail: args.detail } : base;
}

export function toolKindPresentation(args: {
  kind: AcpToolKind | undefined;
  name?: string | undefined;
  title: string | undefined;
}): DeltaPresentation {
  const descriptor = TOOL_KIND_DESCRIPTORS[args.kind ?? "other"];
  const label =
    args.name !== undefined
      ? { pending: `Running ${args.name}`, completed: `Ran ${args.name}` }
      : { pending: descriptor.pending, completed: descriptor.completed };
  const title =
    args.title !== undefined ? presentationTitle(args.title) : undefined;
  return withTitle({ label, icon: { glyph: descriptor.glyph } }, title);
}
