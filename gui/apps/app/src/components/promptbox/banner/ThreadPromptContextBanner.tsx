import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import type {
  EnvironmentStatus,
  GitBranchRefClassification,
  ThreadPullRequest,
} from "@cloudroom/domain";
import type { PullRequestMergeMethod } from "@cloudroom/server-contract";
import {
  BranchPicker,
  getMergeBaseBranchCandidateGroups,
} from "@/components/pickers/BranchPicker";
import {
  PromptStackCard,
  PROMPT_STACK_INLAY_SEGMENT_CLASS,
} from "@/components/promptbox/banner/PromptStackCard";
import { WorkspaceChangesList } from "@/components/thread/WorkspaceChangesList";
import {
  formatChangeSummary,
  formatWorkspaceChangedFilesLabel,
  renderChangeSummary,
  renderChangeTally,
  toChangeTally,
  type WorkspaceChangedFileSelection,
  type WorkspaceChangedFilesSection,
} from "@/components/workspace/workspace-change-summary";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import {
  getPullRequestAttentionDisplay,
  getPullRequestFix,
  getPullRequestGithubCheckStatus,
  PULL_REQUEST_STATE_DISPLAY,
} from "@/lib/display/pull-requests";
import { PullRequestStatusPill } from "@/components/pull-request/PullRequestStatusPill";
import { AnimatedBody } from "@/components/promptbox/banner/AnimatedBody";
import {
  BannerActionSlot,
  PROMPT_BANNER_ACTION_SEGMENT_CLASS,
  PromptBannerActionButton,
} from "@/components/promptbox/banner/prompt-banner-actions";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { useUrlAnchorClickHandler } from "@/lib/links/open-url";

export interface ContextBannerMergeBaseConfig {
  branch: string;
  branchRef?: GitBranchRefClassification | null;
  options?: readonly string[];
  remoteOptions?: readonly string[];
  optionsLoading?: boolean;
  onChange: (branch: string) => void;
  onPickerOpenChange?: (open: boolean) => void;
  onSearchQueryChange?: (query: string) => void;
}

export interface ThreadPromptGitSection {
  changedFiles: WorkspaceChangedFilesSection;
  mergeBase: ContextBannerMergeBaseConfig | null;
  onPromptBannerFileClick: (selection: WorkspaceChangedFileSelection) => void;
}

export interface ThreadPromptPullRequestSection {
  pullRequest: ThreadPullRequest;
  onDismiss?: () => void;
  actions?: {
    isPending?: boolean;
    onMarkReady?: () => void;
    onMerge?: (method: PullRequestMergeMethod) => void;
    onConvertToDraft?: () => void;
    /** Sends `prompt` to the thread's agent, for "Fix checks" and "Address review". */
    onFix?: (prompt: string) => Promise<void> | void;
    selectedMergeMethod?: PullRequestMergeMethod;
  };
}

export interface ThreadPromptArchivedSection {
  archivedAt: number;
  onUnarchive?: () => void;
  unarchivePending?: boolean;
}

export interface ThreadPromptEnvironmentGoneSection {
  status: Extract<EnvironmentStatus, "destroyed">;
}

export type ThreadPromptContextBannerExpandedSection = "git";

interface ThreadPromptContextBannerProps {
  gitSection: ThreadPromptGitSection | null;
  gitSectionPending: boolean;
  archivedSection: ThreadPromptArchivedSection | null;
  environmentGoneSection: ThreadPromptEnvironmentGoneSection | null;
  pullRequestSection: ThreadPromptPullRequestSection | null;
  expandedSection: ThreadPromptContextBannerExpandedSection | null;
  onToggleSection: (section: ThreadPromptContextBannerExpandedSection) => void;
  /** Row content shown left of the minimal diff toggle, or above the banner otherwise. */
  leading?: ReactNode;
  /** The archived thread's harness and repo, shown faintly where the composer's footer was. */
  archivedContext?: ReactNode;
}

