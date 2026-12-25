import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { experimental_createHostUsageSource } from "@cloudroom/plugin-sdk/provider-usage";
import * as usageContract from "./usage-contract.js";

const USAGE_SOURCE_CONFIG = {
  pluginId: "provider-codex",
  providerId: "codex",
} as const;

export function registerUsageSource(room: RoomPluginApi): void {
  const hostSource = experimental_createHostUsageSource(
    room,
    USAGE_SOURCE_CONFIG,
    usageContract,
  );
  room.rpc.register(
    usageContract.usageSourceRpcContract,
    {
      [usageContract.usageListMethod]: hostSource.listResources,
      [usageContract.usageFetchMethod]: hostSource.getResource,
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Host-local usage owned by the codex provider plugin. Inventory reads metadata only. Independent of display plugins.",
    },
  );
}
