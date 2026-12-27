import type {
  RoomSdkAreas,
  ThreadForkArgs,
  ThreadPluginMetadataArgs,
  ThreadPluginMetadataUpdateArgs,
  ThreadSpawnArgs,
} from "@cloudroom/sdk";
import type { PluginBrowserRoomSdk } from "@cloudroom/plugin-sdk";

function withPluginThreadAttribution<
  TArgs extends ThreadForkArgs | ThreadSpawnArgs,
>(args: TArgs, pluginId: string): TArgs {
  const attribution: Pick<ThreadSpawnArgs, "origin" | "originPluginId"> =
    args.pluginMetadata !== undefined
      ? { origin: "plugin", originPluginId: pluginId }
      : args.origin === undefined || args.origin === "plugin"
        ? { origin: "plugin", originPluginId: args.originPluginId ?? pluginId }
        : { origin: args.origin };
  return { ...args, ...attribution };
}

export function bindSdkToPlugin(
  sdk: RoomSdkAreas,
  pluginId: string,
): PluginBrowserRoomSdk {
  return {
    ...sdk,
    threads: {
      ...sdk.threads,
      async experimental_listPluginMetadata(args: {
        threadIds: readonly string[];
        pluginId?: string;
        signal?: AbortSignal;
      }) {
        const threads = await Promise.all(
          args.threadIds.map(async (threadId) => ({
            threadId,
            metadata: await sdk.threads.getPluginMetadata({
              threadId,
              pluginId: args.pluginId ?? pluginId,
              ...(args.signal === undefined ? {} : { signal: args.signal }),
            }),
          })),
        );
        return { threads };
      },
      getPluginMetadata(
        args: Omit<ThreadPluginMetadataArgs, "pluginId"> & {
          pluginId?: string;
        },
      ) {
        return sdk.threads.getPluginMetadata({
          ...args,
          pluginId: args.pluginId ?? pluginId,
        });
      },
      updatePluginMetadata(
        args: Omit<ThreadPluginMetadataUpdateArgs, "pluginId"> & {
          pluginId?: string;
        },
      ) {
        return sdk.threads.updatePluginMetadata({
          ...args,
          pluginId: args.pluginId ?? pluginId,
        });
      },
      fork(args: ThreadForkArgs) {
        return sdk.threads.fork(withPluginThreadAttribution(args, pluginId));
      },
      spawn(args: ThreadSpawnArgs) {
        return sdk.threads.spawn(withPluginThreadAttribution(args, pluginId));
      },
    },
  };
}

const boundSdkByPlugin = new WeakMap<
  RoomSdkAreas,
  Map<string, PluginBrowserRoomSdk>
>();

export function getPluginBoundSdk(
  sdk: RoomSdkAreas,
  pluginId: string,
): PluginBrowserRoomSdk {
  let byPlugin = boundSdkByPlugin.get(sdk);
  if (byPlugin === undefined) {
    byPlugin = new Map();
    boundSdkByPlugin.set(sdk, byPlugin);
  }
  let bound = byPlugin.get(pluginId);
  if (bound === undefined) {
    bound = bindSdkToPlugin(sdk, pluginId);
    byPlugin.set(pluginId, bound);
  }
  return bound;
}
