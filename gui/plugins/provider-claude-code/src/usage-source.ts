import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { experimental_createHostUsageSource } from "@cloudroom/plugin-sdk/provider-usage";
import * as contract from "./usage-contract.js";

export function registerUsageSource(room: RoomPluginApi) {
  const source = experimental_createHostUsageSource(
    room,
    { pluginId: "provider-claude-code", providerId: "claude-code" },
    contract,
  );
  room.rpc.register(
    contract.usageSourceRpcContract,
    {
      [contract.usageListMethod]: source.listResources,
      [contract.usageFetchMethod]: source.getResource,
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Host-local usage owned by the claude-code provider plugin. Inventory reads metadata only. Independent of display plugins.",
    },
  );
}
