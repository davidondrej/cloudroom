import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

export default function contentScriptExample(bb: RoomPluginApi) {
  bb.log.info("Content script example loaded");
}
