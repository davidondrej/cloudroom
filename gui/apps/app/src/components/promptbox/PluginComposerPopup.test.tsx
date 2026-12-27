// @vitest-environment jsdom

import { useMemo, useRef, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  EMPTY_ORDERED_MENTION_SUGGESTIONS,
  emptyPromptDraftState,
} from "@cloudroom/client-core";
import type { PluginComposerApi } from "@cloudroom/plugin-sdk";
import {
  AppCommandProvider,
  useAppCommandRunner,
} from "@/components/commands/AppCommandProvider";
import {
  ComposerExtensionHost,
  useComposerExtensionController,
} from "@/components/plugin/ComposerExtensionHost";
import {
  useComposerHostDraftNotifier,
  type PluginComposerHost,
} from "@/components/plugin/plugin-composer-host";
import { useComposer } from "@/lib/plugins/composer";
import {
  resetPluginSlotStoreForTest,
  setPluginSlotRegistrations,
} from "@/lib/plugins/slots";
import { makePluginRegistrationSet } from "@/test/fixtures/plugins";
import {
  INERT_TYPEAHEAD_COMMAND_CONFIG,
  PromptBoxInternal,
  type PromptBoxHandle,
} from "./PromptBoxInternal";

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemConfig: () => ({ data: undefined }),
}));

const drafts = new Map<string, ReturnType<typeof emptyPromptDraftState>>();

function Composer({ isMain, name }: { isMain: boolean; name: string }) {
  const [draft, setDraft] = useState(emptyPromptDraftState);
  drafts.set(name, draft);
  const box = useRef<PromptBoxHandle>(null);
  const subscribeDraft = useComposerHostDraftNotifier(draft);
  const host = useMemo<PluginComposerHost>(
    () => ({
      scope: { kind: "thread", threadId: name },
      textEffectKey: name,
      getCurrent: () => drafts.get(name) ?? emptyPromptDraftState(),
      subscribeDraft,
      setDraft,
      focus: () => box.current?.focusEnd(),
    }),
    [name, subscribeDraft],
  );
  const view = useMemo(
    () => ({
      scope: host.scope,
      layout: "expanded" as const,
      draft: {
        text: draft.text,
        isEmpty: draft.text === "",
        attachmentCount: 0,
      },
      run: { isRunning: false, isSubmitting: false },
    }),
    [draft.text, host.scope],
  );
  const controller = useComposerExtensionController({
    host,
    view,
    isFocused: isMain,
    isPrimary: isMain,
    focusDefault: () => true,
  });
  return (
    <section aria-label={name}>
      <ComposerExtensionHost
        controller={controller}
        defaultRenderer={
          <PromptBoxInternal
            autoFocus={false}
            value={draft.text}
            mentionRanges={draft.mentions}
            onChange={(text, mentions) =>
              setDraft({ ...draft, text, mentions })
            }
            onSubmit={() => {}}
            mentionMenuPlacement="top"
            promptBoxRef={box}
            typeahead={{
              mention: {
                results: EMPTY_ORDERED_MENTION_SUGGESTIONS,
                isLoading: false,
                isError: false,
                onQueryChange: () => {},
              },
              command: INERT_TYPEAHEAD_COMMAND_CONFIG,
            }}
          />
        }
      />
    </section>
  );
}

/** What decides whether the command palette lists it. */
function Palette() {
  const { isCommandAvailable } = useAppCommandRunner();
  const [isListed, setIsListed] = useState(false);
  return (
    <button
      onClick={() => setIsListed(isCommandAvailable("plugin:demo/open", null))}
    >
      Palette: {isListed ? "listed" : "not listed"}
    </button>
  );
}

const editorOf = (name: string) =>
  screen
    .getByRole("region", { name })
    .querySelector<HTMLElement>('[contenteditable="true"]')!;

afterEach(() => {
  cleanup();
  drafts.clear();
  resetPluginSlotStoreForTest();
});

it("runs a plugin's command, popup and send item in the message box they belong to", async () => {
  function Picker() {
    const composer = useComposer();
    const pick = () => {
      composer.insert([{ provider: "notes", id: "1", label: "My note" }]);
      composer.experimental_closePopup();
    };
    return <button onClick={pick}>Pick in {composer.key}</button>;
  }
  const open = vi.fn(({ composer }: { composer: PluginComposerApi }) => {
    composer.experimental_openPopup("picker");
  });
  setPluginSlotRegistrations(
    "demo",
    makePluginRegistrationSet({
      commandPaletteActions: [
        {
          target: "composer",
          id: "open",
          title: "Insert a note",
          defaultShortcut: {
            key: "k",
            mod: false,
            meta: false,
            control: true,
            alt: false,
            shift: true,
          },
          run: open,
        },
      ],
      composerCustomizations: [
        {
          id: "notes",
          experimental_popups: [
            { id: "picker", label: "Notes", component: Picker },
          ],
          sendMenu: [
            {
              id: "later",
              label: "Save for later",
              run: ({ composer }) => {
                composer.insert("Saved", { block: true });
                composer.experimental_openPopup("picker");
              },
            },
          ],
        },
      ],
    }),
  );
  render(
    <MemoryRouter>
      <AppCommandProvider>
        <Palette />
        <input aria-label="Other field" />
        <Composer isMain name="main" />
        <Composer isMain={false} name="side" />
      </AppCommandProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(editorOf("side")).toBeTruthy());

  const press = (target: Element) =>
    fireEvent.keyDown(target, { key: "k", ctrlKey: true, shiftKey: true });
  fireEvent.click(screen.getByText("Palette: not listed"));
  expect(screen.getByText("Palette: listed")).toBeDefined();
  press(screen.getByLabelText("Other field"));
  expect(open).not.toHaveBeenCalled();
  press(document.body);
  expect(await screen.findByText("Pick in main")).toBeDefined();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  await waitFor(() => expect(document.activeElement).toBe(editorOf("main")));
  expect(screen.queryByText("Pick in main")).toBeNull();

  expect(screen.queryByLabelText("More ways to send")).toBeNull();
  press(editorOf("side"));
  fireEvent.click(await screen.findByText("Pick in side"));
  await waitFor(() => expect(screen.queryByText("Pick in side")).toBeNull());
  expect(open).toHaveBeenCalledTimes(2);
  expect(drafts.get("main")?.text).toBe("");
  expect(drafts.get("side")?.text).toBe("@My note");
  expect(drafts.get("side")?.mentions).toMatchObject([
    { start: 0, end: 8, resource: { kind: "plugin", itemId: "notes:1" } },
  ]);

  fireEvent.keyDown(screen.getByLabelText("More ways to send"), {
    key: "Enter",
  });
  await act(async () => fireEvent.click(screen.getByText("Save for later")));
  expect(drafts.get("side")?.text).toBe("@My note\n\nSaved");
  // What opened the popup can't take the focus from it anymore. The person can.
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  await act(async () => editorOf("side").focus());
  const pick = screen.getByText("Pick in side");
  expect(document.activeElement).toBe(pick);
  fireEvent.pointerDown(pick);
  await act(async () => editorOf("side").focus());
  expect(document.activeElement).toBe(editorOf("side"));
  await waitFor(() => expect(screen.queryByText("Pick in side")).toBeNull());
});
