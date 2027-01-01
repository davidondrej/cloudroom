import { useState, type ReactNode } from "react";
import type { PromptTextMention, ThreadListEntry } from "@cloudroom/domain";
import { NewThreadPromptBoxUI, type NewThreadModeConfig } from "@/components/promptbox/NewThreadPromptBox";
import { ModelPickerStoryQueryProvider } from "../../../.ladle/model-picker-query-provider";
import {
  HOST_IDS,
  PROJECT_IDS,
  PROJECT_NAMES,
  STORY_CLAUDE_CODE_PROVIDER_ID,
  STORY_CURSOR_PROVIDER_ID,
  STORY_PROJECTS,
  STORY_PROJECT_SOURCES,
  STORY_PROVIDERS_BY_ID,
  STORY_WORKTREE_OPTIONS,
  makeAttachmentsConfig,
  makeExecutionControlsProps,
  makeHost,
  makeThreadListEntry,
  makeTypeaheadConfig,
} from "../../../.ladle/story-fixtures";
import { RootComposeCompactHome } from "./compose-compact-home";
import { RootComposeMobileRecents } from "./compose-mobile-recents";

export const MOBILE_RECENTS_VISIBILITY_CLASS = "room-mobile-story-stage";

export const projectNamesById = new Map<string, string>([
  [PROJECT_IDS.bb, PROJECT_NAMES.bb],
  [PROJECT_IDS.pierre, PROJECT_NAMES.pierre],
]);

export const HOME_THREADS: ThreadListEntry[] = (
  [
    { id: "thr_home_parent", title: "Rework folder model", latestAttentionAt: 900 },
    { id: "thr_home_child_a", parentThreadId: "thr_home_parent", providerId: STORY_CLAUDE_CODE_PROVIDER_ID, title: "Audit folder query paths", latestAttentionAt: 880 },
    { id: "thr_home_child_b", parentThreadId: "thr_home_parent", providerId: STORY_CURSOR_PROVIDER_ID, title: "Migrate folder fixtures", latestAttentionAt: 870 },
    { id: "thr_home_style", providerId: STORY_CLAUDE_CODE_PROVIDER_ID, title: "Reduce style recalculation", status: "starting", latestAttentionAt: 860, runtime: { displayStatus: "starting", hostReconnectGraceExpiresAt: null } },
    { id: "thr_home_automations", title: "Wire up automations CLI", latestAttentionAt: 850 },
    { id: "thr_home_daemon", projectId: PROJECT_IDS.pierre, providerId: STORY_CURSOR_PROVIDER_ID, title: "Debug host daemon reconnect", latestAttentionAt: 840 },
    { id: "thr_home_theme", title: "Ship theme preview panel", latestAttentionAt: 830 },
    { id: "thr_home_sidebar", providerId: STORY_CLAUDE_CODE_PROVIDER_ID, title: "Trim sidebar re-renders", latestAttentionAt: 820 },
    { id: "thr_home_release", title: "Draft release notes", latestAttentionAt: 810 },
    { id: "thr_home_keyboard", projectId: PROJECT_IDS.pierre, title: "Fix mobile keyboard inset", latestAttentionAt: 800 },
  ] as const
).map((seed) => makeThreadListEntry({ titleFallback: seed.title, ...seed }));

const idle = () => undefined;
const STORY_MODE: NewThreadModeConfig = {
  environment: { value: `host:${HOST_IDS.local}:local`, sources: STORY_PROJECT_SOURCES, host: makeHost({ id: HOST_IDS.local }), isLocal: true },
  worktree: { options: STORY_WORKTREE_OPTIONS, value: null, onChange: idle },
  permission: {
    value: "auto",
    supported: true,
    onChange: idle,
    options: [
      { value: "accept-edits", label: "Manual" },
      { value: "auto", label: "Auto" },
      { value: "full", label: "Full Access", tone: "warning" },
    ],
  },
};
const STORY_PROJECT = { projects: STORY_PROJECTS, value: PROJECT_IDS.bb, onChange: idle };
const STORY_EXECUTION = makeExecutionControlsProps();

export const MobileRecentsVisibilityStyle = () => (
  <style>{`@media (min-width: 768px) { .${MOBILE_RECENTS_VISIBILITY_CLASS} [data-root-compose-mobile-recents] { display: block; } }`}</style>
);

export function StoryComposer() {
  const [text, setText] = useState("");
  const [mentions, setMentions] = useState<PromptTextMention[]>([]);
  return (
    <ModelPickerStoryQueryProvider>
      <NewThreadPromptBoxUI
        id="story-compact-home-composer"
        value={text}
        mentionRanges={mentions}
        onChange={(next, nextMentions) => {
          setText(next);
          setMentions(nextMentions);
        }}
        onSubmit={idle}
        isSubmitting={false}
        disabled={false}
        history={{ currentDraft: { text: "", mentions: [], attachments: [] }, entries: [], onSelectEntry: idle }}
        typeahead={makeTypeaheadConfig()}
        attachments={makeAttachmentsConfig()}
        modeConfig={STORY_MODE}
        project={STORY_PROJECT}
        execution={STORY_EXECUTION}
      />
    </ModelPickerStoryQueryProvider>
  );
}

export const HomeRecents = ({ threads }: { threads: ThreadListEntry[] }) => (
  <RootComposeMobileRecents highlightedThreadId={null} projectNamesById={projectNamesById} providersById={STORY_PROVIDERS_BY_ID} showCreatingRow={false} threads={threads} />
);

export const CompactHomePage = ({ threads = HOME_THREADS }: { threads?: ThreadListEntry[] }) => (
  <RootComposeCompactHome composer={<StoryComposer />}>
    <HomeRecents threads={threads} />
  </RootComposeCompactHome>
);

export const PhoneFrame = ({ children }: { children: ReactNode }) => (
  <div className={`${MOBILE_RECENTS_VISIBILITY_CLASS} flex h-[852px] w-[393px] min-h-0 flex-col overflow-hidden rounded-xl border border-border bg-background`}>
    <MobileRecentsVisibilityStyle />
    {children}
  </div>
);
