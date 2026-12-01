export const DEFAULT_ENV_SETUP_SCRIPT_NAME = ".room-env-setup.sh";
export const LEGACY_ENV_SETUP_SCRIPT_NAME = ".bb-env-setup.sh";
export const DEFAULT_ENV_TEARDOWN_SCRIPT_NAME = ".room-env-teardown.sh";
export const LEGACY_ENV_TEARDOWN_SCRIPT_NAME = ".bb-env-teardown.sh";
export const ENV_SETUP_SCRIPT_NAMES = [
  DEFAULT_ENV_SETUP_SCRIPT_NAME,
  LEGACY_ENV_SETUP_SCRIPT_NAME,
] as const;
export const ENV_TEARDOWN_SCRIPT_NAMES = [
  DEFAULT_ENV_TEARDOWN_SCRIPT_NAME,
  LEGACY_ENV_TEARDOWN_SCRIPT_NAME,
] as const;
