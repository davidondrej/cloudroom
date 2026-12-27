import { useCallback, useContext, useState } from "react";
import type {
  NewThreadComposerProps,
  NewThreadRequest,
} from "@cloudroom/plugin-sdk";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { NewThreadComposer } from "@/components/promptbox/NewThreadComposer";
import { PluginContext } from "./plugin-context";

export function PluginNewThreadComposer({
  defaultProjectId,
  defaultProviderId,
  defaultModel,
  defaultReasoningLevel,
  defaultServiceTier,
  defaultPermissionMode,
  defaultEnvironment,
  initialPrompt,
  placeholder,
  layout = "contained",
  focusRequest,
  className,
  draftKey,
  onSubmit,
}: NewThreadComposerProps) {
  const pluginId = useContext(PluginContext);
  const [projectChoice, setProjectChoice] = useState<{
    baseDefault: string | null | undefined;
    selected: string | null;
  } | null>(null);

  const projectId =
    projectChoice !== null && projectChoice.baseDefault === defaultProjectId
      ? projectChoice.selected
      : (defaultProjectId ?? null);

  const handleProjectChange = useCallback(
    (nextProjectId: string | null) => {
      setProjectChoice({
        baseDefault: defaultProjectId,
        selected: nextProjectId,
      });
    },
    [defaultProjectId],
  );

  const handleSubmit = useCallback(
    async (request: NewThreadRequest) => {
      await onSubmit({
        ...request,
        executionInputSources: {
          ...request.executionInputSources,
          providerId: "explicit",
        },
      });
    },
    [onSubmit],
  );

  const containerClass = cn(
    "flex flex-col",
    layout === "contained" && "h-full min-h-0 justify-end",
    className,
  );

  return (
    <NewThreadComposer
      projectId={projectId}
      onProjectChange={handleProjectChange}
      draftStorage={{
        kind: "plugin-new-thread",
        key: draftKey ?? pluginId ?? "default",
      }}
      selectionScope="component-local"
      seed={{
        environment: defaultEnvironment,
        initialPrompt,
        model: defaultModel,
        permissionMode: defaultPermissionMode,
        providerId: defaultProviderId,
        reasoningLevel: defaultReasoningLevel,
        serviceTier: defaultServiceTier,
      }}
      resetKey={defaultProjectId ?? null}
      focusRequest={focusRequest}
      onSubmit={handleSubmit}
    >
      {({ renderPromptBox }) => (
        <div className={containerClass}>
          {renderPromptBox({ allowNoProject: true, placeholder })}
        </div>
      )}
    </NewThreadComposer>
  );
}
