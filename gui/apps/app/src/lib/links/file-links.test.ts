import { expect, it } from "vitest";
import { resolveThreadLocalFileLink } from "./file-links";

const UNIX = "/home/me/app";
const WINDOWS = "C:\\Users\\me\\app";

const resolve = (path: string, workspaceRootPath: string, folder?: true) =>
  resolveThreadLocalFileLink({
    link: { path, folder, lineRange: null },
    workspaceRootPath,
    threadStorageRootPath: "/home/me/.data/t1",
    hostFileLinksAvailable: true,
  });

it.each([
  ["/home/me/app/src/a.ts", UNIX, "workspace", "src/a.ts"],
  ["/home/me/app/x/../b.ts", UNIX, "workspace", "b.ts"],
  ["/home/me/.data/t1/x.md", UNIX, "thread-storage", "x.md"],
  ["C:\\Users\\me\\app\\src\\a.ts", WINDOWS, "workspace", "src/a.ts"],
  ["c:/Users/me/app/a.ts", WINDOWS, "workspace", "a.ts"],
])("opens %s inside %s", (path, root, place, relativePath) => {
  expect(resolve(path, root)).toMatchObject({
    kind: `open-${place}-path`,
    request: { relativePath },
  });
});

it("opens a file outside the workspace on the machine, and no relative path", () => {
  const kind = (path: string, root = UNIX) => resolve(path, root).kind;
  expect(kind("/home/me/app/../key")).toBe("open-host-path");
  expect(kind("/home/me/app2/a.ts")).toBe("open-host-path");
  expect(kind("D:\\notes.txt", WINDOWS)).toBe("open-host-path");
  expect(kind("src/a.ts")).toBe("error");
  expect(kind("/skills")).toBe("app-route");
});
