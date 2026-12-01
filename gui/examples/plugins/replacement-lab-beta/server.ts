import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

export default function replacementLabBeta(bb: RoomPluginApi) {
  bb.log.info("Replacement Lab Beta loaded");
}
