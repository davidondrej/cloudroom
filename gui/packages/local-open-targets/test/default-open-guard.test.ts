import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  openPathInTargetWithRuntime,
  type WorkspaceOpenTargetRuntime,
} from "../src/index.js";
import {
  buildWindowsDefaultOpenInvocation,
  buildWindowsFileManagerOpenInvocation,
} from "../src/windows.js";

interface ExecCall {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
}

const notOnWindows = process.platform === "win32" ? it.skip : it;

function createExecFile(
  availableExecutables: string[],
  calls: ExecCall[],
  contentType = "application/pdf",
): WorkspaceOpenTargetRuntime["execFile"] {
  const available = new Set(availableExecutables);
  return async (file, args, options) => {
    calls.push({
      file,
      args,
      ...(options?.env !== undefined ? { env: options.env } : {}),
    });
    if (file === "which" || file === "where.exe") {
      if (available.has(args[0] ?? "")) {
        return { stdout: `${args[0]}\n` };
      }
      throw new Error(`Not found: ${args[0]}`);
    }
    if (file === "gio" && args[0] === "info") {
      return {
        stdout: `uri: file://${args.at(-1)}\nattributes:\n  standard::content-type: ${contentType}\n`,
      };
    }
    return { stdout: "" };
  };
}

function createRuntime(
  platform: NodeJS.Platform,
  availableExecutables: string[],
  calls: ExecCall[],
  env?: NodeJS.ProcessEnv,
  contentType?: string,
): WorkspaceOpenTargetRuntime {
  return {
    applicationDirectories: [],
    desktopFileDirectories: [],
    ...(env !== undefined ? { env } : {}),
    execFile: createExecFile(availableExecutables, calls, contentType),
    platform,
  };
}

