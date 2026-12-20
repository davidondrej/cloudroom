// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import * as cloudMode from "@/cloud/cloud-mode";
import {
  asksHostIfFolder,
  isThreadHostFolder,
  readRowFilePath,
  resolveThreadLocalFileLink,
} from "./thread-local-file-links";

describe("resolveThreadLocalFileLink", () => {
  it("leaves app routes as normal navigation", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: null,
          path: "/projects/proj_gyz9przugq/threads/thr_rq7r4uv8zg",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project",
      }),
    ).toEqual({
      kind: "app-route",
    });
  });

  it("opens host file links when there is no ready local workspace", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: null,
          path: "/Users/me/project/src/file.ts",
        },
        threadStorageRootPath: null,
        workspaceRootPath: null,
      }),
    ).toEqual({
      kind: "open-host-path",
      request: {
        lineRange: null,
        path: "/Users/me/project/src/file.ts",
      },
    });
  });

  it("rejects file links when host-file context is unavailable", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: false,
        link: {
          lineRange: { startLineNumber: 12, endLineNumber: 14 },
          path: "/Users/me/.ssh/id_rsa",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project",
      }),
    ).toEqual({
      description:
        "Thread file links are only available when the thread has an environment.",
      kind: "error",
    });
  });

  it("reveals folder links under the same path rules as files", () => {
    const resolve = (hostFileLinksAvailable: boolean) =>
      resolveThreadLocalFileLink({
        hostFileLinksAvailable,
        link: { folder: true, lineRange: null, path: "/Users/me/other/" },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project",
      });
    expect(resolve(true)).toEqual({
      kind: "reveal-folder",
      path: "/Users/me/other",
    });
    expect(resolve(false).kind).toBe("error");
  });

  it("opens paths outside the workspace root as host files", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: { startLineNumber: 12, endLineNumber: 14 },
          path: "/Users/me/.ssh/id_rsa",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project",
      }),
    ).toEqual({
      kind: "open-host-path",
      request: {
        lineRange: { startLineNumber: 12, endLineNumber: 14 },
        path: "/Users/me/.ssh/id_rsa",
      },
    });
  });

  it("normalizes paths before checking workspace containment", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: { startLineNumber: 12, endLineNumber: 14 },
          path: "/Users/me/project/src/../src/file.ts",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project/",
      }),
    ).toEqual({
      kind: "open-workspace-path",
      request: {
        lineRange: { startLineNumber: 12, endLineNumber: 14 },
        path: "/Users/me/project/src/file.ts",
        relativePath: "src/file.ts",
        workspaceRootPath: "/Users/me/project",
      },
    });
  });

  it("opens a Windows path inside the workspace in any spelling", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: null,
          path: "c:/src/Repo/packages/app/file.ts",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "C:\\src\\repo",
      }),
    ).toEqual({
      kind: "open-workspace-path",
      request: {
        lineRange: null,
        path: "C:\\src\\Repo\\packages\\app\\file.ts",
        relativePath: "packages/app/file.ts",
        workspaceRootPath: "C:\\src\\repo",
      },
    });
  });

  it("rejects relative file links", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: { startLineNumber: 7, endLineNumber: 7 },
          path: "apps/app/src/main.tsx",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/Users/me/project",
      }),
    ).toEqual({
      description: "Thread file links must use absolute file paths.",
      kind: "error",
    });
  });

  it("does not mistake deeper filesystem paths for project routes", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: null,
          path: "/projects/my-repo/src/file.ts",
        },
        threadStorageRootPath: null,
        workspaceRootPath: "/projects/my-repo",
      }),
    ).toEqual({
      kind: "open-workspace-path",
      request: {
        lineRange: null,
        path: "/projects/my-repo/src/file.ts",
        relativePath: "src/file.ts",
        workspaceRootPath: "/projects/my-repo",
      },
    });
  });

  it("opens paths inside the known thread storage root as storage files", () => {
    expect(
      resolveThreadLocalFileLink({
        hostFileLinksAvailable: true,
        link: {
          lineRange: { startLineNumber: 4, endLineNumber: 6 },
          path: "/Users/me/.bb/thread-storage/thr_one/reports/preview.html",
        },
        threadStorageRootPath: "/Users/me/.bb/thread-storage/thr_one",
        workspaceRootPath: "/Users/me/project",
      }),
    ).toEqual({
      kind: "open-thread-storage-path",
      request: {
        lineRange: { startLineNumber: 4, endLineNumber: 6 },
        path: "/Users/me/.bb/thread-storage/thr_one/reports/preview.html",
        relativePath: "reports/preview.html",
        threadStorageRootPath: "/Users/me/.bb/thread-storage/thr_one",
      },
    });
  });
});

