import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

// The app draws the mask, so it is up before the first screen (apps/app/src/lib/streamer-mode-mask.ts).
// This plugin is its button, its settings and its command (app.tsx).
export default async function plugin(_Room: RoomPluginApi) {}
