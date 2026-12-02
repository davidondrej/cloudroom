import { useMemo } from "react";
import { APP_SLASH_COMMANDS, type AppSlashCommand } from "@cloudroom/server-contract";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import { getSettingsRoutePath, getSkillsRoutePath } from "@/lib/route-paths";
import { AUTOMATION_PROMPT_ACTION } from "./PromptBoxActionsMenu";
import type {
  ExecutionControlsProps,
  ExecutionPermissionConfig,
} from "./ExecutionControls";
import {
  promptFastModeCommand,
  type ComposerControl,
  type PromptAppCommand,
} from "./prompt-box-types";

const CONTROL_TRIGGERS: Record<ComposerControl, string> = {
  model: 'button[aria-label^="Provider and model"]',
  effort: 'button[aria-label^="Reasoning effort"]',
  permissions: 'button[aria-label="Permission mode"]',
};

/** Opens one of the composer's own pickers as a click would, in the composer that holds `editor` (split panes have
 *  several). Menus open on pointer-down, popovers on click; each ignores the other, so both are sent. */
export function openComposerControl(editor: Element, control: ComposerControl): boolean {
  const root = editor.closest("[data-follow-up-composer], [data-app-composer]") ?? editor.closest("form");
  const trigger = root?.querySelector<HTMLButtonElement>(CONTROL_TRIGGERS[control]);
  if (!trigger || trigger.disabled) return false;
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
  if (trigger.getAttribute("data-state") !== "open") trigger.click();
  return true;
}

/** A "/" row Cloudroom answers itself, described by the shared table: it runs `onSelect`, or `extra` says what else
 *  it does (open a picker, run a + menu action) and whether it shows only once typed. */
export function appSlashRow(
  name: AppSlashCommand,
  onSelect?: () => void,
  extra: Omit<PromptAppCommand, "name" | "description" | "onSelect"> = {},
): PromptAppCommand {
  return { name, description: APP_SLASH_COMMANDS[name], ...(onSelect ? { onSelect } : {}), ...extra };
}

/** The label of `value` among a picker's options, else the value itself. */
export const labelOf = (options: readonly { value: string; label: string }[], value: string) =>
  options.find((option) => option.value === value)?.label ?? value;

/** Every composer's own "/" rows, new thread or not, Local or Cloud (docs/scopes/skills.md): the model, effort and
 *  permission pickers, the thread's actions once there is a thread, and Cloudroom's screens. None is sent. */
export function useAppSlashCommands({
  execution,
  permission,
  canSwitchModel,
  executionCommandsEnabled,
  viewCommands,
}: {
  execution: ExecutionControlsProps;
  /** Null when this composer can't change it. */
  permission: ExecutionPermissionConfig | null;
  canSwitchModel: boolean;
  executionCommandsEnabled: boolean;
  /** Rows the view adds: a thread's rename, fork, archive and /mcp; both views' /status and /usage, which open their
   *  right panel. */
  viewCommands?: readonly PromptAppCommand[];
}): readonly PromptAppCommand[] {
  const navigate = useRouteNavigate();
  const { model, reasoning, serviceTier } = execution;
  return useMemo(() => {
    const go = (path: string) => () => void navigate(path);
    // /model, /effort and /permissions open the composer's own pickers where they sit (Marko, 2026-11-30).
    const opens = (name: ComposerControl, current: string) => appSlashRow(name, undefined, { opens: name, current });
    // /fast shows only where Fast mode can run: Claude's Agent SDK and Pi have none (Marko, 2026-11-30).
    const fast = executionCommandsEnabled ? promptFastModeCommand(serviceTier) : undefined;
    const pickers = [
      canSwitchModel ? opens("model", labelOf([...model.options, ...model.moreOptions], model.active?.model ?? model.selected)) : null,
      executionCommandsEnabled && reasoning.options.length > 1 ? opens("effort", labelOf(reasoning.options, reasoning.value)) : null,
      fast ? appSlashRow("fast", fast.onToggle, { current: fast.enabled ? "On" : "Off" }) : null,
      permission?.supported && permission.value ? opens("permissions", labelOf(permission.options, permission.value)) : null,
    ].filter((row) => row !== null);
    const agents = go(getSettingsRoutePath("providers"));
    // /loop and /schedule run the + menu's Loop action: its pill, then what the loop should do (Marko, 2026-11-30).
    const globals = [
      appSlashRow("loop", undefined, { action: AUTOMATION_PROMPT_ACTION }),
      appSlashRow("schedule", undefined, { action: AUTOMATION_PROMPT_ACTION, alias: true }),
      appSlashRow("skills", go(getSkillsRoutePath())),
      appSlashRow("login", agents),
      appSlashRow("logout", agents, { alias: true }),
    ];
    const own = new Set((viewCommands ?? []).map(({ name }) => name));
    return [...pickers, ...(viewCommands ?? []), ...globals.filter(({ name }) => !own.has(name))];
  }, [
    canSwitchModel,
    model,
    reasoning,
    serviceTier,
    executionCommandsEnabled,
    navigate,
    permission,
    viewCommands,
  ]);
}
