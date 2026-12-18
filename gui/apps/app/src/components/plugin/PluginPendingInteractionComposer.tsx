import {
  PendingInteractionShell,
  type PendingInteractionSourceThread,
} from "@/components/thread/pending-interactions/PendingInteractionShell";
import { useCallback, useMemo, useState } from "react";
import { NavLink } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import type { JsonValue, PendingInteraction } from "@cloudroom/domain";
import { ACCESS_UNLOCK_PLUGIN_ID, ACCESS_UNLOCK_RENDERER_ID, AccessUnlockCard } from "./AccessUnlockCard";
import { PluginSlotMount } from "./PluginSlotMount";
import { drawsOwnPluginInteractionCard, isChatCardPluginInteraction, resolvePendingInteraction } from "@/lib/plugin-slot-resolvers";
import { usePluginSlots } from "@/lib/plugin-slots";
import { useStopThread } from "@/hooks/mutations/thread-runtime-mutations";
import { sdk } from "@/lib/sdk";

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

export function PluginPendingInteractionComposer({
  interaction,
  request,
  dismissal,
  sourceThread,
}: PluginPendingInteractionComposerProps) {
  const { pendingInteractions } = usePluginSlots();
  const stopThread = useStopThread();
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const slot = useMemo(
    () =>
      resolvePendingInteraction(
        pendingInteractions,
        request.pluginId,
        request.rendererId,
      ),
    [request.pluginId, request.rendererId, pendingInteractions],
  );
  const submit = useCallback(
    async (value: JsonValue) => {
      setSubmitting(true);
      setError(null);
      try {
        await sdk.threads.interactions.respond({
          interactionId: interaction.id,
          threadId: interaction.threadId,
          value,
        });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
        throw cause;
      } finally {
        setSubmitting(false);
      }
    },
    [interaction.id, interaction.threadId],
  );

  const cancel = useCallback(async () => {
    setSubmitting(true);
    setError(null);
    try {
      if (dismissal === "stop-turn") {
        await stopThread.mutateAsync(interaction.threadId);
      } else {
        await sdk.threads.interactions.cancel({
          interactionId: interaction.id,
          threadId: interaction.threadId,
        });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      throw cause;
    } finally {
      setSubmitting(false);
    }
  }, [dismissal, interaction.id, interaction.threadId, stopThread]);
  const dismissLabel = dismissal === "cancel" ? "Cancel" : "Stop turn";

  const isBuiltInUnlock =
    request.pluginId === ACCESS_UNLOCK_PLUGIN_ID &&
    request.rendererId === ACCESS_UNLOCK_RENDERER_ID;
  const form = isBuiltInUnlock ? (
    <fieldset disabled={submitting}>
      <AccessUnlockCard payload={request.data} submit={submit} cancel={cancel} />
    </fieldset>
  ) : (
    slot ? (
      <PluginSlotMount
        pluginId={slot.pluginId}
        slotKind="pendingInteraction"
        slotId={slot.id}
        crashFallback={
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">
              The plugin form crashed. {dismissLabel} to continue.
            </p>
            <Button
              type="button"
              variant="outline"
              onClick={() => void cancel()}
              disabled={submitting}
            >
              {dismissLabel}
            </Button>
          </div>
        }
      >
        <fieldset disabled={submitting}>
          <slot.component
            interaction={{
              id: interaction.id,
              threadId: interaction.threadId,
              title: request.title,
              payload: request.data,
              createdAt: interaction.createdAt,
              expiresAt: interaction.expiresAt ?? null,
            }}
            submit={submit}
            cancel={cancel}
          />
        </fieldset>
      </PluginSlotMount>
    ) : (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">
          The plugin form is unavailable. {dismissLabel} to continue.
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => void cancel()}
          disabled={submitting}
        >
          {dismissLabel}
        </Button>
      </div>
    )
  );

  // The plugin draws the whole card. It sits at the end of the chat (ThreadDetailView), so nothing grabs focus.
  if (isChatCardPluginInteraction(request.pluginId, request.rendererId)) {
    return (
      <section aria-label={request.title}>
        {form}
        {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      </section>
    );
  }

  // The plugin draws the whole card here too, but in place of the composer.
  if (drawsOwnPluginInteractionCard(request.pluginId, request.rendererId)) {
    return (
      <section aria-label={request.title} data-testid="plugin-interaction-own-card" className="mb-2">
        {sourceThread ? (
          <NavLink
            to={sourceThread.href}
            title={sourceThread.title}
            className="mb-1.5 block max-w-full truncate text-xs text-subtle-foreground no-underline hover:underline"
          >
            From {sourceThread.title}
          </NavLink>
        ) : null}
        {form}
        {error ? <p className="mt-2 text-sm text-destructive">{error}</p> : null}
      </section>
    );
  }

  return (
    <PendingInteractionShell
      key={interaction.id}
      label={request.title}
      initiallyExpanded
      errorMessage={error}
      sourceThread={sourceThread}
      testId="plugin-interaction-shell"
    >
      {() => (
        <>
          <p className="mb-4 text-xs text-muted-foreground">
            {dismissal === "cancel"
              ? "Requested by "
              : "The agent asks through "}
            <span className="capitalize">{request.pluginId}</span>
          </p>
          {form}
        </>
      )}
    </PendingInteractionShell>
  );
}
