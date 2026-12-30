import type { ReactNode } from "react";
import { Link } from "react-router";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { PageShell } from "@/components/ui/page-shell.js";
import { SettingsDetailRow, SettingsRow, SettingsRowList, SettingsSection } from "@/components/ui/settings-section";

export function SettingsDetailFrame({
  after,
  backLabel,
  backTo,
  children,
  className,
  header,
}: {
  after?: ReactNode;
  backLabel?: string;
  backTo?: string;
  children: ReactNode;
  className?: string;
  header?: ReactNode;
}) {
  const backLink =
    backLabel && backTo ? (
      <Link to={backTo} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <Icon name="ChevronLeft" className="size-3.5" />
        {backLabel}
      </Link>
    ) : null;

  return (
    <PageShell contentClassName="pt-4 md:pt-5">
      <div className={cn("mx-auto w-full max-w-3xl", className)}>
        {header ? (
          <div className="space-y-3">
            {backLink}
            {header}
          </div>
        ) : (
          backLink
        )}
        {children}
      </div>
      {after}
    </PageShell>
  );
}

export const SettingsDetailPairs = ({ items }: { items: readonly [string, ReactNode][] }) => (
  <SettingsRowList>
    {items.map(([label, value]) => (
      <SettingsDetailRow key={label} label={label}>{value}</SettingsDetailRow>
    ))}
  </SettingsRowList>
);

export const DangerZoneSection = ({
  actionLabel,
  description,
  disabled,
  onAction,
}: {
  actionLabel: string;
  description: string;
  disabled?: boolean;
  onAction: () => void;
}) => (
  <SettingsSection title="Danger zone" description={description}>
    <SettingsRowList>
      <SettingsRow>
        <Button type="button" variant="destructive" size="sm" disabled={disabled} onClick={onAction}>
          {actionLabel}
        </Button>
      </SettingsRow>
    </SettingsRowList>
  </SettingsSection>
);
