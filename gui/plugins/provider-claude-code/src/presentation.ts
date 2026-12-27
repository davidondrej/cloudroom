import {
  experimental_presentationDetail as presentationDetail,
  experimental_presentationFileName as presentationFileName,
  experimental_presentationTitle as presentationTitle,
  experimental_toolPresentation as toolPresentation,
  experimental_withTitle as withTitle,
  type DeltaPresentation,
} from "@cloudroom/plugin-sdk/provider-bridge";

export type ClaudeFileChangeVerb = "edit" | "write" | "notebook";

const UNSANDBOXED_BADGE = {
  glyph: "SquareUnlock02",
  label: "Outside of sandbox",
  hint: "Outside of sandbox",
  tone: "destructive",
} as const;

const FILE_CHANGE_LABELS = new Map<
  ClaudeFileChangeVerb,
  DeltaPresentation["label"]
>([
  ["edit", { pending: "Editing file", completed: "Edited file" }],
  ["notebook", { pending: "Editing notebook", completed: "Edited notebook" }],
  ["write", { pending: "Writing file", completed: "Wrote file" }],
]);

type BuiltinRow = readonly [
  tool: string,
  pending: string,
  completed: string,
  glyph: string,
  suppress?: boolean,
  titleKey?: string,
];

const BUILTIN_ROWS: readonly BuiltinRow[] = [
  ["TodoWrite", "Updating todos", "Updated todos", "ListTodo", true],
  ["TodoRead", "Reading todos", "Read todos", "ListTodo", true],
  ["TaskCreate", "Creating task", "Created task", "ListTodo", true, "subject"],
  ["TaskUpdate", "Updating task", "Updated task", "ListTodo", true, "subject"],
  ["TaskList", "Listing tasks", "Listed tasks", "ListTodo", true],
  ["TaskGet", "Reading task", "Read task", "ListTodo", true],
  ["ToolSearch", "Searching tools", "Searched tools", "Toolbox", true, "query"],
  ["TaskOutput", "Reading task output", "Read task output", "Terminal", true],
  ["Monitor", "Monitoring", "Monitored", "Eye", true, "command"],
  [
    "ScheduleWakeup",
    "Scheduling wake-up",
    "Scheduled wake-up",
    "Clock",
    true,
    "reason",
  ],
  ["SendMessage", "Messaging agent", "Messaged agent", "Sent", true, "to"],
  [
    "AskUserQuestion",
    "Asking a question",
    "Asked a question",
    "MessageQuestion",
    true,
  ],
  ["EnterPlanMode", "Entering plan mode", "Entered plan mode", "ListTodo"],
  ["ExitPlanMode", "Presenting plan", "Presented plan", "FileText"],
  ["Workflow", "Starting workflow", "Started workflow", "Workflow"],
  ["TaskStop", "Stopping task", "Stopped task", "Terminal"],
  ["ListAgents", "Listing agents", "Listed agents", "UserRound"],
  ["Skill", "Loading skill", "Loaded skill", "Zap", false, "skill"],
  [
    "StructuredOutput",
    "Returning structured output",
    "Returned structured output",
    "Code",
  ],
  ["EnterWorktree", "Entering worktree", "Entered worktree", "GitBranch"],
  ["ExitWorktree", "Leaving worktree", "Left worktree", "GitBranch"],
  ["LS", "Listing directory", "Listed directory", "FolderOpen", false, "path"],
  ["KillShell", "Stopping shell", "Stopped shell", "Terminal"],
  ["BashOutput", "Reading shell output", "Read shell output", "Terminal", true],
];

interface BuiltinSpec {
  glyph: string;
  label: DeltaPresentation["label"];
  suppress: boolean;
  titleKey?: string;
}

const BUILTIN_MAP = new Map<string, BuiltinSpec>(
  BUILTIN_ROWS.map(([tool, pending, completed, glyph, suppress, titleKey]) => [
    tool,
    {
      glyph,
      label: { pending, completed },
      suppress: suppress === true,
      ...(titleKey !== undefined ? { titleKey } : {}),
    },
  ]),
);

