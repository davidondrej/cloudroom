import { describe, expect, it } from "vitest";
import {
  buildLocalFileAnchorHref,
  parseLocalFileHref,
  resolveRelativeLocalFileHref,
  type MarkdownAbsoluteLocalFileLinkRouting,
} from "./markdown-local-file-link.js";

const TRUSTED_HOST_ABSOLUTE_LINKS = {
  kind: "trusted-host",
} satisfies MarkdownAbsoluteLocalFileLinkRouting;
const CONTAINED_WORKSPACE_ABSOLUTE_LINKS = {
  kind: "contained",
  rootPath: "/workspace",
} satisfies MarkdownAbsoluteLocalFileLinkRouting;

describe("parseLocalFileHref", () => {
  it("parses absolute local paths and file URLs with optional line numbers", () => {
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: null,
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:12",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 12 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts#L12",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 12 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts#L12-L15",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 15 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts#L12C3-L15C8",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 15 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:12:34",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 12 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:12-15",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 15 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "file:///workspace/src/file-url.ts#L4",
      }),
    ).toEqual({
      path: "/workspace/src/file-url.ts",
      lineRange: { startLineNumber: 4, endLineNumber: 4 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/work%20space/app.ts:3",
      }),
    ).toEqual({
      path: "/work space/app.ts",
      lineRange: { startLineNumber: 3, endLineNumber: 3 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts#L12-15",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 15 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:12:0",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts",
      lineRange: { startLineNumber: 12, endLineNumber: 12 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:1:2-5",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts:1",
      lineRange: { startLineNumber: 2, endLineNumber: 5 },
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/app.ts:1:2:3",
      }),
    ).toEqual({
      path: "/workspace/src/app.ts:1",
      lineRange: { startLineNumber: 2, endLineNumber: 2 },
    });
  });

  it("applies the same containment policy to absolute paths and file URLs", () => {
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        href: "/workspace/src/../README",
      }),
    ).toEqual({
      lineRange: null,
      path: "/workspace/README",
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        href: "file:///workspace/src/../README",
      }),
    ).toEqual({
      lineRange: null,
      path: "/workspace/README",
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        href: "/etc/shadow",
      }),
    ).toBeNull();
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        href: "file:///etc/shadow",
      }),
    ).toBeNull();
  });

  it("rejects hrefs that are not unambiguous absolute local files", () => {
    for (const href of [
      "apps/app/src/main.tsx",
      "README.md",
      "https://example.test",
      "file:///workspace/app.ts?foo=1",
      "file://host/workspace/app.ts",
      "//workspace/app.ts",
      "/workspace/app.ts:0",
      "/workspace/app.ts:0:12",
      "/workspace/app.ts:12-0",
      "/workspace/app.ts:999999999999999999999",
      "/workspace/app.ts#L0",
      "/workspace/app.ts#L10-L9",
      "/workspace/app.ts#L10-L999999999999999999999",
      "/workspace/app.ts#",
      "/workspace/with#hash/app.ts#L12",
      "/workspace/app.ts:10-9",
      "/work%00space/file.ts",
      "/workspace/no-extension",
    ]) {
      expect(
        parseLocalFileHref({
          absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
          href,
        }),
      ).toBeNull();
    }
  });

  it("parses folder links only where folders are asked for", () => {
    const parseFolder = (href: string) =>
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        folders: true,
        href,
      });
    for (const href of [
      "/workspace/src/",
      "/workspace/src",
      "file:///workspace/src/",
      "C:/workspace/src/",
    ]) {
      expect(parseFolder(href)?.folder).toBe(true);
    }
    expect(parseFolder("/workspace/docs.v2/")?.path).toBe("/workspace/docs.v2");
    // An app bundle is a folder link too. On macOS the Finder target selects it instead of
    // launching it (local-open-targets' "Finder with folders" tests).
    expect(parseFolder("/Users/me/proj/Docs.app/")).toEqual({
      folder: true,
      lineRange: null,
      path: "/Users/me/proj/Docs.app",
    });
    expect(parseFolder("/workspace/app.ts")?.folder).toBeUndefined();
    for (const href of [
      "/",
      "C:/",
      "C:\\",
      "/workspace/Makefile:12",
      "/workspace/Makefile:0",
      "/workspace/src#x",
    ]) {
      expect(parseFolder(href)).toBeNull();
    }
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        folders: true,
        href: "/workspace/src/",
      }),
    ).toEqual({
      folder: true,
      lineRange: null,
      path: "/workspace/src",
    });
    // An extensionless file:// URL stays a file link; a Local thread asks its host on click (#4190).
    expect(parseFolder("file:///workspace/src")).toEqual({
      lineRange: null,
      maybeFolder: true,
      path: "/workspace/src",
    });
    expect(parseFolder("file:///C:/src/Makefile#L3")).toEqual({
      lineRange: { startLineNumber: 3, endLineNumber: 3 },
      path: "C:/src/Makefile",
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: CONTAINED_WORKSPACE_ABSOLUTE_LINKS,
        folders: true,
        href: "/elsewhere/src/",
      }),
    ).toBeNull();
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/src/",
      }),
    ).toBeNull();
  });

  it("parses local file links with non-line fragments as the file path", () => {
    expect(
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href: "/workspace/app.ts#section",
      }),
    ).toEqual({
      path: "/workspace/app.ts",
      lineRange: null,
    });
    for (const href of [
      "/workspace/with#hash/app.ts:12",
      "/workspace/app.ts#bad/fragment",
      "/workspace/app.ts#one#two",
    ]) {
      expect(
        parseLocalFileHref({
          absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
          href,
        }),
      ).toBeNull();
    }
  });
});

