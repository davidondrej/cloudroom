import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { CLOUD_RULES, RULES } from "./rules.js";

// The app lists `/swarm` in the "/" menu (CLOUDROOM_COMMANDS). When a message with it is sent,
// the server asks here for the rules and puts them first, hidden: `swarm-cloud` for a Local lead whose agents
// go to Cloud. No trigger: it is never searched.
export default function swarmPlugin(room: RoomPluginApi): void {
  room.ui.registerMentionProvider({
    id: "command",
    label: "Swarm",
    triggers: [],
    search: () => [],
    resolve: (item) => ({ context: item === "swarm-cloud" ? CLOUD_RULES : RULES }),
  });
}