function pickStringTitle(
  args: unknown,
  key: string | undefined,
): string | undefined {
  if (!key || typeof args !== "object" || args === null) return undefined;
  const candidate = (args as Record<string, unknown>)[key];
  return typeof candidate === "string"
    ? presentationTitle(candidate)
    : undefined;
}

export function commandPresentation(args: {
  background: boolean;
  command: string;
  sandboxEscaped: boolean;
}): DeltaPresentation {
  const base = withTitle(
    {
      label: args.background
        ? {
            pending: "Starting background command",
            completed: "Started background command",
          }
        : { pending: "Running command", completed: "Ran command" },
      icon: { glyph: "Terminal" },
    },
    presentationTitle(args.command),
  );
  return args.sandboxEscaped ? { ...base, badge: UNSANDBOXED_BADGE } : base;
}

export function fileChangePresentation(args: {
  path: string | null;
  verb: ClaudeFileChangeVerb;
}): DeltaPresentation {
  const title =
    args.path !== null
      ? presentationTitle(presentationFileName(args.path))
      : undefined;
  return withTitle(
    {
      label: FILE_CHANGE_LABELS.get(args.verb) ?? {
        pending: "Editing file",
        completed: "Edited file",
      },
      icon: { glyph: "EditFile" },
    },
    title,
  );
}

export function delegationPresentation(args: {
  background: boolean;
  description: string;
  model: string | null;
  subagentType: string | null;
}): DeltaPresentation {
  const base = withTitle(
    {
      label: args.background
        ? { pending: "Launching subagent", completed: "Launched subagent" }
        : { pending: "Running subagent", completed: "Subagent finished" },
      icon: { glyph: "UserRound" },
    },
    presentationTitle(args.description),
  );
  const parts: string[] = [];
  if (args.subagentType !== null) parts.push(`${args.subagentType} agent`);
  if (args.model !== null) parts.push(`model ${args.model}`);
  return parts.length > 0
    ? { ...base, detail: presentationDetail(parts.join(" · ")) }
    : base;
}

export function builtinToolPresentation(
  tool: string,
  args: unknown,
): DeltaPresentation {
  const spec = BUILTIN_MAP.get(tool);
  if (!spec) return toolPresentation(tool);
  return withTitle(
    {
      label: spec.label,
      icon: { glyph: spec.glyph },
      ...(spec.suppress ? { suppress: true } : {}),
    },
    pickStringTitle(args, spec.titleKey),
  );
}

export function mcpToolPresentation(args: {
  server: string;
  tool: string;
}): DeltaPresentation {
  return withTitle(toolPresentation(args.tool), args.server);
}

interface TaskPresentationSpec {
  glyph: string;
  label: DeltaPresentation["label"];
  preferWorkflowName?: boolean;
}

const TASK_PRESENTATIONS = new Map<string, TaskPresentationSpec>([
  [
    "local_bash",
    {
      glyph: "Terminal",
      label: {
        pending: "Running background command",
        completed: "Background command finished",
      },
    },
  ],
  [
    "local_workflow",
    {
      glyph: "Workflow",
      label: { pending: "Running workflow", completed: "Workflow finished" },
      preferWorkflowName: true,
    },
  ],
]);

const DEFAULT_AGENT_TASK_PRESENTATION: TaskPresentationSpec = {
  glyph: "UserRound",
  label: {
    pending: "Running background agent",
    completed: "Background agent finished",
  },
};

export function backgroundTaskPresentation(args: {
  description: string;
  taskType: string;
  workflowName: string | undefined;
}): DeltaPresentation {
  const entry =
    TASK_PRESENTATIONS.get(args.taskType) ?? DEFAULT_AGENT_TASK_PRESENTATION;
  const rawTitle = entry.preferWorkflowName
    ? (args.workflowName ?? args.description)
    : args.description;
  return withTitle(
    { label: entry.label, icon: { glyph: entry.glyph } },
    presentationTitle(rawTitle),
  );
}