describe("buildLocalFileAnchorHref", () => {
  it("rewrites absolute file-like paths while leaving non-file hrefs alone", () => {
    expect(
      buildLocalFileAnchorHref(
        {
          path: "apps/app/main.tsx",
          lineRange: { startLineNumber: 4, endLineNumber: 4 },
        },
        "apps/app/main.tsx:4",
      ),
    ).toBe("apps/app/main.tsx:4");
    expect(
      buildLocalFileAnchorHref(
        {
          path: "/workspace/src/app.ts",
          lineRange: { startLineNumber: 12, endLineNumber: 12 },
        },
        "/workspace/src/app.ts:12",
      ),
    ).toBe("file:///workspace/src/app.ts#L12");
    expect(
      buildLocalFileAnchorHref(
        { path: "/workspace/README.md", lineRange: null },
        "/workspace/README.md",
      ),
    ).toBe("file:///workspace/README.md");
    expect(
      buildLocalFileAnchorHref(
        { path: "/workspace/README.md", lineRange: null },
        "/workspace/README.md#intro",
      ),
    ).toBe("file:///workspace/README.md");
    expect(
      buildLocalFileAnchorHref(
        {
          path: "/work space/app.ts",
          lineRange: { startLineNumber: 3, endLineNumber: 3 },
        },
        "/work space/app.ts:3",
      ),
    ).toBe("file:///work%20space/app.ts#L3");
    expect(
      buildLocalFileAnchorHref(
        {
          path: "/work space/app.ts",
          lineRange: { startLineNumber: 3, endLineNumber: 5 },
        },
        "/work space/app.ts#L3-L5",
      ),
    ).toBe("file:///work%20space/app.ts#L3-L5");
  });

  it("encodes lone surrogates in parsed paths without throwing", () => {
    for (const [href, expected] of [
      ["/workspace/\uD800.ts", "file:///workspace/%EF%BF%BD.ts"],
      ["C:/src/repo/\uD800.ts", "file:///C:/src/repo/%EF%BF%BD.ts"],
    ] as const) {
      const link = parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST_ABSOLUTE_LINKS,
        href,
      });
      expect(buildLocalFileAnchorHref(link, href)).toBe(expected);
    }
  });

  it("rewrites parsed extensionless file URLs consistently with click handling", () => {
    expect(
      buildLocalFileAnchorHref(
        { path: "/workspace/no-extension", lineRange: null },
        "file:///workspace/no-extension",
      ),
    ).toBe("file:///workspace/no-extension");
  });
});

