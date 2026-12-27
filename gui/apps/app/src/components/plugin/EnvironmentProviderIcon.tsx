import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import { ProviderIcon } from "./ProviderIcon";

interface EnvironmentProviderIconProps {
  provider: SystemEnvironmentProvider;
  className?: string;
}

export function EnvironmentProviderIcon(props: EnvironmentProviderIconProps) {
  return (
    <ProviderIcon
      providerKind="environment"
      fallback="Zap"
      provider={props.provider}
      className={props.className}
    />
  );
}
