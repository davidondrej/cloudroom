import { Button } from "@cloudroom/shared-ui/button";
import { CHROME_SECTION_LABEL_CLASS } from "@cloudroom/shared-ui/chrome-style-tokens";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { Link } from "react-router";
import { useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { AppCommandShortcutPill } from "@/components/commands/AppCommandShortcutHint";
import {
  Sidebar,
  SidebarContent,
  useCloseMobileSidebar,
} from "@/components/ui/sidebar.js";
import { PROJECT_LIST_ACTION_BUTTON_CLASS } from "../project-list/action-buttons";
import { SidebarResizeHandle, SidebarTopReserveRow } from "../SidebarChrome";
import { SIDEBAR_STANDARD_ROW_PADDING_CLASS } from "../sidebarRowClasses";

const RETURN_LINK_CLASS =
  "flex h-9 w-full items-center gap-2.5 rounded-md px-2 text-sm font-medium text-sidebar-foreground transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:pointer-coarse:h-11";
const SECTION_LABEL_CLASS = cn(
  CHROME_SECTION_LABEL_CLASS,
  SIDEBAR_STANDARD_ROW_PADDING_CLASS,
);

function SectionBackHeader({ label, to }: { label: string; to: string }) {
  const dismissMobile = useCloseMobileSidebar();
  const backHint = useAppCommandShortcut("app.back");

  return (
    <div className="shrink-0 px-2 pt-2 pb-1">
      <Link
        to={to}
        onClick={dismissMobile}
        aria-keyshortcuts={backHint?.ariaKeyshortcuts}
        className={RETURN_LINK_CLASS}
      >
        <Icon
          name="ArrowLeft"
          className={cn(COARSE_POINTER_ICON_SIZE_CLASS, "text-primary-text")}
        />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {backHint ? (
          <AppCommandShortcutPill
            shortcut={backHint}
            className="border border-border-hairline bg-transparent opacity-100 max-md:pointer-coarse:hidden"
          />
        ) : null}
      </Link>
      <div className="mx-0.5 mt-2 h-px bg-sidebar-border" />
    </div>
  );
}

export function SectionSidebarIcon({ name }: { name: IconName }) {
  return <Icon name={name} className={COARSE_POINTER_ICON_SIZE_CLASS} />;
}

export function SectionSidebarLabel({ children }: { children: ReactNode }) {
  return <div className={SECTION_LABEL_CLASS}>{children}</div>;
}

function RowLabelBody({
  leading,
  label,
}: {
  leading?: ReactNode;
  label: string;
}) {
  return (
    <>
      {leading}
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
    </>
  );
}

export function SectionSidebarRow({
  active,
  children,
  className,
  label,
  to,
}: {
  active: boolean;
  children?: ReactNode;
  className?: string;
  label: string;
  to: string;
}) {
  const dismissMobile = useCloseMobileSidebar();
  const rowClass = cn(
    PROJECT_LIST_ACTION_BUTTON_CLASS,
    "w-full",
    className,
    active && "bg-sidebar-accent text-sidebar-foreground",
  );

  return (
    <Button asChild size="sm" variant="ghost" className={rowClass}>
      <Link
        to={to}
        onClick={dismissMobile}
        aria-current={active ? "page" : undefined}
      >
        <RowLabelBody leading={children} label={label} />
      </Link>
    </Button>
  );
}

export function SectionSidebarActionRow({
  children,
  label,
  onClick,
  testId,
}: {
  children: ReactNode;
  label: string;
  onClick: () => void;
  testId?: string;
}) {
  const dismissMobile = useCloseMobileSidebar();
  const trigger = () => {
    dismissMobile();
    onClick();
  };

  return (
    <Button
      size="sm"
      variant="ghost"
      data-testid={testId}
      className={cn(PROJECT_LIST_ACTION_BUTTON_CLASS, "w-full")}
      onClick={trigger}
    >
      <RowLabelBody leading={children} label={label} />
    </Button>
  );
}

export function SectionSidebar({
  backLabel,
  backTo,
  children,
  footer,
  isResizing,
  mobileHosted = false,
  onResizeMouseDown,
  testIdPrefix,
}: {
  backLabel: string;
  backTo: string;
  children: ReactNode;
  footer?: ReactNode;
  isResizing: boolean;
  mobileHosted?: boolean;
  onResizeMouseDown: (event: ReactMouseEvent<HTMLDivElement>) => void;
  testIdPrefix: string;
}) {
  const body = (
    <>
      <SidebarTopReserveRow
        testId={`${testIdPrefix}-sidebar-top-reserve-row`}
      />
      <SectionBackHeader label={backLabel} to={backTo} />
      <SidebarContent>
        <div className="min-w-0 px-2">{children}</div>
      </SidebarContent>
      {footer ? <div className="shrink-0 px-2 pb-2">{footer}</div> : null}
      <SidebarResizeHandle
        testId={`${testIdPrefix}-sidebar-resize-handle`}
        isResizing={isResizing}
        onMouseDown={onResizeMouseDown}
      />
    </>
  );

  return mobileHosted ? (
    <div
      data-testid={`${testIdPrefix}-sidebar-body`}
      className="flex min-h-0 flex-1 flex-col"
    >
      {body}
    </div>
  ) : (
    <Sidebar>{body}</Sidebar>
  );
}
