import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

// The app counts the minutes for every user; this plugin only shows them (app.tsx).
export default async function plugin(_Room: RoomPluginApi) {}
