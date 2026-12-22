import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_HEADER_ICON_BUTTON_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useCallback } from "react";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { useRouteStateHistoryNavigation } from "@/lib/app-route-history";

const HISTORY_BUTTON_CLASS = cn(
  COARSE_POINTER_HEADER_ICON_BUTTON_CLASS,
  "text-muted-foreground ring-sidebar-ring hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2",
);

interface HistoryStepSpec {
  key: string;
  icon: IconName;
  label: string;
  disabled: boolean;
  trigger: () => void;
}

export function SidebarHistoryNavigationControls(props: {
  onNavigate?: () => void;
  className?: string;
}) {
  const { onNavigate, className } = props;
  const history = useRouteStateHistoryNavigation();

  const navigateBack = useCallback(() => {
    if (!history.canGoBack) return false;
    history.goBack();
    onNavigate?.();
    return true;
  }, [history, onNavigate]);

  const navigateForward = useCallback(() => {
    if (!history.canGoForward) return false;
    history.goForward();
    onNavigate?.();
    return true;
  }, [history, onNavigate]);

  useAppCommandHandler("history.back", navigateBack);
  useAppCommandHandler("history.forward", navigateForward);

  const controls: readonly HistoryStepSpec[] = [
    {
      key: "back",
      icon: "ChevronLeft",
      label: "Go back",
      disabled: !history.canGoBack,
      trigger: navigateBack,
    },
    {
      key: "forward",
      icon: "ChevronRight",
      label: "Go forward",
      disabled: !history.canGoForward,
      trigger: navigateForward,
    },
  ];

  return (
    <div className={cn("flex items-center gap-1", className)}>
      {controls.map((control) => (
        <Button
          key={control.key}
          type="button"
          variant="ghost"
          size="icon"
          className={HISTORY_BUTTON_CLASS}
          onClick={control.trigger}
          disabled={control.disabled}
          aria-label={control.label}
        >
          <Icon name={control.icon} aria-hidden />
        </Button>
      ))}
    </div>
  );
}