describe("resolveRelativeLocalFileHref", () => {
  it("normalizes relative paths that stay inside the containing root", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/storage/thr_1/current/docs",
        href: "../summary.md#L7",
        rootPath: "/storage/thr_1",
      }),
    ).toBe("/storage/thr_1/current/summary.md#L7");
  });

  it("keeps a relative folder's trailing slash", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "docs.v2/",
        rootPath: "/workspace",
      }),
    ).toBe("/workspace/docs.v2/");
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "Docs.app/",
        rootPath: "/workspace",
      }),
    ).toBe("/workspace/Docs.app/");
  });

  it("parses file line suffixes before checking URI schemes", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "Cargo.lock:14:33",
        rootPath: "/workspace",
      }),
    ).toBe("/workspace/Cargo.lock:14:33");
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "foo.md:5",
        rootPath: "/workspace",
      }),
    ).toBe("/workspace/foo.md:5");
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "foo:5",
        rootPath: "/workspace",
      }),
    ).toBe("/workspace/foo:5");
  });

  it("does not reinterpret URI schemes as relative file links", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href: "git+ssh://example.test/repo.git",
        rootPath: "/workspace",
      }),
    ).toBeNull();
  });

  it("rejects relative paths that escape the containing root", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/storage/thr_1/current/docs",
        href: "../../../secret.md",
        rootPath: "/storage/thr_1",
      }),
    ).toBeNull();
  });

  it.each([
    ["~"],
    ["~/.config/example.md"],
    ["%7E/.config/example.md"],
    ["~/.config/example.md:12"],
    ["~/notes.md#L3-L5"],
    ["~alice/notes.md"],
  ])("does not resolve home-relative href %s against the root", (href) => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href,
        rootPath: "/workspace",
      }),
    ).toBeNull();
  });

  it.each([
    ["~notes.md", "/workspace/~notes.md"],
    ["~$report.docx", "/workspace/~$report.docx"],
    ["~notes.md:3", "/workspace/~notes.md:3"],
    ["docs/~draft.md", "/workspace/docs/~draft.md"],
  ])("still resolves %s as a relative file", (href, expected) => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/workspace",
        href,
        rootPath: "/workspace",
      }),
    ).toBe(expected);
  });

  it("rejects encoded dot-segment escapes before local-file parsing", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "/storage/thr_1/current/docs",
        href: "%2e%2e/%2e%2e/%2e%2e/secret.md",
        rootPath: "/storage/thr_1",
      }),
    ).toBeNull();
  });
});

describe("Windows drive paths", () => {
  const trusted = { kind: "trusted-host" } as const;

  it("parses drive paths and file URLs with optional line numbers", () => {
    expect(
      parseLocalFileHref({
        absoluteLinks: trusted,
        href: "C:/src/repo/src/app.ts:12",
      }),
    ).toEqual({
      lineRange: { startLineNumber: 12, endLineNumber: 12 },
      path: "C:/src/repo/src/app.ts",
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: trusted,
        href: "C:\\src\\repo\\src\\app.ts",
      }),
    ).toEqual({
      lineRange: null,
      path: "C:\\src\\repo\\src\\app.ts",
    });
    expect(
      parseLocalFileHref({
        absoluteLinks: trusted,
        href: "file:///C:/src/repo/My%20Notes/plan.md#L3",
      }),
    ).toEqual({
      lineRange: { startLineNumber: 3, endLineNumber: 3 },
      path: "C:/src/repo/My Notes/plan.md",
    });
  });

  it("rejects network paths that Windows would open over SMB", () => {
    for (const href of [
      "/\\attacker.example\\share\\pixel.png",
      "/%5Cattacker.example%5Cshare%5Cpixel.png",
      "file:///%5Cattacker.example%5Cshare%5Cnotes.txt",
      "\\\\attacker.example\\share\\pixel.png",
    ]) {
      expect(parseLocalFileHref({ absoluteLinks: trusted, href })).toBeNull();
    }
  });

  it("rejects drive roots, directories, and drive-relative text", () => {
    for (const href of ["C:\\", "C:/src/repo/", "C:notes.md", "C:"]) {
      expect(parseLocalFileHref({ absoluteLinks: trusted, href })).toBeNull();
    }
  });

  it("contains drive paths in a workspace root without regard to case", () => {
    const contained = {
      kind: "contained",
      rootPath: "C:\\src\\repo",
    } as const;
    expect(
      parseLocalFileHref({
        absoluteLinks: contained,
        href: "c:/SRC/repo/src/app.ts",
      })?.path,
    ).toBe("C:\\SRC\\repo\\src\\app.ts");
    expect(
      parseLocalFileHref({
        absoluteLinks: contained,
        href: "C:/src/other/app.ts",
      }),
    ).toBeNull();
  });

  it("renders a drive path as a file URL the browser accepts", () => {
    expect(
      buildLocalFileAnchorHref(
        {
          lineRange: { startLineNumber: 5, endLineNumber: 9 },
          path: "C:\\src\\repo\\My Notes\\plan.md",
        },
        undefined,
      ),
    ).toBe("file:///C:/src/repo/My%20Notes/plan.md#L5-L9");
  });

  it("resolves a relative link under a Windows workspace root", () => {
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "C:\\src\\repo\\docs",
        href: "../src/app.ts:7",
        rootPath: "C:\\src\\repo",
      }),
    ).toBe("C:\\src\\repo\\src\\app.ts:7");
    expect(
      resolveRelativeLocalFileHref({
        baseDir: "C:\\src\\repo",
        href: "../outside.ts",
        rootPath: "C:\\src\\repo",
      }),
    ).toBeNull();
  });
});