describe("readRowFilePath", () => {
  it("opens full and short paths, but not ~", () => {
    expect(readRowFilePath("/w/src/orb.js", undefined)).toBe("/w/src/orb.js");
    expect(readRowFilePath("src/orb.js", "/w")).toBe("/w/src/orb.js");
    expect(readRowFilePath("~/.zshrc", "/w")).toBeNull();
  });

  it("opens only images while the computer is off", () => {
    const off = vi.spyOn(cloudMode, "macIsOff").mockReturnValue(true);
    expect(readRowFilePath("/w/oldsam90.jpg", "/w")).toBe("/w/oldsam90.jpg");
    expect(readRowFilePath("/w/orb.js", "/w")).toBeNull();
    off.mockRestore();
    expect(readRowFilePath("/w/orb.js", "/w")).toBe("/w/orb.js");
  });
});

describe("asksHostIfFolder", () => {
  it("asks only for an extensionless file:// link a Local thread would open", () => {
    const click = (
      path: string,
      change: { cloud?: boolean; maybeFolder?: true; viewerChosen?: boolean },
    ) =>
      asksHostIfFolder({
        cloud: change.cloud ?? false,
        hostFileLinksAvailable: true,
        link: { lineRange: null, maybeFolder: change.maybeFolder, path },
        threadStorageRootPath: null,
        viewerChosen: change.viewerChosen ?? false,
        workspaceRootPath: "/w",
      });
    expect(click("C:/Users/me/exports", { maybeFolder: true })).toBe(true);
    expect(click("/w/Dockerfile", { maybeFolder: true, cloud: true })).toBe(
      false,
    );
    expect(
      click("/w/Dockerfile", { maybeFolder: true, viewerChosen: true }),
    ).toBe(false);
    expect(click("/projects/p/threads/t", { maybeFolder: true })).toBe(false);
    expect(click("/w/app.ts", {})).toBe(false);
  });
});

describe("isThreadHostFolder", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The host's answers: Dockerfile is a file, exports a folder, gone is missing.
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const host = (url: string) => {
    if (url.includes("/host-files/exist")) {
      return json(200, { existence: { "/w/exports": true, "/w/gone": false } });
    }
    if (url.includes("Dockerfile")) {
      return json(200, {
        path: "/w/Dockerfile",
        modifiedAtMs: 1,
        sizeBytes: 1,
      });
    }
    return url.includes("exports") || url.includes("gone")
      ? json(400, { code: "invalid_path", message: "Path is a directory" })
      : json(502, { code: "host_unavailable", message: "Host is offline" });
  };

  it("says folder only when the host refuses it as a file and has it", async () => {
    vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
      Promise.resolve(host(String(input))),
    );
    expect(await isThreadHostFolder("thr_1", "/w/Dockerfile")).toBe(false);
    expect(await isThreadHostFolder("thr_1", "/w/exports")).toBe(true);
    expect(await isThreadHostFolder("thr_1", "/w/gone")).toBe(false);
    expect(await isThreadHostFolder("thr_1", "/w/offline")).toBe(false);
  });
});
