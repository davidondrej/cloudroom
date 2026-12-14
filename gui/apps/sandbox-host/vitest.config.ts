import {
  defineWorkspaceTestConfig,
  sharedWorkerProjects,
} from "../../vitest.shared.js";

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    env: { BB_DATA_DIR: "/tmp/cloudroom-sandbox-host-test" },
    projects: sharedWorkerProjects({
      pkgDir: __dirname,
      name: "@cloudroom/sandbox-host",
      include: ["test/**/*.test.ts"],
    }),
  },
});
