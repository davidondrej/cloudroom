import { defineWorkspaceTestConfig } from "../../vitest.shared.js";

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    name: "room-plugin-director",
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
