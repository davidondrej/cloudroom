import type { ReactNode } from "react";
import type { TerminalSession } from "@cloudroom/server-contract";
import { StoryCard, StoryRow } from "../../../../.ladle/story-card";
import { ThreadTerminalContent } from "./ThreadTerminalContent";
import type { ThreadTerminalController } from "./useThreadTerminalController";
import { makeTerminalSession } from "@/test/fixtures/terminal-sessions";

export default {
  title: "terminal/Content",
};

const THREAD_ID = "thr_terminal_story";

const BASE_TERMINAL_SESSION: TerminalSession = makeTerminalSession({
  id: "term_story_1",
  threadId: THREAD_ID,
  environmentId: "env_terminal_story",
  hostId: "host_terminal_story",
  title: "Terminal 1",
  initialCwd: "/Users/michael/project",
  createdAt: 1,
  updatedAt: 1,
});

const RUNNING_SESSION: TerminalSession = {
  ...BASE_TERMINAL_SESSION,
  status: "running",
};

const STARTING_SESSION: TerminalSession = {
  ...BASE_TERMINAL_SESSION,
  status: "starting",
  updatedAt: 2,
};

const EXITED_SESSION: TerminalSession = {
  ...BASE_TERMINAL_SESSION,
  status: "exited",
  exitCode: 0,
  closeReason: "user",
  updatedAt: 2,
};

interface TerminalContentStageProps {
  children?: ReactNode;
  controller: ThreadTerminalController;
}

function makeController(
  activeSession: TerminalSession | null,
  hasTerminalQueryError = false,
): ThreadTerminalController {
  return {
    activeSession,
    handleActiveTerminalSessionChange() {},
    handleActiveTerminalTitleChange() {},
    handleSelectTerminal() {},
    hasTerminalQueryError,
    isPanelOpen: true,
    shouldMountTerminalView: true,
  };
}

const startingController = makeController(STARTING_SESSION);
const exitedController = makeController(EXITED_SESSION);
const emptyController = makeController(null);
const queryErrorController = makeController(null, true);

function TerminalContentStage({
  children,
  controller,
}: TerminalContentStageProps) {
  return (
    <div className="h-[260px] w-full max-w-[720px] min-w-0 overflow-hidden rounded-md border border-border bg-background">
      <section
        aria-label="Thread terminal"
        className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      >
        {children ?? <ThreadTerminalContent controller={controller} />}
      </section>
    </div>
  );
}

function RunningTerminalPreview() {
  return (
    <div className="flex h-full flex-col justify-end bg-background p-3 font-mono text-xs leading-5 text-foreground">
      <div>$ pnpm test --filter @cloudroom/app</div>
      <div style={{ color: "var(--ansi-10)" }}>8 tests passed</div>
      <div className="text-muted-foreground">$</div>
    </div>
  );
}

export function Overview() {
  return (
    <StoryCard labelWidth="190px">
      <StoryRow label="starting" hint="Session exists but is not running yet.">
        <TerminalContentStage controller={startingController} />
      </StoryRow>
      <StoryRow
        label="exited"
        hint="Terminal has ended and cannot accept input."
      >
        <TerminalContentStage controller={exitedController} />
      </StoryRow>
      <StoryRow label="empty" hint="Right panel tab with no visible sessions.">
        <TerminalContentStage controller={emptyController} />
      </StoryRow>
      <StoryRow label="query error" hint="Terminal list query failed.">
        <TerminalContentStage controller={queryErrorController} />
      </StoryRow>
      <StoryRow label="running" hint="Running terminal content.">
        <TerminalContentStage controller={makeController(RUNNING_SESSION)}>
          <RunningTerminalPreview />
        </TerminalContentStage>
      </StoryRow>
    </StoryCard>
  );
}
