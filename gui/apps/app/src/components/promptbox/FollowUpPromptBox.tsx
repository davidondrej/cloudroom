import type { IconName } from "@cloudroom/shared-ui/icon";
import { OverlayTriggerHiddenContext } from "@cloudroom/shared-ui/overlay-trigger";
import type { FollowUpSubmitMode } from "@cloudroom/client-core";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type {
  PromptTextMention,
  ThreadRuntimeDisplayStatus,
  ThreadTimelineActivePromptMode,
} from "@cloudroom/domain";
import type { ComposerView, PluginComposerScope } from "@cloudroom/plugin-sdk";
import type { ComposerTextEffectSource } from "@/lib/composer/registry";
import { modifierSubmitShortcutLabel } from "./modifier-submit-shortcut";
import { isKeyboardFocusTarget } from "@/components/layout/useMobileVisualViewportHeight";
import { ComposerBannersSlot } from "@/components/plugin/PluginComposerBanners";
import {
  PluginComposerHostProvider,
  PluginComposerViewProvider,
  type PluginComposerHost,
  usePluginComposerHostDraft,
  usePluginComposerViewModel,
} from "@/components/plugin/plugin-composer-host";
import {
  ComposerExtensionHost,
  useComposerExtensionController,
} from "@/components/plugin/ComposerExtensionHost";
import {
  DEFAULT_COMPOSER_SCOPE,
  PromptBoxInternal,
  promptFastModeCommand,
  promptModelShortcuts,
  type AttachmentsConfig,
  type HistoryConfig,
  type PromptBoxAction,
  type PromptBoxHandle,
  type TypeaheadConfig,
} from "@/components/promptbox/PromptBoxInternal";
import { usePromptModePermissionDisplay } from "@/components/promptbox/usePromptModePermissionDisplay";
import { usePromptVoice } from "@/components/promptbox/usePromptVoice";
import type { PromptVoiceTarget } from "@/hooks/useUnsentVoice";
import type { FeatureUsageExecution } from "@/lib/feature-usage";
import { PermissionModePicker } from "@/components/pickers/PermissionModePicker";
import {
  ExecutionControls,
  type ExecutionControlsProps,
  type ExecutionPermissionConfig,
} from "@/components/promptbox/ExecutionControls";
import { useBottomAnchoredScroll } from "@/components/ui/bottom-anchored-scroll-body.js";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { usePointerCoarse } from "@cloudroom/shared-ui/hooks/use-pointer-coarse";
import { ThreadTimelineScrollToBottomButton } from "@/views/thread-detail/ThreadTimelineScrollToBottomButton";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import {
  ThreadContextWindowIndicator,
  type ThreadContextWindowActions,
} from "@/components/thread/timeline";
import { PROMPT_STACK_TRACK_CLASS } from "@/components/promptbox/banner/PromptStackCard";

type PromptBoxWithScrollAnchorProps = ComponentProps<
  typeof PromptBoxInternal
> & {
  scrollToBottomOnModifierSubmit?: boolean;
  scrollToBottomOnSubmit?: boolean;
};

function PromptBoxWithScrollAnchor({
  onSubmit,
  scrollToBottomOnModifierSubmit = true,
  scrollToBottomOnSubmit = true,
  submission,
  ...promptBoxProps
}: PromptBoxWithScrollAnchorProps) {
  const bottomAnchor = useBottomAnchoredScroll();
  const handleSubmit = () => {
    onSubmit();
    if (scrollToBottomOnSubmit) {
      bottomAnchor?.scrollToBottom();
    }
  };
  const handleModifierSubmit =
    submission?.onModifierSubmit === undefined
      ? undefined
      : () => {
          submission.onModifierSubmit?.();
          if (scrollToBottomOnModifierSubmit) {
            bottomAnchor?.scrollToBottom();
          }
        };
  const anchoredSubmission =
    submission === undefined
      ? undefined
      : {
          ...submission,
          ...(handleModifierSubmit
            ? { onModifierSubmit: handleModifierSubmit }
            : {}),
        };
  return (
    <PromptBoxInternal
      {...promptBoxProps}
      onSubmit={handleSubmit}
      submission={anchoredSubmission}
    />
  );
}

