import {
  defineWorkspaceTestConfig,
  sharedWorkerProjects,
} from "../../vitest.shared.js";

export default defineWorkspaceTestConfig({
  test: {
    silent: "passed-only",
    setupFiles: ["test/setup/stored-event-decode-freeze.ts"],
    env: {
      ROOM_DATA_DIR: "/tmp/cloudroom-server-test",
      ROOM_SERVER_PORT: "49161",
      ROOM_HOST_DAEMON_PORT: "49162",
    },
    projects: sharedWorkerProjects({
      pkgDir: __dirname,
      name: "@cloudroom/server",
      include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    }),
  },
});
