import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineWorkspaceTestConfig } from "../../vitest.shared.js";
import { sharedUiEnvSeam } from "./vite-shared-ui-seam.js";

export default defineWorkspaceTestConfig({
  plugins: [sharedUiEnvSeam(), react()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "./src") } },
  test: {
    environment: "jsdom",
    include: ["test/chat-screen.test.tsx"],
    setupFiles: ["src/test/setup.ts"],
    globalSetup: ["../../tests/integration/helpers/app-server.ts"],
    testTimeout: 60_000,
    retry: 1, // About 1 in 100 steers reaches the agent only after its turn (cause unknown, 2026-12-28).
  },
});