// Constant so cards above the composer never resize the text area.
const FOLLOW_UP_PROMPT_BOX_MIN_HEIGHT = 52;
const COMPOSER_CONTROL_SELECTOR = "button, [role='button'], [aria-haspopup]";
const COMPOSER_OVERLAY_TRIGGER_SELECTOR = "[aria-haspopup]";
const OPEN_COMPOSER_OVERLAY_TRIGGER_SELECTOR = `${COMPOSER_OVERLAY_TRIGGER_SELECTOR}[aria-expanded="true"]`;
const MOBILE_KEYBOARD_VIEWPORT_MIN_DELTA_PX = 80;
const MOBILE_FOCUS_EXPANSION_FALLBACK_MS = 350;
const MOBILE_KEYBOARD_DISMISSAL_FALLBACK_MS = 750;

export type { FollowUpSubmitMode } from "@cloudroom/client-core";

export interface FollowUpComposerProps {
  history: HistoryConfig;
  isFollowUpSubmitting: boolean;
  message: string;
  mentionRanges: readonly PromptTextMention[];
  onChangeMessage: (value: string, mentionRanges: PromptTextMention[]) => void;
  onModifierSubmit: () => void;
  onHardQueueSubmit?: () => void;
  onSubmit: () => void;
  onEscape?: () => void;
  submitLabel?: string;
  submitIcon?: IconName;
  submitTitle?: string;
  compactPromptPlaceholder: string;
  promptPlaceholder: string;
  promptPlaceholderHint?: string;
  ghostText?: string | null;
  onGhostText?: (action: "shown" | "accepted") => void;
  canModifierSubmit: boolean;
  steerActiveThreadOnEnter: boolean;
  submitMode: FollowUpSubmitMode;
  threadRuntimeDisplayStatus: ThreadRuntimeDisplayStatus;
  /** The chat voice recordings belong to: where their text lands, and how it is sent, after the user leaves. */
  voiceTarget?: PromptVoiceTarget;
}

type ContextWindowUsage = ComponentProps<
  typeof ThreadContextWindowIndicator
>["usage"];

export interface FollowUpPromptBoxProps {
  id?: string;
  attachments: AttachmentsConfig;
  stack: ReactNode | null;
  header?: ReactNode;
  submitBlockedReason?: string | null;
  activePromptMode?: ThreadTimelineActivePromptMode | null;
  composer: FollowUpComposerProps | null;
  environmentSummary: ReactNode | null;
  contextWindowUsage: ContextWindowUsage | null;
  contextWindowNote?: string | undefined;
  contextWindowActions?: ThreadContextWindowActions | undefined;
  execution: ExecutionControlsProps;
  threadProviderId?: string | undefined;
  cloudShortcutModels?: readonly string[] | undefined;
  permission: ExecutionPermissionConfig;
  executionReadOnly?: boolean;
  hideExecutionControls?: boolean;
  permissionReadOnly?: boolean;
  permissionInToolbar?: boolean;
  typeahead: TypeaheadConfig;
  promptActions?: readonly PromptBoxAction[];
  suppressPluginComposerCustomizations?: boolean;
  pluginComposerHost?: PluginComposerHost | null;
  pluginComposerScope?: PluginComposerScope | null;
  textEffects?: readonly ComposerTextEffectSource[];
  collapseResetKey: string | number;
  focusEndKey?: string | number;
  isPrimaryComposer?: boolean;
  showScrollToBottomButton?: boolean;
  pendingInteraction?: ReactNode;
  telemetryExecution?: FeatureUsageExecution;
}

type FollowUpPromptBoxWithComposerProps = Omit<
  FollowUpPromptBoxProps,
  "composer"
> & {
  composer: FollowUpComposerProps;
};