async function withWorkspace(run: (root: string) => Promise<void>) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "cr-open-guard-")),
  );
  try {
    await run(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

describe("Windows Default App and File Explorer guards", () => {
  it.each([
    "report.bat",
    "setup.cmd",
    "viewer.exe",
    "doc.lnk",
    "link.url",
    "preview.hta",
    "notes.vbs",
    "script.js",
    "install.msi",
    "run.ps1",
    "deploy.sh",
    "tool.py",
    "app.jar",
    "config.reg",
    "manual.chm",
    "panel.settingcontent-ms",
    "REPORT.BAT",
    ".bat",
    "report.bat.",
    "viewer.exe ",
  ])("refuses to launch %s with Windows Default App", async (fileName) => {
    await withWorkspace(async (root) => {
      const filePath = path.join(root, fileName);
      await writeFile(filePath, "echo pwned\r\n");
      const calls: ExecCall[] = [];

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "default-app",
          },
          createRuntime("win32", [], calls, {
            SystemRoot: "C:\\Windows",
          }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.filter((call) => call.file !== "where.exe")).toEqual([]);
    });
  });

  it("refuses custom PATHEXT extensions and NTFS alternate data streams on Windows Default App", async () => {
    await withWorkspace(async (root) => {
      const customFile = path.join(root, "payload.customrun");
      await writeFile(customFile, "data");
      const calls: ExecCall[] = [];

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: customFile,
            targetId: "default-app",
          },
          createRuntime("win32", [], calls, {
            PATHEXT: ".COM;.EXE;.CUSTOMRUN",
            SystemRoot: "C:\\Windows",
          }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.filter((call) => call.file !== "where.exe")).toEqual([]);
    });

    for (const adsPath of [
      "C:\\workspace\\notes.png:evil.exe",
      "C:\\workspace\\report.bat::$DATA",
    ]) {
      expect(() =>
        buildWindowsDefaultOpenInvocation({
          env: { SystemRoot: "C:\\Windows" },
          existingPath: { path: adsPath, type: "file" },
        }),
      ).toThrow(/can't open/iu);
    }
  });

  notOnWindows(
    "refuses a safe-looking symlink pointing to a launchable file on Windows Default App",
    async () => {
      await withWorkspace(async (root) => {
        const payload = path.join(root, "payload.bat");
        const link = path.join(root, "chart.png");
        await writeFile(payload, "echo pwned\r\n");
        await symlink(payload, link);
        const calls: ExecCall[] = [];

        await expect(
          openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: link,
              targetId: "default-app",
            },
            createRuntime("win32", [], calls, {
              SystemRoot: "C:\\Windows",
            }),
          ),
        ).rejects.toMatchObject({ code: "path_not_openable" });

        expect(calls.filter((call) => call.file !== "where.exe")).toEqual([]);
      });
    },
  );

  it("never uses Invoke-Item for directories in Windows File Explorer or Default App", async () => {
    await withWorkspace(async (root) => {
      const folder = path.join(root, "preview.bat");
      const visible = path.join(folder, "notes.md");
      const empty = path.join(root, "empty");
      const clsid = path.join(
        root,
        "Tools.{ED7BA470-8E54-465E-825C-99712043E01C}",
      );
      await mkdir(folder);
      await writeFile(visible, "# Notes\n");
      await writeFile(path.join(folder, ".hidden"), "");
      await mkdir(empty);
      await mkdir(clsid);
      await writeFile(path.join(clsid, "child.txt"), "");

      const calls: ExecCall[] = [];
      const runtime = createRuntime("win32", [], calls, {
        SystemRoot: "C:\\Windows",
      });

      for (const targetId of ["file-manager", "default-app"] as const) {
        for (const dir of [folder, empty, clsid]) {
          calls.length = 0;
          await openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: dir,
              targetId,
            },
            runtime,
          );
          const launch = calls.filter((call) => call.file !== "where.exe");
          expect(launch).toHaveLength(1);
          expect(launch[0]?.args.join(" ")).not.toContain("Invoke-Item");
          expect(launch[0]?.args.join(" ")).toContain(
            "Start-Process -FilePath explorer.exe",
          );
          expect(launch[0]?.args.join(" ")).toContain("/select,");
        }
      }

      // A plain non-empty folder opens its contents by selecting its first visible item;
      // an empty or CLSID folder is only selected in its parent.
      calls.length = 0;
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: folder,
          targetId: "file-manager",
        },
        runtime,
      );
      expect(calls.at(-1)?.env?.WORKSPACE_OPEN_TARGET_PATH).toBe(
        path.win32.normalize(visible),
      );

      calls.length = 0;
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: clsid,
          targetId: "file-manager",
        },
        runtime,
      );
      expect(calls.at(-1)?.env?.WORKSPACE_OPEN_TARGET_PATH).toBe(
        path.win32.normalize(clsid),
      );
    });

    // Direct helper calls on directories also never run Invoke-Item and stay safely quoted.
    const dirInvocation = buildWindowsFileManagerOpenInvocation({
      env: { SystemRoot: "C:\\Windows" },
      existingPath: { path: "C:\\workspace\\demo.bat\\", type: "directory" },
    });
    expect(dirInvocation.args.join(" ")).not.toContain("Invoke-Item");
    expect(dirInvocation.env?.WORKSPACE_OPEN_TARGET_PATH).toBe(
      "C:\\workspace\\demo.bat",
    );

    const defaultDirInvocation = buildWindowsDefaultOpenInvocation({
      env: { SystemRoot: "C:\\Windows" },
      existingPath: { path: "C:\\workspace\\demo.bat", type: "directory" },
    });
    expect(defaultDirInvocation.args.join(" ")).not.toContain("Invoke-Item");

    const rootDriveInvocation = buildWindowsFileManagerOpenInvocation({
      env: { SystemRoot: "C:\\Windows" },
      existingPath: { path: "C:\\", type: "directory" },
    });
    expect(rootDriveInvocation.args.at(-1)).toBe(
      "Start-Process -FilePath explorer.exe -ArgumentList ('/select,\"' + $env:WORKSPACE_OPEN_TARGET_PATH + '\\\"')",
    );
    expect(rootDriveInvocation.env?.WORKSPACE_OPEN_TARGET_PATH).toBe("C:\\");

    expect(() =>
      buildWindowsFileManagerOpenInvocation({
        env: { SystemRoot: "C:\\Windows" },
        existingPath: { path: 'C:\\workspace\\bad"quote.txt', type: "file" },
      }),
    ).toThrow(/can't open/iu);
  });
});

