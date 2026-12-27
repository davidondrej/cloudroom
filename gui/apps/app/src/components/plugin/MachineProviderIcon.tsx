import { ProviderIcon } from "./ProviderIcon";

export interface MachineProviderPresentation {
  id: string;
  displayName: string;
  icon: string;
  logoUrl: string | null;
}

interface MachineProviderIconProps {
  provider: MachineProviderPresentation;
  className?: string;
}

export function MachineProviderIcon(props: MachineProviderIconProps) {
  return (
    <ProviderIcon
      providerKind="machine"
      fallback="Zap"
      provider={props.provider}
      className={props.className}
    />
  );
}
