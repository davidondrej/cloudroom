import { createAppQueryClient } from "./query";
import { wsManager as live } from "./socket";

export const appQueryClient = createAppQueryClient({
  hearsChanges: () => live.getConnectionState() === "connected",
});
