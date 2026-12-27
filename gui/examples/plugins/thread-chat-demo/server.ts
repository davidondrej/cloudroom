import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

export default function plugin(bb: RoomPluginApi) {
  bb.log.info("thread-chat-demo loaded (frontend-only demo)");
}