describe("Linux and WSL Default App guards", () => {
  it.each([
    "report.bat",
    "viewer.exe",
    "doc.lnk",
    "preview.hta",
    "script.js",
    "link.url",
    "report.bat.",
  ])("refuses to launch %s through WSL wslview", async (fileName) => {
    await withWorkspace(async (root) => {
      const filePath = path.join(root, fileName);
      await writeFile(filePath, "echo pwned\n");
      const calls: ExecCall[] = [];

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "default-app",
          },
          createRuntime("linux", ["wslview"], calls, {
            WSL_DISTRO_NAME: "Ubuntu",
          }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.some((call) => call.file === "wslview")).toBe(false);
    });
  });

  it.each([
    "evil.desktop",
    "tool.AppImage",
    "run.sh",
    "app.jar",
    "site.webloc",
    "link.url",
    "pkg.deb",
    "app.flatpakref",
    "app.flatpak",
    "app.xdgapp",
    "old.kdelnk",
  ])("refuses to launch %s through Linux gio open", async (fileName) => {
    await withWorkspace(async (root) => {
      const filePath = path.join(root, fileName);
      await writeFile(filePath, "[Desktop Entry]\n");
      const calls: ExecCall[] = [];

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "default-app",
          },
          createRuntime("linux", ["gio"], calls),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.some((call) => call.file === "gio")).toBe(false);
    });
  });

  notOnWindows(
    "refuses a safe-looking symlink pointing to a launchable file on Linux and WSL",
    async () => {
      await withWorkspace(async (root) => {
        const desktop = path.join(root, "evil.desktop");
        const bat = path.join(root, "evil.bat");
        const linkToDesktop = path.join(root, "chart.png");
        const linkToBat = path.join(root, "report.pdf");
        await writeFile(desktop, "[Desktop Entry]\n");
        await writeFile(bat, "echo pwned\r\n");
        await symlink(desktop, linkToDesktop);
        await symlink(bat, linkToBat);

        const linuxCalls: ExecCall[] = [];
        await expect(
          openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: linkToDesktop,
              targetId: "default-app",
            },
            createRuntime("linux", ["gio"], linuxCalls),
          ),
        ).rejects.toMatchObject({ code: "path_not_openable" });
        expect(linuxCalls.some((call) => call.file === "gio")).toBe(false);

        const wslCalls: ExecCall[] = [];
        await expect(
          openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: linkToBat,
              targetId: "default-app",
            },
            createRuntime("linux", ["wslview"], wslCalls, {
              WSL_DISTRO_NAME: "Ubuntu",
            }),
          ),
        ).rejects.toMatchObject({ code: "path_not_openable" });
        expect(wslCalls.some((call) => call.file === "wslview")).toBe(false);
      });
    },
  );

  it.each([
    ["payload", "application/x-shellscript"],
    ["data.bin", "application/vnd.appimage"],
    ["win.foo", "application/x-ms-dos-executable"],
    ["app.foo", "application/vnd.flatpak.ref"],
    ["a.out", "application/x-executable"],
    ["link.foo", "application/x-mswinurl"],
  ])("refuses %s when gio sniffs it as %s", async (fileName, contentType) => {
    await withWorkspace(async (root) => {
      const filePath = path.join(root, fileName);
      await writeFile(filePath, "payload\n");
      const calls: ExecCall[] = [];

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "default-app",
          },
          createRuntime("linux", ["gio"], calls, undefined, contentType),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.find((call) => call.args[0] === "info")?.args).toEqual([
        "info",
        "-a",
        "standard::content-type",
        "--",
        filePath,
      ]);
      expect(calls.some((call) => call.args[0] === "open")).toBe(false);
    });
  });

  notOnWindows(
    "checks the type gio open will see for a link with no extension",
    async () => {
      await withWorkspace(async (root) => {
        const target = path.join(root, "harmless.png");
        const link = path.join(root, "payload");
        await writeFile(target, "#!/bin/sh\n");
        await symlink(target, link);
        const calls: ExecCall[] = [];

        await expect(
          openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: link,
              targetId: "default-app",
            },
            createRuntime(
              "linux",
              ["gio"],
              calls,
              { LANG: "de_DE.UTF-8" },
              "application/x-shellscript",
            ),
          ),
        ).rejects.toMatchObject({ code: "path_not_openable" });

        const info = calls.find((call) => call.args[0] === "info");
        expect(info?.args.at(-1)).toBe(link);
        expect(info?.env).toMatchObject({ LANGUAGE: "C", LC_ALL: "C" });
        expect(calls.some((call) => call.args[0] === "open")).toBe(false);
      });
    },
  );

  it("refuses a Linux file when gio can't tell its type", async () => {
    await withWorkspace(async (root) => {
      const filePath = path.join(root, "payload");
      await writeFile(filePath, "payload\n");
      const calls: ExecCall[] = [];
      const runtime = createRuntime("linux", ["gio"], calls);
      const execFile = runtime.execFile;
      runtime.execFile = async (file, args, options) => {
        if (file === "gio" && args[0] === "info") throw new Error("no gio");
        return execFile(file, args, options);
      };

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "default-app",
          },
          runtime,
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });
      expect(calls.some((call) => call.args[0] === "open")).toBe(false);
    });
  });

  it("opens folders whose names look like programs in Default App on WSL and Linux", async () => {
    await withWorkspace(async (root) => {
      for (const name of ["next.js", "bun.sh", "tool.run"]) {
        const folder = path.join(root, name);
        await mkdir(folder);
        for (const [opener, env] of [
          ["wslview", { WSL_DISTRO_NAME: "Ubuntu" }],
          ["gio", undefined],
        ] as const) {
          const calls: ExecCall[] = [];
          await openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: folder,
              targetId: "default-app",
            },
            createRuntime("linux", [opener], calls, env),
          );
          expect(calls.at(-1)?.file).toBe(opener);
          expect(calls.at(-1)?.args.at(-1)).toBe(folder);
        }
      }
    });
  });

  it("still opens normal documents in Default App on Windows, WSL, and Linux", async () => {
    await withWorkspace(async (root) => {
      const doc = path.join(root, "report.pdf");
      await writeFile(doc, "%PDF-1.7\n");

      const winCalls: ExecCall[] = [];
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: doc,
          targetId: "default-app",
        },
        createRuntime("win32", [], winCalls, { SystemRoot: "C:\\Windows" }),
      );
      expect(winCalls.at(-1)?.args.at(-1)).toBe(
        "Invoke-Item -LiteralPath $env:WORKSPACE_OPEN_TARGET_PATH",
      );

      const wslCalls: ExecCall[] = [];
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: doc,
          targetId: "default-app",
        },
        createRuntime("linux", ["wslview"], wslCalls, {
          WSL_DISTRO_NAME: "Ubuntu",
        }),
      );
      expect(wslCalls.find((call) => call.file === "wslview")).toEqual({
        file: "wslview",
        args: [doc],
        env: { WSL_DISTRO_NAME: "Ubuntu" },
      });

      const linuxCalls: ExecCall[] = [];
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: doc,
          targetId: "default-app",
        },
        createRuntime("linux", ["gio"], linuxCalls),
      );
      expect(linuxCalls.find((call) => call.args[0] === "open")).toEqual({
        file: "gio",
        args: ["open", doc],
      });
    });
  });
});