const KIND_PREFIX: Record<WorkspaceChangedFilesSection["kind"], string> = {
  uncommitted: "Uncommitted",
  untracked: "Untracked",
  committed: "Committed",
};

const ARCHIVED_THREAD_STATUS_LABEL = "Thread is archived";
const ENVIRONMENT_GONE_STATUS_COPY: Record<
  ThreadPromptEnvironmentGoneSection["status"],
  { ariaLabel: string; label: string }
> = {
  destroyed: {
    ariaLabel: "This environment has been archived.",
    label: "Environment archived",
  },
};

const SECTION_IDS = {
  git: {
    toggle: "thread-prompt-banner-git-toggle",
    body: "thread-prompt-banner-git-body",
  },
} as const;

const SEGMENT_SHRINK_CLASS = "min-w-0 overflow-hidden";
const CONTEXT_BANNER_CARD_CLASS = cn(
  "relative z-10 ml-auto mr-3 w-fit overflow-hidden rounded-xl border-0 bg-composer p-0.5 sm:mr-4",
  "[[data-app-composer]_&:last-child]:-mb-5 [[data-app-composer]_&:last-child]:rounded-b-none [[data-app-composer]_&:last-child]:pb-3",
);
const CONTEXT_BANNER_ROW_CLASS =
  "flex items-center gap-0.5 p-0.5 text-xs text-muted-foreground";
const MINIMAL_GIT_BANNER_CLASS = cn(
  "relative z-10 mr-3 min-w-0 sm:mr-4",
  "[[data-app-composer]_&:last-child]:-mb-5 [[data-app-composer]_&:last-child]:pb-3",
);

interface SectionToggleButtonProps {
  id: string;
  controlsId: string;
  ariaLabel?: string;
  icon: ReactNode;
  label: ReactNode;
  compactLabel?: ReactNode;
  hideLabelInCompact?: boolean;
  isExpanded: boolean;
  onToggle: () => void;
}

function SectionToggleButton({
  id,
  controlsId,
  ariaLabel,
  icon,
  label,
  compactLabel,
  hideLabelInCompact = true,
  isExpanded,
  onToggle,
}: SectionToggleButtonProps) {
  return (
    <button
      type="button"
      id={id}
      aria-expanded={isExpanded}
      aria-controls={controlsId}
      aria-label={ariaLabel}
      onClick={onToggle}
      className={cn(
        "flex cursor-pointer items-center text-xs transition-colors",
        PROMPT_STACK_INLAY_SEGMENT_CLASS,
        "hover:bg-state-hover",
        SEGMENT_SHRINK_CLASS,
        label !== null && label !== undefined ? "gap-1.5" : "gap-0",
        isExpanded ? "text-foreground" : "text-muted-foreground",
      )}
    >
      {icon}
      {label !== null && label !== undefined ? (
        <span
          className="min-w-0 truncate"
          data-promptbox-hide-compact={hideLabelInCompact ? "" : undefined}
        >
          {label}
        </span>
      ) : null}
      {hideLabelInCompact &&
      compactLabel !== null &&
      compactLabel !== undefined ? (
        <span className="min-w-0 truncate" data-promptbox-compact-label="">
          {compactLabel}
        </span>
      ) : null}
      <Icon
        name="ChevronDown"
        className={cn(
          "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-200",
          isExpanded && "rotate-180",
        )}
        aria-hidden="true"
      />
    </button>
  );
}

function shouldShowPullRequestAttentionLabel(
  pullRequest: ThreadPullRequest,
): boolean {
  return (
    pullRequest.attention === "checks_failed" ||
    pullRequest.attention === "changes_requested" ||
    pullRequest.attention === "review_requested" ||
    pullRequest.attention === "conflicts" ||
    pullRequest.attention === "blocked"
  );
}

const PromptBannerActionGroup = ({ children }: { children: ReactNode }) => (
  <div className="inline-flex overflow-hidden rounded">{children}</div>
);

const PromptBannerActionSegmentButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement>
>(function PromptBannerActionSegmentButton(
  { className, type = "button", ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        "px-1.5 py-0.5",
        PROMPT_BANNER_ACTION_SEGMENT_CLASS,
        className,
      )}
      {...props}
    />
  );
});

function PendingBannerActionButton({
  pending,
  label,
  pendingLabel,
  onClick,
}: {
  pending: boolean;
  label: string;
  pendingLabel: string;
  onClick: () => void;
}) {
  return (
    <PromptBannerActionButton
      onClick={onClick}
      disabled={pending}
      className="border-transparent bg-transparent shadow-none"
    >
      {pending ? pendingLabel : label}
    </PromptBannerActionButton>
  );
}

/** The one solid control in the banner: sends the agent a prompt to fix what blocks the pull request. */
function PullRequestFixButton({
  label,
  onFix,
}: {
  label: string;
  onFix: () => Promise<void> | void;
}) {
  const [sending, setSending] = useState(false);
  return (
    <button
      type="button"
      disabled={sending}
      onClick={() => {
        setSending(true);
        void Promise.resolve(onFix()).finally(() => setSending(false));
      }}
      className="cursor-pointer whitespace-nowrap rounded-full bg-foreground px-2.5 py-0.5 text-xs font-medium text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
    >
      {label}
    </button>
  );
}

const PULL_REQUEST_MERGE_ACTIONS: readonly {
  method: PullRequestMergeMethod;
  label: string;
}[] = [
  { method: "merge", label: "Merge" },
  { method: "squash", label: "Squash merge" },
  { method: "rebase", label: "Rebase and merge" },
];

