import {
  derivePluginId,
  PLUGIN_SDK_MAJOR,
  PLUGIN_SDK_VERSION,
} from "@cloudroom/domain";

export function createPluginArtifactMeta(info: {
  packageName: string;
  pluginVersion: string;
  roomVersion: string;
}) {
  return {
    sdkMajor: PLUGIN_SDK_MAJOR,
    sdkVersion: PLUGIN_SDK_VERSION,
    artifactFormatVersion: 1,
    pluginId: derivePluginId(info.packageName),
    pluginVersion: info.pluginVersion,
    builtWith: {
      roomVersion: info.roomVersion,
      pluginSdkVersion: PLUGIN_SDK_VERSION,
    },
  } as const;
}
