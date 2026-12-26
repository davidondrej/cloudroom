import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import type { ComposerView } from "@cloudroom/plugin-sdk";
import { pluginCommandId } from "@cloudroom/domain";
import {
  useAppCommandContext,
  useAppCommandHandler,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import { appToast } from "@/components/ui/app-toast";
import { listedComposerHandle } from "@/lib/plugins/composer";
import { usePluginSlots } from "@/lib/plugins/slots";
import { getRoomDesktopInfo } from "@/lib/room-desktop";
import { isEditableKeyboardTarget } from "@/lib/settings/shortcuts";
import { invokePluginCallbackSafely } from "./plugin-runtime-helpers";
import {
  getListedPluginComposers,
  PluginComposerHostProvider,
  PluginComposerViewProvider,
  useListPluginComposer,
  type PluginComposerHost,
} from "./plugin-composer-host";

interface ComposerExtensionController {
  host: PluginComposerHost | null;
  view: ComposerView;
  focus(): boolean;
}

interface UseComposerExtensionControllerOptions {
  host: PluginComposerHost | null;
  view: ComposerView;
  isFocused: boolean;
  isPrimary: boolean;
  /** False keeps this composer out of `useComposers()` (the sent-message editor). */
  listed?: boolean;
  collapseIfFocused?(): boolean;
  focusDefault(): boolean;
  attachFiles?(files: File[]): void;
}

async function fetchImageFile(imageUrl: string): Promise<File> {
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`Image request failed with ${response.status}`);
  }
  const blob = await response.blob();
  const url = new URL(imageUrl, window.location.href);
  const name = (url.searchParams.get("path") ?? url.pathname).split("/").at(-1);
  return new File(
    [blob],
    name && /^[^%]+\.\w+$/u.test(name)
      ? name
      : `image.${blob.type.split("/")[1] ?? "png"}`,
    { type: blob.type },
  );
}

/**
 * The composer with the caret runs a plugin's command. Without one, the main composer of the focused pane does,
 * but another text field keeps its keys.
 */
function usePluginComposerCommands(
  host: PluginComposerHost | null,
  isMain: boolean,
): void {
  const { composerCommands } = usePluginSlots();
  const commandIds = useMemo(
    () =>
      composerCommands.map((slot) => pluginCommandId(slot.pluginId, slot.id)),
    [composerCommands],
  );
  useIndexedAppCommandHandlers(commandIds, (index, { target }) => {
    const command = composerCommands[index];
    const composer = getListedPluginComposers().find(
      (entry) => entry.host === host,
    );
    const caret =
      target instanceof Element ? target.closest("[data-composer-key]") : null;
    const isOurs = caret
      ? caret.getAttribute("data-composer-key") === host?.textEffectKey
      : isMain && !isEditableKeyboardTarget(target);
    if (!command || !composer || !isOurs) return false;
    const { id, pluginId, run } = command;
    invokePluginCallbackSafely({
      pluginId,
      slotLabel: "composer command",
      itemId: id,
      execute: () =>
        run({ composer: listedComposerHandle(composer, pluginId) }),
    });
    return true;
  });
}

export function useComposerExtensionController({
  host,
  view,
  isFocused,
  isPrimary,
  listed = true,
  collapseIfFocused,
  focusDefault,
  attachFiles,
}: UseComposerExtensionControllerOptions): ComposerExtensionController {
  useListPluginComposer(listed ? host : null, view);
  const focus = useCallback(() => {
    if (!isFocused || !isPrimary) return false;
    if (collapseIfFocused?.()) return true;
    if (host !== null) {
      host.focus();
      return true;
    }
    return focusDefault();
  }, [collapseIfFocused, focusDefault, host, isFocused, isPrimary]);
  useAppCommandContext("promptAvailable", true);
  useAppCommandHandler("composer.focus", focus);
  usePluginComposerCommands(host, isFocused && isPrimary);
  useEffect(() => {
    const desktop = getRoomDesktopInfo();
    if (
      !desktop?.onAddImageToChat ||
      !attachFiles ||
      !isFocused ||
      !isPrimary
    ) {
      return;
    }
    return desktop.onAddImageToChat((imageUrl) => {
      void fetchImageFile(imageUrl).then(
        (file) => {
          attachFiles([file]);
          if (host !== null) host.focus();
          else focusDefault();
        },
        () => appToast.error("Could not add the image to chat."),
      );
    });
  }, [attachFiles, focusDefault, host, isFocused, isPrimary]);

  return useMemo(() => ({ host, view, focus }), [focus, host, view]);
}

export function ComposerExtensionHost({
  controller,
  defaultRenderer,
}: {
  controller: ComposerExtensionController;
  defaultRenderer: ReactNode;
}) {
  return (
    <PluginComposerViewProvider value={controller.view}>
      <PluginComposerHostProvider value={controller.host}>
        {defaultRenderer}
      </PluginComposerHostProvider>
    </PluginComposerViewProvider>
  );
}
