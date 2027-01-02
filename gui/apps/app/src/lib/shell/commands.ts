import {
  appCommandIdSchema,
  PANE_FOCUS_APP_COMMAND_IDS,
  QUESTION_SELECT_APP_COMMAND_IDS,
  THREAD_JUMP_APP_COMMAND_IDS,
  type AppCommandId,
} from "@cloudroom/domain";

interface AppCommandMetadata {
  command: AppCommandId;
  description: string;
  label: string;
  paletteVisible: boolean;
}

/** One command per line: `id | label | description`. "- " hides it from the palette. */
const commands = (table: string): AppCommandMetadata[] =>
  table
    .trim()
    .split("\n")
    .map((row) => {
      const [id = "", label = "", description = ""] = row.split(" | ");
      return {
        command: appCommandIdSchema.parse(id.replace("- ", "")),
        description,
        label,
        paletteVisible: !id.startsWith("- "),
      };
    });

const numbered = (
  ids: readonly AppCommandId[],
  label: string,
  description: string,
): AppCommandMetadata[] =>
  ids.map((command, index) => ({
    command,
    description: description.replace("#", `${index + 1}`),
    label: `${label} ${index + 1}`,
    paletteVisible: false,
  }));

export const APP_COMMAND_GROUPS: readonly {
  commands: readonly AppCommandMetadata[];
  label: string;
}[] = [
  {
    label: "Threads",
    commands: [
      ...commands(`
thread.new | New thread | Start a thread in the active project.
thread.search | Search threads | Search threads in the quick palette.
thread.rename | Rename thread | Rename the focused thread.
thread.pin | Pin or unpin thread | Pin or unpin the focused thread.
thread.archive | Archive thread | Archive the focused thread.
thread.previous | Previous thread | Open the previous visible sidebar thread.
thread.next | Next thread | Open the next visible sidebar thread.
thread.oldestInProject | Last thread in project | Open the bottom visible sidebar thread in the active project.
thread.lastPinned | Last pinned thread | Open the bottom thread in the Pinned section.`),
      ...numbered(
        THREAD_JUMP_APP_COMMAND_IDS,
        "Open thread",
        "Open visible sidebar thread #.",
      ),
    ],
  },
  {
    label: "Window and layout",
    commands: [
      ...commands(`
- palette.open | Open quick palette | Search and run Cloudroom commands from the keyboard.
window.new | New window | Open another Cloudroom desktop window.
- talkBar.open | Talk from any app | Hold to talk to your Director, or double-tap to talk hands-free. Enter changes where it goes (Shift while you hold Ctrl + Win).
app.back | Back to app | Return from Settings, Plugins, or Skills to the app.
history.back | Go back | Return to the previous screen, usually your last thread.
history.forward | Go forward | Go forward to the screen you just left.
settings.open | Open settings | Open Cloudroom settings.
settings.openServers | Open server settings | Open settings to add or manage Cloudroom servers.
settings.checkForUpdates | Check for updates | Check for Cloudroom updates now.
sidebar.toggle | Toggle sidebar | Show or hide the app sidebar.
panel.newTab | New panel tab | Open a tab in the secondary panel.
panel.reopenClosedTab | Reopen closed panel tab | Reopen the most recently closed secondary panel tab.
panel.close | Close panel tab | Close the active panel tab or terminal.
panel.toggle | Toggle panel | Show or hide the secondary panel.
pane.focus.previous | Focus previous chat pane | Focus the previous chat pane in reading order.
pane.focus.next | Focus next chat pane | Focus the next chat pane in reading order.`),
      ...numbered(
        PANE_FOCUS_APP_COMMAND_IDS,
        "Focus chat pane",
        "Focus chat pane # in reading order.",
      ),
      ...commands(`
pane.maximize.toggle | Toggle focused chat pane size | Maximize the focused chat pane or restore its split layout.
pane.close | Close focused chat pane | Close the focused chat pane when more than one is open.
logs.openServerDaemon | Open server and daemon logs | Open the desktop log viewer for the Cloudroom server and host daemon.
notifications.open | Show all notifications | Open the notification center to read and clear past notifications.`),
    ],
  },
  {
    label: "Workspace",
    commands: commands(`
file.quickOpen | Quick open file | Search workspace files in a new panel tab.
diff.toggle | Toggle diff | Open or close the environment diff.
terminal.open | Open terminal | Open a terminal in the secondary panel.
workspace.openPreferred | Open in preferred app | Open the workspace in the preferred editor or terminal.`),
  },
  {
    label: "Composer and models",
    commands: commands(`
composer.focus | Focus composer | Focus the active composer's input and move the caret to the end.
- composer.hardQueue | Queue until subagents finish | Queue the message and send it after the thread and all of its subagents finish.
modelPicker.toggle | Toggle model picker | Open or close the focused composer's model picker.
- modelPicker.cycleModel | Cycle model forward | Select the next model of the composer's provider, wrapping at the end.
- modelPicker.cycleModelBackward | Cycle model backward | Select the previous model of the composer's provider, wrapping at the beginning.
- modelPicker.cycleProvider | Cycle provider forward | Select the next provider for the composer, wrapping at the end.
- modelPicker.cycleProviderBackward | Cycle provider backward | Select the previous provider for the composer, wrapping at the beginning.
- modelPicker.cycleReasoning | Cycle reasoning effort forward | Select the next higher supported reasoning effort, wrapping after the highest.
- modelPicker.cycleReasoningBackward | Cycle reasoning effort backward | Select the next lower supported reasoning effort, wrapping before the lowest.`),
  },
  {
    label: "Browser",
    commands: commands(`
browser.focusLocation | Focus location | Focus the embedded browser address bar.
browser.reload | Reload page | Reload the active embedded browser page.
browser.find | Find in page | Open the find bar for the active embedded browser page.`),
  },
  {
    label: "Questions",
    commands: numbered(
      QUESTION_SELECT_APP_COMMAND_IDS,
      "Choose answer",
      "Choose visible answer # when Cloudroom asks a question.",
    ),
  },
];
