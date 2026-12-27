import {
  isRecord,
  type DeltaPresentation,
  experimental_presentationDetail as presentationDetail,
  experimental_presentationFileName as presentationFileName,
  experimental_presentationTitle as presentationTitle,
  experimental_toolPresentation as toolPresentation,
  experimental_withTitle as withTitle,
} from "@cloudroom/plugin-sdk/provider-bridge";

const SHELL_PREFIX_RE = /^(?:\S*\/)?(?:sh|bash|zsh)\s+-l?c\s+([\s\S]+)$/;

function stripShellWrapper(rawCommand: string): string {
  const trimmed = rawCommand.trim();
  const matched = SHELL_PREFIX_RE.exec(trimmed);
  if (!matched?.[1]) return trimmed;

  const body = matched[1].trim();
  if (body.length >= 2) {
    const first = body[0];
    if ((first === "'" || first === '"') && body[body.length - 1] === first) {
      return body.slice(1, -1);
    }
  }
  return body;
}

function makeBase(
  pending: string,
  completed: string,
  glyph: string,
): DeltaPresentation {
  return { label: { pending, completed }, icon: { glyph } };
}

export const AGENT_MESSAGE_PRESENTATION: DeltaPresentation = makeBase(
  "Responding",
  "Responded",
  "MessageSquare",
);

export const PLAN_PRESENTATION: DeltaPresentation = makeBase(
  "Writing plan",
  "Wrote plan",
  "ListTodo",
);

export const IMAGE_VIEW_PRESENTATION: DeltaPresentation = makeBase(
  "Viewing image",
  "Viewed image",
  "Eye",
);

export const IMAGE_GENERATION_PRESENTATION: DeltaPresentation = makeBase(
  "Generating image",
  "Generated image",
  "Palette",
);

/** Shared across threads, so never reveal the underlying command line (#1774). */
export const BACKGROUND_COMMAND_LABEL = "background command";

export const BACKGROUND_COMMAND_PRESENTATION: DeltaPresentation = {
  ...makeBase(
    "Running background command",
    "Background command finished",
    "Terminal",
  ),
  title: BACKGROUND_COMMAND_LABEL,
};

export function commandPresentation(command: string): DeltaPresentation {
  return withTitle(
    makeBase("Running command", "Ran command", "Terminal"),
    presentationTitle(stripShellWrapper(command)),
  );
}

export function fileChangePresentation(
  paths: readonly string[],
): DeltaPresentation {
  const uniqueNames = Array.from(new Set(paths.map(presentationFileName)));
  const isPlural = uniqueNames.length > 1;
  const base = makeBase(
    isPlural ? "Editing files" : "Editing file",
    isPlural ? "Edited files" : "Edited file",
    "EditFile",
  );
  return withTitle(
    base,
    uniqueNames.length > 0
      ? presentationTitle(uniqueNames.join(", "))
      : undefined,
  );
}

export function imageViewPresentation(filePath: string): DeltaPresentation {
  return withTitle(
    IMAGE_VIEW_PRESENTATION,
    presentationTitle(presentationFileName(filePath)),
  );
}

function formatDurationLabel(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms < 1_000) return `${Math.round(ms)}ms`;

  const wholeSecs = Math.round(ms / 1_000);
  if (wholeSecs < 60) return `${wholeSecs}s`;

  const hrs = Math.floor(wholeSecs / 3_600);
  const mins = Math.floor((wholeSecs % 3_600) / 60);
  const secs = wholeSecs % 60;
  if (hrs > 0) return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function sleepPresentation(
  durationMs: number | null | undefined,
): DeltaPresentation {
  const title =
    typeof durationMs === "number"
      ? formatDurationLabel(durationMs)
      : undefined;
  return withTitle(makeBase("Sleeping", "Slept", "Clock"), title);
}

export function imageGenerationPresentation(args: {
  path: string | null;
  prompt: string | null;
}): DeltaPresentation {
  let title: string | undefined;
  if (args.path) {
    title = presentationTitle(presentationFileName(args.path));
  } else if (args.prompt) {
    title = presentationTitle(args.prompt);
  }
  return withTitle(IMAGE_GENERATION_PRESENTATION, title);
}

export function planStepsPresentation(args: {
  steps: readonly { step: string; status: string }[];
  explanation: string | null;
}): DeltaPresentation {
  const currentStep = args.steps.find(
    (entry) => entry.status === "active",
  )?.step;
  const summary = currentStep ?? args.explanation ?? undefined;
  return withTitle(
    makeBase("Updating plan", "Updated plan", "ListTodo"),
    summary === undefined ? undefined : presentationTitle(summary),
  );
}

function formatNodeReplTool(
  tool: string,
  rawArgs: unknown,
): DeltaPresentation | null {
  if (tool === "js_reset") {
    return makeBase(
      "Resetting JavaScript session",
      "Reset JavaScript session",
      "Code",
    );
  }
  if (tool !== "js") return null;

  const title =
    isRecord(rawArgs) && typeof rawArgs.title === "string"
      ? presentationTitle(rawArgs.title)
      : undefined;
  return withTitle(
    makeBase("Running JavaScript", "Ran JavaScript", "Code"),
    title,
  );
}

export function mcpToolPresentation(args: {
  server: string;
  tool: string;
  args: unknown;
}): DeltaPresentation {
  if (args.server === "node_repl") {
    const repl = formatNodeReplTool(args.tool, args.args);
    if (repl !== null) return repl;
  }
  return withTitle(toolPresentation(args.tool), args.server);
}

export function macOsPermissionPresentation(
  requested: readonly string[],
): DeltaPresentation {
  const detailText =
    requested.length === 0
      ? "No macOS capability was requested."
      : `Requested: ${requested.join(", ")}. Cloudroom cannot grant macOS permissions; the approval covers the command only.`;
  return {
    ...makeBase(
      "Requesting macOS permissions",
      "Requested macOS permissions",
      "Lock",
    ),
    detail: presentationDetail(detailText),
  };
}

const COLLAB_TOOL_VERBS = new Map<string, DeltaPresentation["label"]>([
  ["spawnAgent", { pending: "Spawning agent", completed: "Spawned agent" }],
  ["wait", { pending: "Waiting for agents", completed: "Waited for agents" }],
  ["resumeAgent", { pending: "Resuming agent", completed: "Resumed agent" }],
  ["sendInput", { pending: "Messaging agent", completed: "Messaged agent" }],
  ["closeAgent", { pending: "Closing agent", completed: "Closed agent" }],
]);

export function collabAgentPresentation(args: {
  tool: string;
  prompt: string | null;
}): DeltaPresentation {
  const label = COLLAB_TOOL_VERBS.get(args.tool) ?? {
    pending: `Running ${args.tool}`,
    completed: `Ran ${args.tool}`,
  };
  return withTitle(
    { label, icon: { glyph: "UserRound" } },
    args.prompt === null ? undefined : presentationTitle(args.prompt),
  );
}

export function subAgentPresentation(agentPath: string): DeltaPresentation {
  return withTitle(
    makeBase("Running agent", "Agent finished", "UserRound"),
    presentationTitle(agentPath),
  );
}