function FollowUpPromptBoxStackOnly({
  stack,
  pluginComposerHost,
  pluginComposerScope,
}: Pick<
  FollowUpPromptBoxProps,
  "stack" | "pluginComposerHost" | "pluginComposerScope"
>) {
  const composerScope =
    pluginComposerScope ?? pluginComposerHost?.scope ?? null;
  const hostDraft = usePluginComposerHostDraft(pluginComposerHost ?? null);
  const composerView = usePluginComposerViewModel({
    scope: composerScope ?? DEFAULT_COMPOSER_SCOPE,
    layout: "expanded",
    text: hostDraft?.text ?? "",
    attachmentCount: hostDraft?.attachments.length ?? 0,
    isRunning: false,
    isSubmitting: false,
  });
  if (!stack && !composerScope) {
    return null;
  }
  return (
    <PluginComposerViewProvider value={composerView}>
      <PluginComposerHostProvider value={pluginComposerHost ?? null}>
        <div data-promptbox-shell="" className="space-y-2">
          <div className={`grid gap-2 ${PROMPT_STACK_TRACK_CLASS}`}>
            {composerScope ? (
              <ComposerBannersSlot>{stack}</ComposerBannersSlot>
            ) : (
              stack
            )}
          </div>
        </div>
      </PluginComposerHostProvider>
    </PluginComposerViewProvider>
  );
}

