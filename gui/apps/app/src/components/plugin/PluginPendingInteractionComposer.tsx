import { useCallback, useMemo, useState, type ReactNode } from "react";
import { NavLink } from "react-router";
import type { JsonValue, PendingInteraction } from "@cloudroom/domain";
import { Button } from "@cloudroom/shared-ui/button";
import {
  PendingInteractionShell,
  type PendingInteractionSourceThread,
} from "@/components/thread/pending-interactions/PendingInteractionShell";
import { useStopThread } from "@/hooks/mutations/thread-runtime-mutations";
import {
  drawsOwnPluginInteractionCard,
  isChatCardPluginInteraction,
  resolvePendingInteraction,
} from "@/lib/plugins/resolvers";
import { usePluginSlots } from "@/lib/plugins/slots";
import { sdk } from "@/lib/net/sdk";
import {
  ACCESS_UNLOCK_PLUGIN_ID,
  ACCESS_UNLOCK_RENDERER_ID,
  AccessUnlockCard,
} from "./AccessUnlockCard";
import { PluginSlotMount } from "./PluginSlotMount";
import { formatPluginError } from "./plugin-runtime-helpers";

export interface PluginPendingInteractionRequest {
  pluginId: string;
  rendererId: string;
  title: string;
  data: JsonValue;
}

interface PluginPendingInteractionComposerProps {
  interaction: Pick<
    PendingInteraction,
    "id" | "threadId" | "createdAt" | "expiresAt"
  >;
  request: PluginPendingInteractionRequest;
  dismissal: "cancel" | "stop-turn";
  sourceThread?: PendingInteractionSourceThread;
}

function usePendingInteractionActions({
  dismissal,
  interactionId,
  threadId,
}: {
  dismissal: "cancel" | "stop-turn";
  interactionId: string;
  threadId: string;
}) {
  const stopThread = useStopThread();
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const runTracked = useCallback(async (work: () => Promise<unknown>) => {
    setBusy(true);
    setErrorText(null);
    try {
      await work();
    } catch (failure) {
      setErrorText(formatPluginError(failure));
      throw failure;
    } finally {
      setBusy(false);
    }
  }, []);

  const submit = useCallback(
    (value: JsonValue) =>
      runTracked(() =>
        sdk.threads.interactions.respond({
          interactionId,
          threadId,
          value,
        }),
      ),
    [interactionId, runTracked, threadId],
  );

  const cancel = useCallback(
    () =>
      runTracked(() =>
        dismissal === "stop-turn"
          ? stopThread.mutateAsync(threadId)
          : sdk.threads.interactions.cancel({ interactionId, threadId }),
      ),
    [dismissal, interactionId, runTracked, stopThread, threadId],
  );

  return { busy, errorText, submit, cancel };
}

function UnavailableNotice({
  text,
  actionLabel,
  busy,
  onAction,
}: {
  text: string;
  actionLabel: string;
  busy: boolean;
  onAction: () => void;
}) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{text}</p>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={onAction}
      >
        {actionLabel}
      </Button>
    </div>
  );
}

function InteractionErrorText({ message }: { message: string | null }) {
  return message ? (
    <p className="mt-2 text-sm text-destructive">{message}</p>
  ) : null;
}

