import * as semver from "@cloudroom/domain/semver";
import { PLUGIN_SDK_VERSION, ROOM_APP_COMPAT_VERSION } from "@cloudroom/domain";

export function isPluginSdkRangeSatisfied(range: string): boolean {
  if (semver.validRange(range) === null) return false;
  if (semver.satisfies(PLUGIN_SDK_VERSION, range)) return true;

  const minimum = semver.minVersion(range);
  if (minimum === null) return false;
  return (
    semver.major(minimum) === semver.major(PLUGIN_SDK_VERSION) &&
    semver.gte(PLUGIN_SDK_VERSION, minimum)
  );
}

export function pluginSdkRangeProblem(range: string): string {
  return `requires Cloudroom plugin SDK ${range}, running SDK is ${PLUGIN_SDK_VERSION}`;
}

export function roomCompatAppVersion(appVersion: string): string {
  const parsed = semver.coerce(appVersion);
  return parsed?.version === "0.0.0" ? appVersion : ROOM_APP_COMPAT_VERSION;
}
