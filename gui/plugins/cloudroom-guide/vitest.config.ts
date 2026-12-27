import { defineWorkspaceTestConfig } from "../../vitest.shared.js";

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    name: "room-plugin-cloudroom-guide",
    include: ["**/*.test.ts"],
    exclude: ["node_modules/**"],
  },
});
