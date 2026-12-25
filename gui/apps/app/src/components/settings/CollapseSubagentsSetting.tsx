import { Switch } from "@cloudroom/shared-ui/switch";
import { useAtom } from "jotai";
import {
  autoLiftActiveProjectsAtom,
  collapseChildThreadsAtom,
  showLoopMarkAtom,
  showSidebarArchivedAtom,
  showSubagentBarAtom,
} from "@/components/sidebar/sidebarCollapsedAtoms";
import { SettingsWithControl } from "@/components/ui/settings-section";

export const COLLAPSE_SUBAGENTS_SETTING_LABEL = "Collapse subagents";
const SUBAGENT_BAR_SETTING_LABEL = "Subagent bar";

export function AutoLiftActiveProjectsSetting() {
  const [enabled, setEnabled] = useAtom(autoLiftActiveProjectsAtom);

  return (
    <SettingsWithControl
      label="Auto-lift active projects"
      description="When you start a thread or send a message, its project moves to the top of the project list."
    >
      <Switch
        checked={enabled}
        onCheckedChange={setEnabled}
        aria-label="Auto-lift active projects"
      />
    </SettingsWithControl>
  );
}

export function CollapseSubagentsSetting() {
  const [collapsed, setCollapsed] = useAtom(collapseChildThreadsAtom);

  return (
    <SettingsWithControl
      label={COLLAPSE_SUBAGENTS_SETTING_LABEL}
      description="Threads an agent starts stay folded under their main thread in the sidebar."
    >
      <Switch
        checked={collapsed}
        onCheckedChange={setCollapsed}
        aria-label={COLLAPSE_SUBAGENTS_SETTING_LABEL}
      />
    </SettingsWithControl>
  );
}

export function SidebarArchivedSetting() {
  const [show, setShow] = useAtom(showSidebarArchivedAtom);

  return (
    <SettingsWithControl
      label="Archived threads"
      description="Shows an Archived line at the bottom of the sidebar. Click it to browse and restore archived threads."
    >
      <Switch
        checked={show}
        onCheckedChange={setShow}
        aria-label="Archived threads"
      />
    </SettingsWithControl>
  );
}

export function LoopMarkSetting() {
  const [show, setShow] = useAtom(showLoopMarkAtom);

  return (
    <SettingsWithControl
      label="Loop mark"
      description="Shows a small ∞ next to threads a loop started, in the sidebar."
    >
      <Switch checked={show} onCheckedChange={setShow} aria-label="Loop mark" />
    </SettingsWithControl>
  );
}

export function SubagentBarSetting() {
  const [show, setShow] = useAtom(showSubagentBarAtom);

  return (
    <SettingsWithControl
      label={SUBAGENT_BAR_SETTING_LABEL}
      description="Shows the subagents a thread started in a bar under its title."
    >
      <Switch
        checked={show}
        onCheckedChange={setShow}
        aria-label={SUBAGENT_BAR_SETTING_LABEL}
      />
    </SettingsWithControl>
  );
}