function FollowUpPromptBoxWithComposer({
  id,
  attachments,
  stack,
  header,
  submitBlockedReason = null,
  activePromptMode = null,
  composer,
  environmentSummary,
  contextWindowUsage,
  contextWindowNote,
  contextWindowActions,
  execution,
  threadProviderId,
  cloudShortcutModels,
  permission,
  executionReadOnly,
  hideExecutionControls = false,
  permissionReadOnly,
  permissionInToolbar = false,
  typeahead,
  promptActions,
  suppressPluginComposerCustomizations,
  pluginComposerHost,
  pluginComposerScope,
  textEffects,
  collapseResetKey,
  focusEndKey,
  isPrimaryComposer = true,
  showScrollToBottomButton = true,
  pendingInteraction = null,
  telemetryExecution = "local",
}: FollowUpPromptBoxWithComposerProps) {
  const submitMode = composer.submitMode;
  const hasPendingInteraction =
    pendingInteraction !== null && pendingInteraction !== undefined;
  const isStopping = submitMode.kind === "queue-while-stopping";
  const canQueueFollowUp = submitMode.kind === "queue" || isStopping;
  const canSubmit = submitMode.kind === "ready" || canQueueFollowUp;
  const isLoadingExecutionOptions =
    submitMode.kind === "blocked" &&
    submitMode.reason === "loading-execution-options";
  const isLoadingPendingInteractions =
    submitMode.kind === "blocked" &&
    submitMode.reason === "loading-pending-interactions";
  const isUnavailable =
    submitMode.kind === "blocked" && submitMode.reason === "unavailable";
  const onStopRuntime =
    submitMode.kind === "queue" ? submitMode.onStop : undefined;
  const canStopRuntime = onStopRuntime !== undefined;
  const attachmentCount = attachments.items?.length ?? 0;
  const composerScope =
    pluginComposerScope ?? pluginComposerHost?.scope ?? null;
  const [composerLayout, setComposerLayout] =
    useState<ComposerView["layout"]>("expanded");
  const composerView = usePluginComposerViewModel({
    scope: composerScope ?? DEFAULT_COMPOSER_SCOPE,
    layout: composerLayout,
    text: composer.message,
    attachmentCount,
    isRunning: canStopRuntime || isStopping,
    isSubmitting: composer.isFollowUpSubmitting,
  });
  const promptBoxRef = useRef<PromptBoxHandle>(null);
  const paneContext = useOptionalPaneContext();
  const isFocusedPane = paneContext?.isFocused ?? true;
  const focusDefault = useCallback(() => {
    promptBoxRef.current?.focusEnd();
    return promptBoxRef.current !== null;
  }, []);
  const attachFiles = useCallback((files: File[]) => {
    promptBoxRef.current?.attachFiles(files);
  }, []);
  const voice = usePromptVoice(promptBoxRef, composer.voiceTarget, telemetryExecution);
  const isCompactViewport = useIsCompactViewport();
  const isPointerCoarse = usePointerCoarse();
  const composerInteractionRef = useRef<HTMLDivElement>(null);
  const interactionExpandedRef = useRef(false);
  const pendingFocusExpansionCleanupRef = useRef<(() => void) | null>(null);
  const pendingFocusLossCleanupRef = useRef<(() => void) | null>(null);
  const deferredControlFocusLossRef = useRef<(() => void) | null>(null);
  const pressedComposerControlRef = useRef(false);
  const pressedComposerControlCleanupRef = useRef<(() => void) | null>(null);
  const [isInteractionExpanded, setIsInteractionExpanded] = useState(false);
  const [widePromptBoxCollapsedFor, setWidePromptBoxCollapsedFor] = useState<
    string | number | null
  >(null);
  const isWidePromptBoxCollapsed =
    widePromptBoxCollapsedFor === collapseResetKey;
  const isPromptBoxCompact =
    isWidePromptBoxCollapsed || (isCompactViewport && !isInteractionExpanded);
  const compactConfig = useMemo(
    () =>
      isCompactViewport || isWidePromptBoxCollapsed
        ? {
            isCompact: isPromptBoxCompact,
            placeholder: composer.compactPromptPlaceholder,
          }
        : undefined,
    [
      composer.compactPromptPlaceholder,
      isCompactViewport,
      isPromptBoxCompact,
      isWidePromptBoxCollapsed,
    ],
  );
  const setInteractionExpanded = useCallback((nextExpanded: boolean) => {
    if (interactionExpandedRef.current === nextExpanded) return;
    interactionExpandedRef.current = nextExpanded;
    promptBoxRef.current?.captureHeightForLayoutChange();
    setIsInteractionExpanded(nextExpanded);
  }, []);
  const cancelPendingFocusExpansion = useCallback(() => {
    pendingFocusExpansionCleanupRef.current?.();
    pendingFocusExpansionCleanupRef.current = null;
  }, []);
  const cancelPendingFocusLoss = useCallback(() => {
    deferredControlFocusLossRef.current = null;
    const cleanup = pendingFocusLossCleanupRef.current;
    pendingFocusLossCleanupRef.current = null;
    cleanup?.();
  }, []);
  const cancelPressedComposerControl = useCallback(() => {
    const cleanup = pressedComposerControlCleanupRef.current;
    pressedComposerControlCleanupRef.current = null;
    cleanup?.();
  }, []);
  const handleComposerPointerDown = useCallback(
    (event: ReactPointerEvent) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        !target.closest(COMPOSER_CONTROL_SELECTOR)
      ) {
        return;
      }

      cancelPendingFocusExpansion();
      cancelPendingFocusLoss();
      cancelPressedComposerControl();
      pressedComposerControlRef.current = true;
      let releaseTimeout: number | null = null;
      const removeReleaseListeners = () => {
        window.removeEventListener("pointerup", finishRelease, true);
        window.removeEventListener("pointercancel", finishRelease, true);
      };
      const finishRelease = () => {
        removeReleaseListeners();
        releaseTimeout = window.setTimeout(() => {
          releaseTimeout = null;
          pressedComposerControlRef.current = false;
          pressedComposerControlCleanupRef.current = null;
          const resumeFocusLoss = deferredControlFocusLossRef.current;
          deferredControlFocusLossRef.current = null;
          resumeFocusLoss?.();
        });
      };
      const cleanup = () => {
        removeReleaseListeners();
        if (releaseTimeout !== null) {
          window.clearTimeout(releaseTimeout);
        }
        pressedComposerControlRef.current = false;
      };

      window.addEventListener("pointerup", finishRelease, {
        capture: true,
        once: true,
      });
      window.addEventListener("pointercancel", finishRelease, {
        capture: true,
        once: true,
      });
      pressedComposerControlCleanupRef.current = cleanup;
    },
    [
      cancelPendingFocusExpansion,
      cancelPendingFocusLoss,
      cancelPressedComposerControl,
    ],
  );
  const handleComposerFocus = useCallback(
    (event: ReactFocusEvent) => {
      cancelPendingFocusLoss();
      if (pressedComposerControlRef.current) return;
      setWidePromptBoxCollapsedFor(null);
      if (interactionExpandedRef.current) return;
      if (
        !isCompactViewport ||
        !isPointerCoarse ||
        !isKeyboardFocusTarget(event.target) ||
        !window.visualViewport
      ) {
        setInteractionExpanded(true);
        return;
      }
      if (pendingFocusExpansionCleanupRef.current) return;

      const visualViewport = window.visualViewport;
      const initialViewportHeight = visualViewport.height;
      let animationFrame: number | null = null;
      let fallbackTimeout: number | null = null;
      let hasFinished = false;
      const removeSignals = () => {
        visualViewport.removeEventListener("resize", handleViewportResize);
        if (fallbackTimeout !== null) {
          window.clearTimeout(fallbackTimeout);
          fallbackTimeout = null;
        }
      };
      const cleanup = () => {
        removeSignals();
        if (animationFrame !== null) {
          window.cancelAnimationFrame(animationFrame);
          animationFrame = null;
        }
      };
      const finishExpansion = () => {
        if (hasFinished) return;
        hasFinished = true;
        removeSignals();
        animationFrame = window.requestAnimationFrame(() => {
          animationFrame = null;
          pendingFocusExpansionCleanupRef.current = null;
          setInteractionExpanded(true);
        });
      };
      const handleViewportResize = () => {
        if (
          initialViewportHeight - visualViewport.height <
          MOBILE_KEYBOARD_VIEWPORT_MIN_DELTA_PX
        ) {
          return;
        }
        finishExpansion();
      };

      visualViewport.addEventListener("resize", handleViewportResize);
      fallbackTimeout = window.setTimeout(
        finishExpansion,
        MOBILE_FOCUS_EXPANSION_FALLBACK_MS,
      );
      pendingFocusExpansionCleanupRef.current = cleanup;
    },
    [
      cancelPendingFocusLoss,
      isCompactViewport,
      isPointerCoarse,
      setInteractionExpanded,
    ],
  );
  const scheduleCollapseAfterFocusLoss = useCallback(
    (event: ReactFocusEvent) => {
      cancelPendingFocusLoss();
      const dismissedKeyboard = isKeyboardFocusTarget(event.target);
      const scheduleFocusLoss = () => {
        const frame = window.requestAnimationFrame(checkFocusLoss);
        pendingFocusLossCleanupRef.current = () => {
          window.cancelAnimationFrame(frame);
        };
      };
      const checkFocusLoss = () => {
        pendingFocusLossCleanupRef.current = null;
        const composerElement = composerInteractionRef.current;
        if (!composerElement) return;

        if (composerElement.contains(document.activeElement)) return;

        if (pressedComposerControlRef.current) {
          deferredControlFocusLossRef.current = scheduleFocusLoss;
          return;
        }

        if (
          composerElement.querySelector(OPEN_COMPOSER_OVERLAY_TRIGGER_SELECTOR)
        ) {
          return;
        }

        const collapse = () => {
          cancelPendingFocusExpansion();
          setInteractionExpanded(false);
        };
        const focusSettledOnDocument =
          document.activeElement === document.body ||
          document.activeElement === document.documentElement;
        const visualViewport = window.visualViewport;
        if (
          !dismissedKeyboard ||
          !focusSettledOnDocument ||
          !isCompactViewport ||
          !isPointerCoarse ||
          !visualViewport
        ) {
          collapse();
          return;
        }

        const keyboardViewportHeight = visualViewport.height;
        let fallbackTimeout: number | null = null;
        let hasFinished = false;
        const cleanup = () => {
          visualViewport.removeEventListener("resize", handleViewportResize);
          if (fallbackTimeout !== null) {
            window.clearTimeout(fallbackTimeout);
            fallbackTimeout = null;
          }
        };
        const finishCollapse = () => {
          if (hasFinished) return;
          hasFinished = true;
          cleanup();
          pendingFocusLossCleanupRef.current = null;
          collapse();
        };
        const handleViewportResize = () => {
          if (
            visualViewport.height - keyboardViewportHeight <
            MOBILE_KEYBOARD_VIEWPORT_MIN_DELTA_PX
          ) {
            return;
          }
          finishCollapse();
        };

        visualViewport.addEventListener("resize", handleViewportResize);
        fallbackTimeout = window.setTimeout(
          finishCollapse,
          MOBILE_KEYBOARD_DISMISSAL_FALLBACK_MS,
        );
        pendingFocusLossCleanupRef.current = cleanup;
      };
      scheduleFocusLoss();
    },
    [
      cancelPendingFocusExpansion,
      cancelPendingFocusLoss,
      isCompactViewport,
      isPointerCoarse,
      setInteractionExpanded,
    ],
  );
  const collapseWidePromptBox = useCallback(() => {
    cancelPendingFocusExpansion();
    cancelPendingFocusLoss();
    interactionExpandedRef.current = false;
    setIsInteractionExpanded(false);
    setWidePromptBoxCollapsedFor(collapseResetKey);
  }, [cancelPendingFocusExpansion, cancelPendingFocusLoss, collapseResetKey]);
  const collapseIfFocused = useCallback(() => {
    const activeElement = document.activeElement;
    if (
      !(activeElement instanceof HTMLElement) ||
      !composerInteractionRef.current?.contains(activeElement)
    ) {
      return false;
    }
    promptBoxRef.current?.captureHeightForLayoutChange();
    activeElement.blur();
    collapseWidePromptBox();
    return true;
  }, [collapseWidePromptBox]);
  const extensionController = useComposerExtensionController({
    host: pluginComposerHost ?? null,
    view: composerView,
    isFocused: isFocusedPane,
    isPrimary: isPrimaryComposer,
    listed: suppressPluginComposerCustomizations !== true,
    collapseIfFocused,
    focusDefault,
    attachFiles: attachments.onAttachFiles ? attachFiles : undefined,
  });
  useEffect(
    () => () => {
      cancelPendingFocusExpansion();
      cancelPendingFocusLoss();
      cancelPressedComposerControl();
    },
    [
      cancelPendingFocusExpansion,
      cancelPendingFocusLoss,
      cancelPressedComposerControl,
    ],
  );
  const steerOnPrimarySubmit =
    submitMode.kind === "queue" && composer.steerActiveThreadOnEnter;
  const isSteeringWhenReady =
    steerOnPrimarySubmit &&
    (composer.threadRuntimeDisplayStatus === "provisioning" ||
      composer.threadRuntimeDisplayStatus === "starting");
  const onPrimarySubmit = steerOnPrimarySubmit
    ? composer.onModifierSubmit
    : composer.onSubmit;
  const onModifierSubmit = composer.canModifierSubmit
    ? steerOnPrimarySubmit
      ? composer.onSubmit
      : composer.onModifierSubmit
    : undefined;
  const modifierSubmitHint = (action: "queue" | "steer"): string =>
    onModifierSubmit ? `, ${modifierSubmitShortcutLabel()} to ${action}` : "";
  const executionControlsDisabled =
    (executionReadOnly ?? false) ||
    hideExecutionControls ||
    hasPendingInteraction;
  const executionCommandsEnabled =
    !execution.disabled &&
    !executionControlsDisabled &&
    !isLoadingExecutionOptions &&
    !execution.model.isLoading &&
    !execution.model.loadFailed;
  const canSwitchModel =
    executionCommandsEnabled &&
    !execution.lockModelSelection &&
    (composer.threadRuntimeDisplayStatus === "idle" || composer.threadRuntimeDisplayStatus === "error") &&
    submitMode.kind === "ready" &&
    !composer.isFollowUpSubmitting;
  const { permissionDisplayOverride, permissionPickerDisabledByPlanMode } =
    usePromptModePermissionDisplay({
      execution,
      value: composer.message,
      mentionRanges: composer.mentionRanges,
      activePromptMode,
    });
  const permissionReadOnlyResolved =
    (permissionReadOnly ?? false) || hasPendingInteraction;
  const permissionPickerDisabled =
    permissionReadOnlyResolved || permissionPickerDisabledByPlanMode;
  const permissionControl = useMemo(
    () => (
      <PermissionModePicker
        value={permission.value}
        options={permission.options}
        onChange={permission.onChange}
        supported={permission.supported}
        telemetryExecution={telemetryExecution}
        disabled={permissionPickerDisabled}
        showChevronWhenDisabled={permissionPickerDisabledByPlanMode}
        displayOverride={permissionDisplayOverride}
        className="h-6"
      />
    ),
    [
      permission.onChange,
      permission.options,
      permission.supported,
      permission.value,
      permissionDisplayOverride,
      permissionPickerDisabledByPlanMode,
      permissionPickerDisabled,
      telemetryExecution,
    ],
  );
  const footerStart = useMemo(
    () => (
      <>
        {hideExecutionControls ? null : (
          <ExecutionControls
            {...execution}
            disabled={execution.disabled || executionControlsDisabled}
          />
        )}
        {permissionInToolbar ? (
          <div className="ml-auto flex shrink-0 items-center">
            {permissionControl}
          </div>
        ) : null}
      </>
    ),
    [
      execution,
      executionControlsDisabled,
      hideExecutionControls,
      permissionControl,
      permissionInToolbar,
    ],
  );
  const fastModeCommand = useMemo(
    () =>
      executionCommandsEnabled
        ? promptFastModeCommand(execution.serviceTier)
        : undefined,
    [execution.serviceTier, executionCommandsEnabled],
  );
  const modelShortcutCommands = useMemo(
    () =>
      canSwitchModel && threadProviderId
        ? promptModelShortcuts(execution, {
            providerId: threadProviderId,
            models:
              cloudShortcutModels ??
              [...execution.model.options, ...execution.model.moreOptions].map(
                ({ value }) => value,
              ),
          })
        : undefined,
    [canSwitchModel, cloudShortcutModels, execution, threadProviderId],
  );
  const composerBody = (
    <div
      ref={composerInteractionRef}
      className="relative z-20"
      data-follow-up-composer=""
      data-follow-up-composer-expanded={isInteractionExpanded ? "" : undefined}
      hidden={hasPendingInteraction}
      onBlurCapture={scheduleCollapseAfterFocusLoss}
      onFocusCapture={handleComposerFocus}
      onPointerDownCapture={handleComposerPointerDown}
    >
      <PromptBoxWithScrollAnchor
        id={id}
        autoFocus={!(paneContext?.isHidden ?? false)}
        promptBoxRef={promptBoxRef}
        voice={voice}
        minHeight={FOLLOW_UP_PROMPT_BOX_MIN_HEIGHT}
        value={composer.message}
        mentionRanges={composer.mentionRanges}
        onChange={composer.onChangeMessage}
        onSubmit={onPrimarySubmit}
        onEscape={composer.onEscape}
        blurOnPointerSubmit={isCompactViewport && isPointerCoarse}
        textEffects={textEffects}
        onComposerLayoutChange={setComposerLayout}
        scrollToBottomOnSubmit={
          submitMode.kind !== "queue" || steerOnPrimarySubmit
        }
        scrollToBottomOnModifierSubmit={!steerOnPrimarySubmit}
        history={composer.history}
        focusEndKey={focusEndKey}
        placeholder={
          isCompactViewport
            ? composer.compactPromptPlaceholder
            : composer.promptPlaceholder
        }
        placeholderHint={
          isCompactViewport ? undefined : composer.promptPlaceholderHint
        }
        ghostText={composer.ghostText}
        onGhostText={composer.onGhostText}
        containerCompactPlaceholder={
          isPointerCoarse && composer.ghostText
            ? composer.ghostText
            : composer.compactPromptPlaceholder
        }
        heightAnimationKey={isInteractionExpanded ? "expanded" : "compact"}
        mentionMenuPlacement="top"
        header={header}
        submission={{
          label: composer.submitLabel,
          icon: composer.submitIcon,
          onStop: onStopRuntime,
          isSubmitting: composer.isFollowUpSubmitting,
          disabled:
            submitBlockedReason !== null ||
            !canSubmit ||
            composer.isFollowUpSubmitting ||
            (steerOnPrimarySubmit && !composer.canModifierSubmit),
          onModifierSubmit:
            submitBlockedReason !== null ? undefined : onModifierSubmit,
          onHardQueueSubmit:
            submitBlockedReason !== null ? undefined : composer.onHardQueueSubmit,
          title:
            submitBlockedReason ??
            (composer.isFollowUpSubmitting
              ? "Submitting..."
              : canSubmit && composer.submitTitle !== undefined
                ? composer.submitTitle
                : isStopping
                  ? "Queue for after the stop (Enter)"
                  : canQueueFollowUp
                    ? steerOnPrimarySubmit
                      ? isSteeringWhenReady
                        ? `Steer when ready (Enter)${modifierSubmitHint("queue")}`
                        : `Steer current run (Enter)${modifierSubmitHint("queue")}`
                      : `Queue follow-up (Enter)${modifierSubmitHint("steer")}`
                    : isLoadingExecutionOptions
                      ? "Loading models..."
                      : isLoadingPendingInteractions
                        ? "Checking pending interactions..."
                        : isUnavailable
                          ? "Unavailable"
                          : "Submit (Enter)"),
          isRunning: canStopRuntime,
        }}
        typeahead={typeahead}
        reasoning={executionCommandsEnabled ? execution.reasoning : undefined}
        fastMode={fastModeCommand}
        modelShortcuts={modelShortcutCommands}
        attachments={attachments}
        promptActions={promptActions}
        suppressPluginComposerCustomizations={
          suppressPluginComposerCustomizations
        }
        compact={compactConfig}
        editorLayout="thread"
        onCollapse={isCompactViewport ? undefined : collapseWidePromptBox}
        footerStart={footerStart}
        telemetryExecution={telemetryExecution}
      />
      {!isPromptBoxCompact && !permissionInToolbar ? (
        <div
          data-follow-up-composer-footer=""
          className="mt-1 flex min-h-6 max-h-6 select-none items-center justify-between gap-2 overflow-hidden pl-[15px] pr-3.5 opacity-100 transition-[max-height,min-height,margin-top,opacity] duration-[180ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none"
        >
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {environmentSummary}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {permissionControl}
            {contextWindowUsage ? (
              <ThreadContextWindowIndicator
                usage={contextWindowUsage}
                note={contextWindowNote}
                actions={contextWindowActions}
              />
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
  // Hidden, not unmounted, while a question waits: close its popovers and
  // menus, or they jump to the window's top-left corner.
  const composerElement = (
    <OverlayTriggerHiddenContext.Provider value={hasPendingInteraction}>
      {composerBody}
    </OverlayTriggerHiddenContext.Provider>
  );

  return (
    <ComposerExtensionHost
      controller={extensionController}
      defaultRenderer={
        <DefaultFollowUpComposer
          active={composer.threadRuntimeDisplayStatus === "active"}
          composerElement={composerElement}
          hasPluginComposerScope={composerScope !== null}
          isPrimaryComposer={isPrimaryComposer}
          pendingInteraction={pendingInteraction}
          showScrollToBottomButton={
            showScrollToBottomButton && !isWidePromptBoxCollapsed
          }
          stack={stack}
        />
      }
    />
  );
}

interface DefaultFollowUpComposerProps {
  active: boolean;
  composerElement: ReactNode;
  hasPluginComposerScope: boolean;
  isPrimaryComposer: boolean;
  pendingInteraction?: ReactNode;
  showScrollToBottomButton: boolean;
  stack: ReactNode | null;
}

function DefaultFollowUpComposer({
  active,
  composerElement,
  hasPluginComposerScope,
  isPrimaryComposer,
  pendingInteraction = null,
  showScrollToBottomButton,
  stack,
}: DefaultFollowUpComposerProps) {
  return (
    <>
      {showScrollToBottomButton ? (
        <ThreadTimelineScrollToBottomButton active={active} />
      ) : null}
      <div
        data-app-composer=""
        data-app-composer-role={isPrimaryComposer ? "primary" : "secondary"}
        data-promptbox-shell=""
        className="space-y-2"
      >
        <div className={`grid gap-2 ${PROMPT_STACK_TRACK_CLASS}`}>
          {hasPluginComposerScope ? (
            <ComposerBannersSlot>{stack}</ComposerBannersSlot>
          ) : (
            stack
          )}
          {pendingInteraction}
        </div>
        <div data-follow-up-composer-anchor="">{composerElement}</div>
      </div>
    </>
  );
}

export const FollowUpPromptBox = memo(function FollowUpPromptBox(
  props: FollowUpPromptBoxProps,
) {
  if (props.composer === null) {
    return (
      <FollowUpPromptBoxStackOnly
        stack={props.stack}
        pluginComposerHost={props.pluginComposerHost}
        pluginComposerScope={props.pluginComposerScope}
      />
    );
  }
  return <FollowUpPromptBoxWithComposer {...props} composer={props.composer} />;
});