function PullRequestMergeSplitButton({
  disabled,
  onConvertToDraft,
  onMerge,
  selectedMethod,
}: {
  disabled?: boolean;
  onConvertToDraft?: () => void;
  onMerge: (method: PullRequestMergeMethod) => void;
  selectedMethod: PullRequestMergeMethod;
}) {
  const selectedAction =
    PULL_REQUEST_MERGE_ACTIONS.find(
      (action) => action.method === selectedMethod,
    ) ?? PULL_REQUEST_MERGE_ACTIONS[0];
  return (
    <PromptBannerActionGroup>
      <PromptBannerActionSegmentButton
        disabled={Boolean(disabled)}
        onClick={() => onMerge(selectedAction.method)}
      >
        {selectedAction.label}
      </PromptBannerActionSegmentButton>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <PromptBannerActionSegmentButton
            disabled={Boolean(disabled)}
            className={cn(
              "inline-flex items-center px-1 data-[state=open]:bg-state-active data-[state=open]:text-foreground",
            )}
            aria-label="Choose pull request merge method"
          >
            <Icon name="ChevronDown" className="size-3" aria-hidden="true" />
          </PromptBannerActionSegmentButton>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={2}
          mobileTitle="Merge pull request"
        >
          {PULL_REQUEST_MERGE_ACTIONS.map((action) => (
            <DropdownMenuItem
              key={action.method}
              onSelect={() => onMerge(action.method)}
              textValue={action.label}
            >
              {action.label}
            </DropdownMenuItem>
          ))}
          {onConvertToDraft ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={onConvertToDraft}
                textValue="Convert to draft"
              >
                Convert to draft
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </PromptBannerActionGroup>
  );
}

function PullRequestBannerLink({
  pullRequest,
  hideLabelInCompact,
  showLabel,
  showStateLabel,
  onDismiss,
  isDismissing = false,
}: {
  pullRequest: ThreadPullRequest;
  hideLabelInCompact: boolean;
  showLabel: boolean;
  showStateLabel: boolean;
  onDismiss?: () => void;
  isDismissing?: boolean;
}) {
  const attentionDisplay = getPullRequestAttentionDisplay(pullRequest);
  const stateDisplay = PULL_REQUEST_STATE_DISPLAY[pullRequest.state];
  const handlePullRequestClick = useUrlAnchorClickHandler(pullRequest.url);
  const showAttentionLabel =
    showLabel && shouldShowPullRequestAttentionLabel(pullRequest);
  const link = (
    <a
      href={pullRequest.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={handlePullRequestClick}
      aria-label={`Pull request ${pullRequest.number}: ${attentionDisplay.label}`}
      className={cn(
        "flex items-center gap-1.5 text-xs text-muted-foreground no-underline transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
        PROMPT_STACK_INLAY_SEGMENT_CLASS,
        getPullRequestGithubCheckStatus(pullRequest) !== null
          ? "min-w-13"
          : "min-w-8",
        "overflow-hidden",
      )}
    >
      <PullRequestStatusPill
        pullRequest={pullRequest}
        className="h-4"
        stateIconClassName={
          onDismiss
            ? "transition-opacity duration-150 motion-reduce:transition-none group-hover/pr:opacity-0 pr-close-focus-visible:opacity-0"
            : undefined
        }
      />
      {showLabel ? (
        <span
          className="min-w-0 truncate"
          data-promptbox-hide-compact={hideLabelInCompact ? "" : undefined}
        >
          PR #{pullRequest.number}
          {showStateLabel && pullRequest.state !== "open"
            ? ` · ${stateDisplay.label}`
            : ""}
        </span>
      ) : null}
      {showAttentionLabel ? (
        <span className={cn("min-w-0 truncate", attentionDisplay.className)}>
          · {attentionDisplay.label}
        </span>
      ) : null}
    </a>
  );
  if (!onDismiss) {
    return link;
  }
  return (
    <div className="group/pr relative flex min-w-0 items-center">
      {link}
      <TooltipProvider delayDuration={500} skipDelayDuration={0}>
        <Tooltip
          delayDuration={500}
          open={isDismissing ? false : undefined}
        >
          <TooltipTrigger asChild>
            <button
              type="button"
              disabled={isDismissing}
              onClick={onDismiss}
              aria-label="Close PR popup"
              className={cn(
                "absolute left-1.5 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-0 transition-[opacity,background-color,color] duration-150 motion-reduce:transition-none",
                "group-hover/pr:opacity-100 hover:bg-state-hover hover:text-foreground",
                "[@media(hover:none)]:pointer-events-none",
                "focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              )}
            >
              <Icon name="X" className="size-3.5" aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent
            side="top"
            sideOffset={6}
            className="rounded-md border border-menu-border bg-menu-surface px-2 py-1 text-2xs text-popover-foreground shadow-menu"
          >
            Close PR popup
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}

function MinimalGitBanner({
  gitSection,
  isExpanded,
  onToggle,
  leading,
}: {
  gitSection: ThreadPromptGitSection;
  isExpanded: boolean;
  onToggle: () => void;
  leading?: ReactNode;
}) {
  const { changedFiles, mergeBase } = gitSection;
  const tally = toChangeTally(changedFiles.stats);
  const prefix = KIND_PREFIX[changedFiles.kind];
  const mergeBaseCandidates = mergeBase
    ? getMergeBaseBranchCandidateGroups({
        mergeBaseBranch: mergeBase.branch,
        mergeBaseBranchRef: mergeBase.branchRef,
        mergeBaseBranchOptions: mergeBase.options,
        remoteMergeBaseBranchOptions: mergeBase.remoteOptions,
      })
    : null;
  return (
    <section
      aria-label="Thread context before sending"
      // A `leading` that renders nothing leaves the banner as it is without one.
      className={cn(MINIMAL_GIT_BANNER_CLASS, leading ? "has-[[data-leading]:empty]:ml-auto has-[[data-leading]:empty]:w-fit" : "ml-auto w-fit")}
    >
      <div className="flex items-start">
        {leading ? <div data-leading="" className="min-w-0 flex-1">{leading}</div> : null}
        <button
          type="button"
          id={SECTION_IDS.git.toggle}
          aria-expanded={isExpanded}
          aria-controls={SECTION_IDS.git.body}
          aria-label={`Changed files: ${prefix}, ${formatChangeSummary(tally)}`}
          onClick={onToggle}
          className={cn(
            "ml-auto flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded px-1.5 text-2xs transition-[color,opacity]",
            isExpanded
              ? "text-foreground"
              : "text-muted-foreground opacity-75 hover:opacity-100",
          )}
        >
          {renderChangeTally(tally)}
          <Icon
            name="ChevronDown"
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform duration-200",
              isExpanded && "rotate-180",
            )}
            aria-hidden="true"
          />
        </button>
      </div>
      <AnimatedBody
        collapsedBorder="none"
        seamless
        id={SECTION_IDS.git.body}
        labelledBy={SECTION_IDS.git.toggle}
        isExpanded={isExpanded}
      >
        <div className="flex items-center gap-1.5 px-1 pb-1 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate">
            {prefix} ·{" "}
            {formatWorkspaceChangedFilesLabel(changedFiles.files.length)}
          </span>
          {mergeBase && mergeBaseCandidates ? (
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <Icon
                name="GitMerge"
                className="size-3 shrink-0"
                aria-hidden="true"
              />
              <BranchPicker
                value={mergeBase.branch}
                options={mergeBaseCandidates.options}
                remoteOptions={mergeBaseCandidates.remoteOptions}
                variant="minimal"
                emphasizeTriggerValue={false}
                loading={mergeBase.optionsLoading}
                onChange={mergeBase.onChange}
                onOpenChange={mergeBase.onPickerOpenChange}
                onSearchQueryChange={mergeBase.onSearchQueryChange}
                className="max-w-[10rem]"
                muted
                popoverAlign="end"
              />
            </span>
          ) : null}
        </div>
        <WorkspaceChangesList
          files={changedFiles.files}
          className="max-h-32 px-1 pb-1"
          onFileClick={(file) =>
            gitSection.onPromptBannerFileClick({ file, section: changedFiles })
          }
        />
      </AnimatedBody>
    </section>
  );
}

interface ReadOnlyContextBannerProps {
  iconName: IconName;
  statusAriaLabel: string;
  statusLabel: string;
  statusAction: ReactNode;
}

function ReadOnlyContextBanner({
  iconName,
  statusAriaLabel,
  statusLabel,
  statusAction,
}: ReadOnlyContextBannerProps) {
  return (
    <PromptStackCard
      ariaLabel="Thread context before sending"
      className={CONTEXT_BANNER_CARD_CLASS}
    >
      <div className={CONTEXT_BANNER_ROW_CLASS}>
        <div
          className={cn(
            "flex min-w-0 items-center gap-1.5 text-xs",
            PROMPT_STACK_INLAY_SEGMENT_CLASS,
          )}
          role="status"
          aria-label={statusAriaLabel}
        >
          <Icon
            name={iconName}
            className="size-3.5 shrink-0"
            aria-hidden="true"
          />
          <span className="min-w-0 truncate" aria-hidden="true">
            {statusLabel}
          </span>
        </div>
        {statusAction ? (
          <BannerActionSlot>{statusAction}</BannerActionSlot>
        ) : null}
      </div>
    </PromptStackCard>
  );
}

export function ThreadPromptContextBanner({
  gitSection,
  gitSectionPending,
  archivedSection,
  environmentGoneSection,
  pullRequestSection,
  expandedSection,
  onToggleSection,
  leading,
  archivedContext,
}: ThreadPromptContextBannerProps) {
  const pullRequestKey = pullRequestSection
    ? `${pullRequestSection.pullRequest.url}#${pullRequestSection.pullRequest.number}`
    : null;
  const [dismissingPrKey, setDismissingPrKey] = useState<string | null>(null);
  const dismissTimerRef = useRef<number | null>(null);
  const isDismissingPullRequest =
    pullRequestKey !== null && dismissingPrKey === pullRequestKey;

  useEffect(() => {
    return () => {
      if (dismissTimerRef.current !== null) {
        window.clearTimeout(dismissTimerRef.current);
        dismissTimerRef.current = null;
      }
    };
  }, [pullRequestKey]);

  if (archivedSection || environmentGoneSection) {
    const environmentGone = environmentGoneSection !== null;
    const environmentGoneCopy = environmentGoneSection
      ? ENVIRONMENT_GONE_STATUS_COPY[environmentGoneSection.status]
      : null;
    const banner = (
      <ReadOnlyContextBanner
        iconName={environmentGone ? "CircleX" : "Archive"}
        statusAriaLabel={
          environmentGoneCopy?.ariaLabel ?? ARCHIVED_THREAD_STATUS_LABEL
        }
        statusLabel={environmentGoneCopy?.label ?? ARCHIVED_THREAD_STATUS_LABEL}
        statusAction={
          archivedSection?.onUnarchive && !environmentGone ? (
            <PendingBannerActionButton
              pending={Boolean(archivedSection.unarchivePending)}
              label="Unarchive"
              pendingLabel="Unarchiving..."
              onClick={archivedSection.onUnarchive}
            />
          ) : null
        }
      />
    );
    return (
      <>
        {leading}
        {archivedSection && !environmentGone && archivedContext ? (
          <div className="flex min-w-0 items-center">
            <div
              // Same left edge as the composer's footer. Opacity only: hover must not change layout.
              className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden pl-[15px] opacity-55 transition-opacity duration-200 focus-within:opacity-100 hover:opacity-100 motion-reduce:transition-none [&_[data-promptbox-hide-branch-compact]]:hidden"
              data-promptbox-hide-compact=""
            >
              {archivedContext}
            </div>
            {banner}
          </div>
        ) : (
          banner
        )}
      </>
    );
  }
  if (gitSectionPending) {
    return leading ?? null;
  }
  const showGit = gitSection !== null;
  const showPullRequest = pullRequestSection !== null;
  if (!showGit && !showPullRequest) {
    return leading ?? null;
  }
  const visibleSegmentCount = Number(showPullRequest) + Number(showGit);
  const hasSingleVisibleSegment = visibleSegmentCount === 1;
  const isPullRequestAndGitOnly =
    showPullRequest && showGit && visibleSegmentCount === 2;
  const isGitExpanded = expandedSection === "git" && showGit;
  const gitTally = showGit
    ? toChangeTally(gitSection.changedFiles.stats)
    : null;
  const gitSummaryText = gitTally ? formatChangeSummary(gitTally) : "";
  const gitSummaryPrefix = showGit
    ? KIND_PREFIX[gitSection.changedFiles.kind]
    : "";
  const gitSummary: ReactNode =
    showGit && gitTally ? (
      <>
        {gitSummaryPrefix} · {renderChangeSummary(gitTally)}
      </>
    ) : null;

  const pullRequest = pullRequestSection?.pullRequest ?? null;
  const onPullRequestDismiss = pullRequestSection?.onDismiss;
  const handlePullRequestDismiss = onPullRequestDismiss
    ? () => {
        if (isDismissingPullRequest) return;
        const prefersReducedMotion =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!hasSingleVisibleSegment || prefersReducedMotion || !pullRequestKey) {
          onPullRequestDismiss();
          return;
        }
        setDismissingPrKey(pullRequestKey);
        dismissTimerRef.current = window.setTimeout(() => {
          dismissTimerRef.current = null;
          onPullRequestDismiss();
        }, 160);
      }
    : undefined;
  const showPullRequestLabel =
    hasSingleVisibleSegment || isPullRequestAndGitOnly;
  const pullRequestActions = pullRequestSection?.actions;
  const pullRequestFix = pullRequest ? getPullRequestFix(pullRequest) : null;
  const onPullRequestFix = pullRequestActions?.onFix;
  const pullRequestFixButton =
    pullRequestFix && onPullRequestFix ? (
      <PullRequestFixButton
        label={pullRequestFix.label}
        onFix={() => onPullRequestFix(pullRequestFix.prompt)}
      />
    ) : null;
  const pullRequestStateButton =
    pullRequest && pullRequestActions ? (
      pullRequest.state === "draft" && pullRequestActions.onMarkReady ? (
        <PendingBannerActionButton
          pending={Boolean(pullRequestActions.isPending)}
          label="Mark ready"
          pendingLabel="Marking..."
          onClick={pullRequestActions.onMarkReady}
        />
      ) : pullRequest.state === "open" &&
        pullRequest.mergeability.state === "mergeable" &&
        pullRequestActions.onMerge ? (
        <PullRequestMergeSplitButton
          disabled={pullRequestActions.isPending}
          onConvertToDraft={pullRequestActions.onConvertToDraft}
          onMerge={pullRequestActions.onMerge}
          selectedMethod={pullRequestActions.selectedMergeMethod ?? "merge"}
        />
      ) : null
    ) : null;
  const pullRequestAction =
    pullRequestFixButton || pullRequestStateButton ? (
      <BannerActionSlot>
        {pullRequestFixButton}
        {pullRequestStateButton}
      </BannerActionSlot>
    ) : null;

  const compactContextBanner =
    hasSingleVisibleSegment && showGit ? (
      <MinimalGitBanner
        gitSection={gitSection}
        isExpanded={isGitExpanded}
        onToggle={() => onToggleSection("git")}
        leading={leading}
      />
    ) : visibleSegmentCount > 0 ? (
      <PromptStackCard
        ariaLabel="Thread context before sending"
        className={cn(
          CONTEXT_BANNER_CARD_CLASS,
          "transition-[transform,opacity] duration-150 ease-in motion-reduce:transition-none",
          isDismissingPullRequest &&
            "pointer-events-none translate-y-full opacity-0",
        )}
      >
        <div className={CONTEXT_BANNER_ROW_CLASS}>
          {showPullRequest && pullRequest ? (
            <PullRequestBannerLink
              pullRequest={pullRequest}
              hideLabelInCompact={!hasSingleVisibleSegment}
              showLabel={showPullRequestLabel}
              showStateLabel={hasSingleVisibleSegment}
              onDismiss={handlePullRequestDismiss}
              isDismissing={isDismissingPullRequest}
            />
          ) : null}
          {showGit && gitSummary ? (
            <SectionToggleButton
              id={SECTION_IDS.git.toggle}
              controlsId={SECTION_IDS.git.body}
              icon={
                <Icon
                  name="FileDiff"
                  className="size-3.5 shrink-0"
                  aria-hidden="true"
                />
              }
              label={gitSummary}
              compactLabel={gitTally ? renderChangeSummary(gitTally) : null}
              hideLabelInCompact={visibleSegmentCount > 2}
              ariaLabel={`Changed files: ${gitSummaryPrefix}, ${gitSummaryText}`}
              isExpanded={isGitExpanded}
              onToggle={() => onToggleSection("git")}
            />
          ) : null}
          {pullRequestAction}
        </div>
        {showGit ? (
          <AnimatedBody
            collapsedBorder="reserve"
            id={SECTION_IDS.git.body}
            labelledBy={SECTION_IDS.git.toggle}
            isExpanded={isGitExpanded}
          >
            <WorkspaceChangesList
              files={gitSection.changedFiles.files}
              className="max-h-32 px-3 pb-2 pt-1"
              onFileClick={(file) =>
                gitSection.onPromptBannerFileClick({
                  file,
                  section: gitSection.changedFiles,
                })
              }
            />
          </AnimatedBody>
        ) : null}
      </PromptStackCard>
    ) : null;

  const leadingNode = hasSingleVisibleSegment && showGit ? null : leading;
  if (leadingNode && compactContextBanner) {
    return (
      <div className="contents">
        {leadingNode}
        {compactContextBanner}
      </div>
    );
  }

  return leadingNode ?? compactContextBanner;
}
