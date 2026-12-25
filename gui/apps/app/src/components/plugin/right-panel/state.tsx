import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { JsonValue } from "@cloudroom/domain";
import type { TerminalCreateTarget } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { COARSE_POINTER_HEADER_ICON_BUTTON_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { atom } from "jotai";
import { RIGHT_PANEL_TOGGLE_ICON_NAME } from "@/components/right-panel/shell/panel-tokens";
import { atomFamily } from "@/lib/atom-family";

export const DEFAULT_TERMINAL_COLS = 100;
export const DEFAULT_TERMINAL_ROWS = 30;

const TOGGLE_BUTTON_CLASS = `${COARSE_POINTER_HEADER_ICON_BUTTON_CLASS} ${CHROME_SUBTLE_ICON_BUTTON_FOREGROUND_CLASS}`;

export const compactDrawerOpenAtomFamily = atomFamily((_panelStateId: string) =>
  atom(false),
);

export interface FixedTabSessionTarget {
  sequence: number;
  target: JsonValue;
}

export const fixedTabTargetAtomFamily = atomFamily((_targetKey: string) =>
  atom<FixedTabSessionTarget | null>(null),
);

export function buildFixedTabTargetKey(
  panelStateId: string,
  tabId: string,
): string {
  return `${panelStateId}\0${tabId}`;
}

export function normalizeTerminalQueryScope(
  target: TerminalCreateTarget | null,
) {
  if (target?.kind !== "host_path") return target;
  return {
    kind: "host_path" as const,
    hostId: target.hostId,
    ...(target.cwd === null ? {} : { cwd: target.cwd }),
  };
}

function locateTogglePortalHost(panelStateId: string): HTMLElement | null {
  const candidates = document.querySelectorAll<HTMLElement>(
    "[data-plugin-right-panel-toggle-portal]",
  );
  for (const el of candidates) {
    if (
      el.getAttribute("data-plugin-right-panel-toggle-portal") === panelStateId
    ) {
      return el;
    }
  }
  return null;
}

export function PluginRightPanelTogglePortal({
  panelStateId,
  panelKey,
  isOpen,
  isHostedBySplitWorkspace,
  onToggle,
}: {
  panelStateId: string;
  panelKey: string | null;
  isOpen: boolean;
  isHostedBySplitWorkspace: boolean;
  onToggle: () => void;
}) {
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setPortalHost(locateTogglePortalHost(panelStateId));
  }, [panelKey, panelStateId]);

  if (
    panelKey === null ||
    portalHost === null ||
    isOpen ||
    isHostedBySplitWorkspace
  ) {
    return null;
  }

  const label = isOpen ? "Hide right panel" : "Show right panel";

  return createPortal(
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={TOGGLE_BUTTON_CLASS}
          aria-label={label}
          aria-pressed={isOpen}
          onClick={onToggle}
        >
          <Icon name={RIGHT_PANEL_TOGGLE_ICON_NAME} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>,
    portalHost,
  );
}
