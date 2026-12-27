import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { experimental_createHostUsageSource } from "@cloudroom/plugin-sdk/provider-usage";
import * as usageContract from "./usage-contract.js";

const SOURCE_IDENTITY = {
  pluginId: "provider-claude-code",
  providerId: "claude-code",
} as const;

export function registerUsageSource(room: RoomPluginApi): void {
  const hostSource = experimental_createHostUsageSource(
    room,
    SOURCE_IDENTITY,
    usageContract,
  );
  room.rpc.register(
    usageContract.usageSourceRpcContract,
    {
      [usageContract.usageListMethod]: hostSource.listResources,
      [usageContract.usageFetchMethod]: hostSource.getResource,
    },
    {
      experimental_description:
        "Host-local usage owned by the claude-code provider plugin. Inventory reads metadata only. Independent of display plugins.",
      experimental_discoverable: true,
    },
  );
}
