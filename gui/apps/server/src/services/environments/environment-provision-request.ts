import type { EnvironmentProvisionCommand } from "@cloudroom/host-daemon-contract";

export type EnvironmentProvisionRequest = {
  readonly command: EnvironmentProvisionCommand;
};