function InteractionPresentationFrame({
  mode,
  interactionId,
  pluginId,
  title,
  dismissal,
  errorText,
  sourceThread,
  children,
}: {
  mode: "chat-card" | "own-card" | "shell";
  interactionId: string;
  pluginId: string;
  title: string;
  dismissal: "cancel" | "stop-turn";
  errorText: string | null;
  sourceThread?: PendingInteractionSourceThread;
  children: ReactNode;
}) {
  const sourceLink = sourceThread ? (
    <NavLink
      to={sourceThread.href}
      title={sourceThread.title}
      className="mb-1.5 block max-w-full truncate text-xs text-subtle-foreground no-underline hover:underline"
    >
      From {sourceThread.title}
    </NavLink>
  ) : null;

  if (mode === "chat-card") {
    return (
      <section aria-label={title}>
        {sourceLink}
        {children}
        <InteractionErrorText message={errorText} />
      </section>
    );
  }

  if (mode === "own-card") {
    return (
      <section
        aria-label={title}
        data-testid="plugin-interaction-own-card"
        className="mb-2"
      >
        {sourceLink}
        {children}
        <InteractionErrorText message={errorText} />
      </section>
    );
  }

  const leadIn =
    dismissal === "cancel" ? "Requested by " : "The agent asks through ";

  return (
    <PendingInteractionShell
      key={interactionId}
      label={title}
      initiallyExpanded
      errorMessage={errorText}
      sourceThread={sourceThread}
      testId="plugin-interaction-shell"
    >
      {() => (
        <>
          <p className="mb-4 text-xs text-muted-foreground">
            {leadIn}
            <span className="capitalize">{pluginId}</span>
          </p>
          {children}
        </>
      )}
    </PendingInteractionShell>
  );
}

export function PluginPendingInteractionComposer({
  interaction,
  request,
  dismissal,
  sourceThread,
}: PluginPendingInteractionComposerProps) {
  const { pendingInteractions } = usePluginSlots();
  const { busy, errorText, submit, cancel } = usePendingInteractionActions({
    dismissal,
    interactionId: interaction.id,
    threadId: interaction.threadId,
  });

  const matchedRenderer = useMemo(
    () =>
      resolvePendingInteraction(
        pendingInteractions,
        request.pluginId,
        request.rendererId,
      ),
    [pendingInteractions, request.pluginId, request.rendererId],
  );

  const dismissLabel = dismissal === "cancel" ? "Cancel" : "Stop turn";
  const onDismissClick = () => {
    void cancel();
  };

  const renderFallback = (kind: "crashed" | "unavailable") => (
    <UnavailableNotice
      text={
        kind === "crashed"
          ? `The plugin form crashed. ${dismissLabel} to continue.`
          : `The plugin form is unavailable. ${dismissLabel} to continue.`
      }
      actionLabel={dismissLabel}
      busy={busy}
      onAction={onDismissClick}
    />
  );

  let content: ReactNode;
  if (
    request.pluginId === ACCESS_UNLOCK_PLUGIN_ID &&
    request.rendererId === ACCESS_UNLOCK_RENDERER_ID
  ) {
    content = (
      <fieldset disabled={busy}>
        <AccessUnlockCard
          payload={request.data}
          submit={submit}
          cancel={cancel}
        />
      </fieldset>
    );
  } else if (matchedRenderer === null) {
    content = renderFallback("unavailable");
  } else {
    const Renderer = matchedRenderer.component;
    content = (
      <PluginSlotMount
        pluginId={matchedRenderer.pluginId}
        slotKind="pendingInteraction"
        slotId={matchedRenderer.id}
        crashFallback={renderFallback("crashed")}
      >
        <fieldset disabled={busy}>
          <Renderer
            interaction={{
              createdAt: interaction.createdAt,
              expiresAt: interaction.expiresAt ?? null,
              id: interaction.id,
              payload: request.data,
              threadId: interaction.threadId,
              title: request.title,
            }}
            submit={submit}
            cancel={cancel}
          />
        </fieldset>
      </PluginSlotMount>
    );
  }

  const frameMode = isChatCardPluginInteraction(
    request.pluginId,
    request.rendererId,
  )
    ? "chat-card"
    : drawsOwnPluginInteractionCard(request.pluginId, request.rendererId)
      ? "own-card"
      : "shell";

  return (
    <InteractionPresentationFrame
      mode={frameMode}
      interactionId={interaction.id}
      pluginId={request.pluginId}
      title={request.title}
      dismissal={dismissal}
      errorText={errorText}
      sourceThread={sourceThread}
    >
      {content}
    </InteractionPresentationFrame>
  );
}
