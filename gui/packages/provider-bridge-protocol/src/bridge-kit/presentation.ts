import { THREAD_EVENT_ITEM_PRESENTATION_DETAIL_MAX_LENGTH } from "@cloudroom/domain";
import type { DeltaPresentation } from "../thread-delta.js";

export const PRESENTATION_TITLE_MAX_LENGTH = 160;

function clampText(raw: string, limit: number): string {
  return raw.length <= limit ? raw : `${raw.slice(0, limit - 1)}…`;
}

function buildPreset(
  pending: string,
  completed: string,
  glyph: DeltaPresentation["icon"] extends { glyph: infer G } | undefined
    ? G
    : never,
  extra?: { suppress?: boolean },
): DeltaPresentation {
  return {
    label: { pending, completed },
    icon: { glyph },
    ...(extra?.suppress ? { suppress: true } : {}),
  };
}

function titledPreset(
  preset: DeltaPresentation,
  rawTitle: string | undefined,
): DeltaPresentation {
  return withTitle(
    preset,
    rawTitle !== undefined ? presentationTitle(rawTitle) : undefined,
  );
}

export function presentationTitle(text: string): string | undefined {
  const stripped = text.trim();
  if (!stripped) return undefined;
  const [line = ""] = stripped.split("\n", 1);
  const cleanLine = line.trim();
  return cleanLine
    ? clampText(cleanLine, PRESENTATION_TITLE_MAX_LENGTH)
    : undefined;
}

export function presentationDetail(text: string): string {
  return clampText(text, THREAD_EVENT_ITEM_PRESENTATION_DETAIL_MAX_LENGTH);
}

export function withTitle(
  presentation: DeltaPresentation,
  title: string | undefined,
): DeltaPresentation {
  return title !== undefined ? { ...presentation, title } : presentation;
}

export function presentationFileName(filePath: string): string {
  const segments = filePath.split("/");
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (seg) return seg;
  }
  return filePath;
}

export const COMPACTION_PRESENTATION: DeltaPresentation = buildPreset(
  "Compacting context",
  "Compacted context",
  "Archive",
);

export const REASONING_PRESENTATION: DeltaPresentation = buildPreset(
  "Thinking",
  "Thought",
  "Brain",
);

const FILE_READ_PRESET = buildPreset("Reading file", "Read file", "FileText");
const CONTENT_SEARCH_PRESET = buildPreset(
  "Searching files",
  "Searched files",
  "Search",
);
const PATH_SEARCH_PRESET = buildPreset(
  "Finding files",
  "Found files",
  "FolderOpen",
);
const WEB_SEARCH_PRESET = buildPreset(
  "Searching the web",
  "Searched the web",
  "Globe",
);
const WEB_FETCH_PRESET = buildPreset(
  "Fetching page",
  "Fetched page",
  "Browser",
);
const PLAN_STEPS_PRESET = buildPreset(
  "Updating plan",
  "Updated plan",
  "ListTodo",
  { suppress: true },
);

export function fileReadPresentation(path: string): DeltaPresentation {
  return titledPreset(FILE_READ_PRESET, presentationFileName(path));
}

export function searchPresentation(args: {
  mode: "content" | "path";
  query: string;
}): DeltaPresentation {
  const preset =
    args.mode === "content" ? CONTENT_SEARCH_PRESET : PATH_SEARCH_PRESET;
  return titledPreset(preset, args.query);
}

export function webSearchPresentation(
  query: string | undefined,
): DeltaPresentation {
  return titledPreset(WEB_SEARCH_PRESET, query);
}

export function webFetchPresentation(url: string): DeltaPresentation {
  return titledPreset(WEB_FETCH_PRESET, url);
}

export function planStepsPresentation(
  steps: readonly { step: string; status?: string }[],
): DeltaPresentation {
  const current = steps.find((entry) => entry.status === "active");
  return titledPreset(PLAN_STEPS_PRESET, current?.step);
}

export function toolPresentation(tool: string): DeltaPresentation {
  return buildPreset(`Running ${tool}`, `Ran ${tool}`, "Toolbox");
}
