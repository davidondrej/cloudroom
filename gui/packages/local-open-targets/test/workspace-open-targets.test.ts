import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { sanitizeInheritedChildProcessEnv } from "@cloudroom/process-utils";
import {
  createWorkspaceOpenTargetRuntime,
  listWorkspaceOpenTargetsWithRuntime,
  openPathInTargetWithRuntime,
  type WorkspaceOpenTargetRuntime,
} from "../src/index.js";
import type { OpenPathInTargetArgs } from "../src/index.js";

// Terminal and iTerm2 are launched through osascript; the tests assert POSIX
// commands, so they can't pass on Windows. macOS and Linux run them.
const notOnWindows = it.skipIf(process.platform === "win32");

describe("default workspace open-target runtime", () => {
  it("exposes the resolved shell PATH without changing system-tool launches", async () => {
    const runtime = createWorkspaceOpenTargetRuntime({
      shellPath: "/Users/test/.local/bin:/usr/bin",
    });

    expect(runtime.env?.PATH).toBe("/Users/test/.local/bin:/usr/bin");
    const inheritedResult = await runtime.execFile(process.execPath, [
      "-e",
      "process.stdout.write(process.env.PATH ?? '')",
    ]);
    expect(inheritedResult.stdout).toBe(process.env.PATH ?? "");

    const userExecutableResult = await runtime.execFile(
      process.execPath,
      ["-e", "process.stdout.write(process.env.PATH ?? '')"],
      { env: runtime.env },
    );
    expect(userExecutableResult.stdout).toBe("/Users/test/.local/bin:/usr/bin");
  });
});

type ExecFileHandler = WorkspaceOpenTargetRuntime["execFile"];

interface ExecFileCall {
  args: string[];
  env?: NodeJS.ProcessEnv;
  file: string;
}

interface AvailableMacApplication {
  appPath: string;
  bundleId: string;
  displayName?: string;
}

interface CreateAvailableExecFileArgs {
  availableMacApplications?: AvailableMacApplication[];
  availableBundleIdSubstrings?: string[];
  availableExecutables?: string[];
  calls?: ExecFileCall[];
  fileAssociatedMacApplications?: AvailableMacApplication[];
}

function inAppleScriptString(value: string): string {
  return value.replaceAll("\\", "\\\\");
}

interface MacNameApp {
  appPath: string;
  bundleId: string | null;
}

interface MacNameLookup {
  apps?: MacNameApp[];
  defaultApp?: MacNameApp | null;
  runners?: MacNameApp[];
  types?: string[];
}

// What macOS prints for the lookup of a name's apps.
function macNameAnswer(lookup: MacNameLookup): string {
  return JSON.stringify({
    types: lookup.types ?? [],
    defaultApp: lookup.defaultApp ?? null,
    apps: lookup.apps ?? (lookup.defaultApp ? [lookup.defaultApp] : []),
    runners: lookup.runners ?? [],
  });
}

// The lookup of a name's apps; its last two arguments are the extension and the item kind.
const isNameLookup = (file: string, commandArgs: string[]) =>
  file === "osascript" &&
  commandArgs.some((arg) => arg.includes("typeWithFilenameExtension"));

interface CreateRuntimeArgs {
  applicationDirectories?: string[];
  desktopFileDirectories?: string[];
  env?: NodeJS.ProcessEnv;
  execFile?: ExecFileHandler;
  platform?: NodeJS.Platform;
}

function createRuntime(
  args: CreateRuntimeArgs = {},
): WorkspaceOpenTargetRuntime {
  return {
    applicationDirectories: args.applicationDirectories ?? [],
    desktopFileDirectories: args.desktopFileDirectories ?? [],
    execFile:
      args.execFile ??
      (async (file) => {
        if (file === "which" || file === "where.exe") {
          throw new Error("Executable not found");
        }
        return { stdout: "" };
      }),
    env: args.env,
    platform: args.platform ?? "darwin",
  };
}

function createAvailableExecFile(
  args: CreateAvailableExecFileArgs = {},
): ExecFileHandler {
  const availableBundleIdSubstrings = args.availableBundleIdSubstrings ?? [];
  const availableMacApplications: AvailableMacApplication[] = [
    ...(args.availableMacApplications ?? []),
    ...availableBundleIdSubstrings.map((bundleId) => ({
      appPath: `/Applications/${bundleId}.app`,
      bundleId,
    })),
  ];
  const availableExecutables = args.availableExecutables ?? [];
  const fileAssociatedMacApplications =
    args.fileAssociatedMacApplications ?? [];

  return async (file, commandArgs, options) => {
    const call: ExecFileCall = { file, args: commandArgs };
    if (options?.env !== undefined) {
      call.env = options.env;
    }
    args.calls?.push(call);

    if (file === "mdfind") {
      if (commandArgs.join(" ").includes("kMDItemContentType")) {
        return {
          stdout: `${availableMacApplications
            .map((application) => application.appPath)
            .join("\n")}\n`,
        };
      }
      return {
        stdout:
          availableMacApplications
            .filter((application) =>
              commandArgs.join(" ").includes(application.bundleId),
            )
            .map((application) => application.appPath)
            .join("\n") || "",
      };
    }

    if (file === "plutil") {
      const key = commandArgs[1];
      const plistPath = commandArgs.at(-1) ?? "";
      const application = availableMacApplications.find((candidate) =>
        plistPath.startsWith(path.join(candidate.appPath, "Contents")),
      );
      if (!application) {
        return { stdout: "" };
      }
      if (key === "CFBundleIdentifier") {
        return { stdout: `${application.bundleId}\n` };
      }
      if (key === "CFBundleDisplayName" || key === "CFBundleName") {
        return {
          stdout: `${application.displayName ?? path.basename(application.appPath, ".app")}\n`,
        };
      }
      return { stdout: "" };
    }

    if (file === "osascript" && commandArgs.includes("JavaScript")) {
      const apps = fileAssociatedMacApplications.map((application) => ({
        appPath: application.appPath,
        bundleId: application.bundleId,
      }));
      return {
        stdout: macNameAnswer({ defaultApp: apps[0] ?? null, apps }),
      };
    }

    if (file === "which" || file === "where.exe") {
      const executable = commandArgs[0];
      if (executable && availableExecutables.includes(executable)) {
        return {
          stdout: `/usr/local/bin/${executable}\n`,
        };
      }
      throw new Error("Executable not found");
    }
    if (file === "gio" && commandArgs[0] === "info") {
      return {
        stdout: "attributes:\n  standard::content-type: text/markdown\n",
      };
    }
    if (file === "wslpath") {
      return {
        stdout: `\\\\wsl.localhost\\Ubuntu${commandArgs.at(-1)?.replaceAll("/", "\\")}\n`,
      };
    }

    return { stdout: "" };
  };
}

describe("workspace open targets", () => {
  it("returns no targets on unsupported platforms without probing apps", async () => {
    const execFile = vi.fn(async () => ({ stdout: "" }));

    await expect(
      listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          execFile,
          platform: "freebsd",
        }),
      ),
    ).resolves.toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("discovers Linux platform targets and editor CLIs from PATH", async () => {
    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableExecutables: ["code", "gdbus", "gio", "x-terminal-emulator"],
        }),
        platform: "linux",
      }),
    );

    expect(targets.map((target) => target.id)).toEqual([
      "vscode",
      "default-app",
      "file-manager",
      "terminal",
    ]);
    expect(targets.find((target) => target.id === "vscode")).toMatchObject({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: true,
        openFileAtLine: true,
      },
      kind: "editor",
      label: "VS Code",
    });
    expect(
      targets.find((target) => target.id === "file-manager"),
    ).toMatchObject({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: false,
        openFileAtLine: false,
      },
      kind: "file-manager",
      label: "File Manager",
    });
  });

  it("discovers Linux desktop apps outside app-specific adapters", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-desktop-apps-"));
    const desktopDirectory = path.join(root, "applications");
    await mkdir(desktopDirectory, { recursive: true });
    await writeFile(
      path.join(desktopDirectory, "mockedit.desktop"),
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Mock Edit",
        "Categories=Utility;TextEditor;",
        "Exec=mockedit --open %f",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(desktopDirectory, "hidden.desktop"),
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Hidden App",
        "NoDisplay=true",
        "Categories=TextEditor;",
        "Exec=hidden %f",
        "",
      ].join("\n"),
    );
    await Promise.all(
      [
        ["files", "Files", "FileManager", "files %f"],
        ["terminal", "Terminal", "TerminalEmulator", "terminal %f"],
        // kitty runs a path added to its command line as a program.
        ["kitty", "Kitty", "TerminalEmulator", "kitty"],
      ].map(async ([id, name, category, exec]) =>
        writeFile(
          path.join(desktopDirectory, `${id}.desktop`),
          [
            "[Desktop Entry]",
            "Type=Application",
            `Name=${name}`,
            `Categories=System;${category};`,
            `Exec=${exec}`,
            "",
          ].join("\n"),
        ),
      ),
    );
    await writeFile(
      path.join(desktopDirectory, "unrelated.desktop"),
      [
        "[Desktop Entry]",
        "Type=Application",
        "Name=Music Player",
        "Categories=AudioVideo;Player;",
        "MimeType=audio/mpeg;inode/directory;",
        "Exec=music-player %f",
        "",
      ].join("\n"),
    );

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          desktopFileDirectories: [desktopDirectory],
          platform: "linux",
        }),
      );

      expect(targets).toEqual(
        [
          ["desktop-app:mockedit", "Mock Edit"],
          ["desktop-app:terminal", "Terminal"],
        ].map(([id, label]) => ({
          capabilities: {
            openDirectory: true,
            openFile: true,
            openFileAtColumn: false,
            openFileAtLine: false,
          },
          icon: { kind: "symbol", name: "app" },
          id,
          kind: "native-app",
          label,
        })),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers WSL default app and file manager integrations", async () => {
    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        env: { WSL_DISTRO_NAME: "Ubuntu" },
        execFile: createAvailableExecFile({
          availableExecutables: ["powershell.exe", "wslview"],
        }),
        platform: "linux",
      }),
    );

    expect(targets.map((target) => target.id)).toEqual([
      "default-app",
      "file-manager",
    ]);
    expect(targets.find((target) => target.id === "default-app")).toMatchObject(
      {
        label: "Default App",
        kind: "default-app",
      },
    );
    expect(
      targets.find((target) => target.id === "file-manager"),
    ).toMatchObject({
      label: "File Manager",
      kind: "file-manager",
    });
  });

  it("returns no targets for unsupported platforms", async () => {
    const execFile = vi.fn(async () => ({ stdout: "" }));

    await expect(
      listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          execFile,
          platform: "freebsd",
        }),
      ),
    ).resolves.toEqual([]);
    expect(execFile).not.toHaveBeenCalled();
  });

  it("opens WSL paths with the configured default app bridge", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["wslview"],
      calls,
    });

    try {
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "default-app",
        },
        createRuntime({
          env: { WSL_DISTRO_NAME: "Ubuntu" },
          execFile,
          platform: "linux",
        }),
      );

      expect(calls.find((call) => call.file === "wslview")).toEqual({
        file: "wslview",
        args: [filePath],
        env: { WSL_DISTRO_NAME: "Ubuntu" },
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens WSL paths with the file manager bridge through the Linux runtime", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["powershell.exe"],
      calls,
    });

    try {
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "file-manager",
        },
        createRuntime({
          env: { WSL_DISTRO_NAME: "Ubuntu" },
          execFile,
          platform: "linux",
        }),
      );

      expect(calls.find((call) => call.file === "wslpath")?.args).toEqual([
        "-w",
        filePath,
      ]);
      expect(calls.at(-1)).toMatchObject({
        file: "powershell.exe",
        env: {
          WORKSPACE_OPEN_TARGET_PATH: `\\\\wsl.localhost\\Ubuntu${filePath.replaceAll("/", "\\")}`,
          WSLENV: "WORKSPACE_OPEN_TARGET_PATH",
          WSL_DISTRO_NAME: "Ubuntu",
        },
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("rejects unsupported non-Linux open requests", async () => {
    await expect(
      openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: "/tmp/workspace",
          targetId: "default-app",
        },
        createRuntime({ platform: "freebsd" }),
      ),
    ).rejects.toMatchObject({
      code: "unsupported_platform",
    });
  });

  it("opens Linux files with discovered editor CLIs", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["code"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "vscode",
        },
        createRuntime({
          env: { PATH: "/Users/test/.local/bin:/usr/bin" },
          execFile,
          platform: "linux",
        }),
      );

      expect(calls.find((call) => call.file === "code")).toEqual({
        file: "code",
        args: ["-g", `${filePath}:15:6`],
        env: { PATH: "/Users/test/.local/bin:/usr/bin" },
      });
      expect(
        calls.find((call) => call.file === "which" && call.args[0] === "code")
          ?.env,
      ).toEqual({ PATH: "/Users/test/.local/bin:/usr/bin" });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens Linux desktop app targets from desktop Exec entries", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-desktop-open-"));
    const desktopDirectory = path.join(root, "applications");
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(desktopDirectory, { recursive: true });
      await mkdir(workspacePath, { recursive: true });
      await writeFile(filePath, "# Notes\n");
      await writeFile(
        path.join(desktopDirectory, "mockedit.desktop"),
        [
          "[Desktop Entry]",
          "Type=Application",
          "Name=Mock Edit",
          "Categories=TextEditor;",
          "Exec=mockedit --open %f",
          "",
        ].join("\n"),
      );

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "desktop-app:mockedit",
        },
        createRuntime({
          desktopFileDirectories: [desktopDirectory],
          execFile,
          platform: "linux",
        }),
      );

      expect(calls.find((call) => call.file === "mockedit")).toEqual({
        file: "mockedit",
        args: ["--open", filePath],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens Linux paths with gio as the default app, never xdg-open", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const open = (availableExecutables: string[], calls: ExecFileCall[]) =>
      openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "default-app",
        },
        createRuntime({
          execFile: createAvailableExecFile({ availableExecutables, calls }),
          platform: "linux",
        }),
      );

    try {
      await writeFile(filePath, "# Notes\n");
      const calls: ExecFileCall[] = [];

      await open(["gio", "xdg-open"], calls);
      // xdg-open outside GNOME, KDE, and Xfce picks the app from the file's content.
      await expect(open(["xdg-open"], calls)).rejects.toThrow(
        "Default app opener is unavailable",
      );

      expect(calls.filter((call) => call.file !== "which")).toEqual([
        {
          file: "gio",
          args: ["info", "-a", "standard::content-type", "--", filePath],
          env: { LANGUAGE: "C", LC_ALL: "C" },
        },
        { file: "gio", args: ["open", filePath] },
      ]);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens remote SSH paths in a Linux terminal", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["ssh", "x-terminal-emulator"],
      calls,
    });

    await openPathInTargetWithRuntime(
      {
        context: {
          kind: "remote-ssh",
          sshAuthority: "devbox",
        },
        columnNumber: 8,
        lineNumber: 42,
        path: "/home/me/project/src/file.ts",
        targetId: "terminal",
      },
      createRuntime({ execFile, platform: "linux" }),
    );

    const terminalCall = calls.find(
      (call) => call.file === "x-terminal-emulator",
    );
    expect(terminalCall).toBeDefined();
    expect(terminalCall?.args.slice(0, 5)).toEqual([
      "-e",
      "ssh",
      "-t",
      "--",
      "devbox",
    ]);
    expect(terminalCall?.args.at(-1)).toContain("/home/me/project/src/file.ts");
    expect(terminalCall?.args.at(-1)).toContain("42");
    expect(terminalCall?.args.at(-1)).toContain("8");
  });

  it("discovers built-in targets and bundle-id matches", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["dev.zed.Zed"],
      calls,
    });

    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile,
      }),
    );

    expect(targets.map((target) => target.id)).toEqual([
      "zed",
      "finder",
      "terminal",
      "default-app",
    ]);
    expect(targets.find((target) => target.id === "default-app")).toEqual({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: false,
        openFileAtLine: false,
      },
      icon: { kind: "symbol", name: "default-app" },
      id: "default-app",
      kind: "default-app",
      label: "Default App",
    });
    expect(targets.find((target) => target.id === "terminal")).toMatchObject({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: true,
        openFileAtLine: true,
      },
      id: "terminal",
      label: "Terminal",
    });
    expect(targets.find((target) => target.id === "finder")).toMatchObject({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: false,
        openFileAtLine: false,
      },
      id: "finder",
      label: "Finder",
    });
    expect(
      calls.some((call) => call.args.join(" ").includes("com.apple.finder")),
    ).toBe(false);
    expect(
      calls.some((call) => call.args.join(" ").includes("com.apple.Terminal")),
    ).toBe(false);
  });

  it("opens paths with the macOS default app", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const textEdit = {
      appPath: "/System/Applications/TextEdit.app",
      bundleId: "com.apple.TextEdit",
    };
    const execFile = createAvailableExecFile({
      calls,
      fileAssociatedMacApplications: [textEdit],
    });

    try {
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 3,
          lineNumber: 12,
          path: filePath,
          targetId: "default-app",
        },
        createRuntime({
          env: { PATH: "/Users/test/.local/bin:/usr/bin" },
          execFile,
        }),
      );

      // The app comes from the name ("md", a file), and gets the path as a document.
      expect(
        calls
          .find((call) => isNameLookup(call.file, call.args))
          ?.args.slice(-2),
      ).toEqual(["md", "file"]);
      expect(calls.filter((call) => call.file === "open")).toEqual([
        { file: "open", args: ["-a", textEdit.appPath, "--", filePath] },
      ]);
      expect(calls.some((call) => call.file === "which")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("reveals files in Finder", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["open"],
      calls,
    });

    try {
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "finder",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-R", "--", filePath],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  describe("Finder with folders", () => {
    // Answers the plain-folder check as macOS would, and records every command.
    function finderExecFile(
      calls: ExecFileCall[],
      answer: (folder: string) => Promise<string> | string,
    ): ExecFileHandler {
      return async (file, commandArgs) => {
        calls.push({ file, args: commandArgs });
        if (file === "osascript") {
          return { stdout: `${await answer(commandArgs.at(-1) ?? "")}\n` };
        }
        return { stdout: "" };
      };
    }

    async function openInFinder(
      target: string,
      execFile: ExecFileHandler,
      targetId = "finder",
    ) {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: target,
          targetId,
        },
        createRuntime({ execFile }),
      );
    }

    async function withWorkspace(test: (root: string) => Promise<void>) {
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), "bb-workspace-")),
      );
      try {
        await test(root);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }

    async function makeApp(root: string, name = "Docs.app") {
      const appPath = path.join(root, name);
      await mkdir(path.join(appPath, "Contents", "MacOS"), { recursive: true });
      await writeFile(path.join(appPath, "Contents", "Info.plist"), "");
      return appPath;
    }

    // Finder is only ever asked to select an item, which never runs anything.
    function onlyReveals(calls: ExecFileCall[]) {
      const opens = calls.filter((call) => call.file === "open");
      expect(opens.every((call) => call.args[0] === "-R")).toBe(true);
      return opens.map((call) => call.args);
    }

    it("selects a folder link's app instead of launching it", async () => {
      // Chat's `[docs](/abs/proj/Docs.app/)` and a README's `[docs](Docs.app/)` both send this.
      await withWorkspace(async (root) => {
        const appPath = await makeApp(root);
        const calls: ExecFileCall[] = [];
        const execFile = finderExecFile(calls, () => "other");

        await openInFinder(appPath, execFile);
        await openInFinder(appPath, execFile, "mac-app:com.apple.finder");

        expect(onlyReveals(calls)).toEqual([
          ["-R", "--", appPath],
          ["-R", "--", appPath],
        ]);
      });
    });

    notOnWindows(
      "shows a real folder's contents by selecting its first visible item",
      async () => {
        await withWorkspace(async (root) => {
          const folder = path.join(root, "project");
          await mkdir(path.join(folder, "Src"), { recursive: true });
          await writeFile(path.join(folder, "b.txt"), "");
          await writeFile(path.join(folder, ".hidden"), "");
          await writeFile(path.join(folder, "0\r"), "");
          await symlink(
            path.join(folder, "b.txt"),
            path.join(folder, "0-link"),
          );
          const link = path.join(root, "docs");
          await symlink(folder, link);
          const calls: ExecFileCall[] = [];

          await openInFinder(
            link,
            finderExecFile(calls, () => "folder"),
          );

          expect(
            calls.find((call) => call.file === "osascript")?.args.at(-1),
          ).toBe(folder);
          expect(onlyReveals(calls)).toEqual([
            ["-R", "--", path.join(folder, "b.txt")],
          ]);
        });
      },
    );

    it("selects the folder itself when it is empty or the check fails", async () => {
      await withWorkspace(async (root) => {
        const empty = path.join(root, "empty");
        await mkdir(empty);
        await writeFile(path.join(empty, ".DS_Store"), "");
        const full = path.join(root, "full");
        await mkdir(full);
        await writeFile(path.join(full, "a.txt"), "");
        const calls: ExecFileCall[] = [];

        await openInFinder(
          empty,
          finderExecFile(calls, () => "folder"),
        );
        for (const answer of [
          () => "",
          () => Promise.reject(new Error("osascript failed")),
        ]) {
          await openInFinder(full, finderExecFile(calls, answer));
        }

        expect(onlyReveals(calls)).toEqual([
          ["-R", "--", empty],
          ["-R", "--", full],
          ["-R", "--", full],
        ]);
      });
    });

    notOnWindows(
      "never launches a folder that turns into an app after the check",
      async () => {
        await withWorkspace(async (root) => {
          const appPath = await makeApp(root, "Payload.app");
          const folder = path.join(root, "project");
          await mkdir(folder);
          await writeFile(path.join(folder, "a.txt"), "");
          const calls: ExecFileCall[] = [];

          await openInFinder(
            folder,
            finderExecFile(calls, async () => {
              await rename(folder, path.join(root, "project-old"));
              await symlink(appPath, folder);
              return "folder";
            }),
          );

          expect(onlyReveals(calls)).toEqual([
            ["-R", "--", path.join(folder, "Contents")],
          ]);
        });
      },
    );
  });

  describe("Default App and listed apps on macOS", () => {
    const app = (appPath: string, bundleId: string) => ({ appPath, bundleId });
    const preview = app(
      "/System/Applications/Preview.app",
      "com.apple.Preview",
    );
    const terminal = app(
      "/System/Applications/Utilities/Terminal.app",
      "com.apple.Terminal",
    );
    const cmux = app("/Applications/cmux.app", "com.cmuxterm.app");
    const installer = app(
      "/System/Library/CoreServices/Installer.app",
      "com.apple.installer",
    );
    const finder = app(
      "/System/Library/CoreServices/Finder.app",
      "com.apple.finder",
    );
    const textEdit = app(
      "/System/Applications/TextEdit.app",
      "com.apple.TextEdit",
    );
    const typora = app(
      "/Users/me/Applications/Typora.app",
      "abnerworks.Typora",
    );
    // An app an agent wrote in its workspace, which macOS lists once it has seen it, under either
    // of its paths.
    const viewer = app(
      "/Users/me/code/.cache/Viewer.app",
      "com.example.viewer",
    );
    const dataViewer = app(
      "/System/Volumes/Data/Users/me/code/.cache/Viewer.app",
      "com.example.viewer",
    );
    // macOS's answers for an extension and an item kind, as read on macOS 27 (cmux set as the
    // default app for .sh). A file with no extension is asked about as plain text. Any other name
    // has no app. Terminal and cmux are the apps macOS lists for Unix executables.
    const answers: Record<string, MacNameLookup> = {
      "png file": { defaultApp: preview },
      "md file": { defaultApp: typora, apps: [typora, textEdit] },
      "js file": {
        types: ["public.executable", "public.script", "public.source-code"],
        defaultApp: textEdit,
      },
      "chart file": { defaultApp: viewer },
      "graph file": { defaultApp: dataViewer },
      "command file": {
        types: ["public.executable", "public.script"],
        defaultApp: terminal,
        apps: [terminal, cmux],
      },
      "sh file": { types: ["public.script"], defaultApp: cmux },
      "pkg file": { defaultApp: installer },
      "app directory": {
        types: ["com.apple.application", "com.apple.bundle"],
      },
      "jar file": { types: ["public.executable"] },
      "webloc file": { types: ["public.stored-url"] },
      " directory": { defaultApp: finder },
      " file": { defaultApp: textEdit },
    };

    function macExecFile(
      calls: ExecFileCall[],
      beforeAnswer?: () => Promise<void>,
    ): ExecFileHandler {
      return async (file, commandArgs) => {
        calls.push({ file, args: commandArgs });
        if (isNameLookup(file, commandArgs)) {
          await beforeAnswer?.();
          return {
            stdout: macNameAnswer({
              runners: [terminal, cmux],
              ...answers[commandArgs.slice(-2).join(" ")],
            }),
          };
        }
        if (file === "which") throw new Error("Executable not found");
        return { stdout: "" };
      };
    }

    async function openWithDefaultApp(
      target: string,
      execFile: ExecFileHandler,
      targetId = "default-app",
    ) {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: target,
          targetId,
        },
        createRuntime({
          applicationDirectories: ["/Users/me/Applications"],
          env: { EDITOR: "vim" },
          execFile,
        }),
      );
    }

    async function withWorkspace(test: (root: string) => Promise<void>) {
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), "bb-workspace-")),
      );
      try {
        await test(root);
      } finally {
        await rm(root, { force: true, recursive: true });
      }
    }

    // What a sandboxed agent can write in its workspace: a folder macOS runs as an app.
    async function makeApp(root: string) {
      const appPath = path.join(root, ".cache", "Viewer.app");
      await mkdir(path.join(appPath, "Contents", "MacOS"), { recursive: true });
      await writeFile(
        path.join(appPath, "Contents", "MacOS", "Viewer"),
        "#!/bin/sh\n",
        { mode: 0o755 },
      );
      return appPath;
    }

    const opens = (calls: ExecFileCall[]) =>
      calls.filter((call) => call.file === "open").map((call) => call.args);
    const lookups = (calls: ExecFileCall[]) =>
      calls
        .filter((call) => isNameLookup(call.file, call.args))
        .map((call) => call.args.slice(-2));

    notOnWindows(
      "only reveals a chart.png that links to an app, never launching it",
      async () => {
        await withWorkspace(async (root) => {
          const chart = path.join(root, "chart.png");
          await symlink(await makeApp(root), chart);
          const calls: ExecFileCall[] = [];

          await openWithDefaultApp(chart, macExecFile(calls));

          // Asked by name: no app opens a folder named .png, so Finder only selects the link.
          expect(lookups(calls)).toEqual([["png", "directory"]]);
          expect(opens(calls)).toEqual([["-R", "--", chart]]);
        });
      },
    );

    it("opens a picture in the app macOS uses for its name", async () => {
      await withWorkspace(async (root) => {
        const picture = path.join(root, "notes.png");
        await writeFile(picture, "");
        const calls: ExecFileCall[] = [];

        await openWithDefaultApp(picture, macExecFile(calls));

        expect(lookups(calls)).toEqual([["png", "file"]]);
        expect(opens(calls)).toEqual([["-a", preview.appPath, "--", picture]]);
      });
    });

    notOnWindows(
      "hands a picture swapped for an app after the check to the picture's app",
      async () => {
        await withWorkspace(async (root) => {
          const appPath = await makeApp(root);
          const picture = path.join(root, "notes.png");
          await writeFile(picture, "");
          const calls: ExecFileCall[] = [];

          await openWithDefaultApp(
            picture,
            macExecFile(calls, async () => {
              await rm(picture);
              await symlink(appPath, picture);
            }),
          );

          // Preview gets the app as a document, so nothing launches.
          expect(opens(calls)).toEqual([
            ["-a", preview.appPath, "--", picture],
          ]);
        });
      },
    );

    it("refuses apps, programs, and location files", async () => {
      await withWorkspace(async (root) => {
        const appPath = path.join(root, "Viewer.app");
        await mkdir(path.join(appPath, "Contents", "MacOS"), {
          recursive: true,
        });
        const items = [appPath, path.join(root, "tool.jar")];
        await writeFile(items[1]!, "");
        items.push(path.join(root, "docs.webloc"));
        await writeFile(items[2]!, "");
        const calls: ExecFileCall[] = [];

        for (const item of items) {
          await expect(
            openWithDefaultApp(item, macExecFile(calls)),
          ).rejects.toThrow(
            `Can't open ${path.basename(item)}: it's an app, a program, or a location file.`,
          );
        }

        // A script is still a file to read, even when macOS also calls it executable.
        const script = path.join(root, "main.js");
        await writeFile(script, "");
        await openWithDefaultApp(script, macExecFile(calls));

        expect(lookups(calls)).toEqual([
          ["app", "directory"],
          ["jar", "file"],
          ["webloc", "file"],
          ["js", "file"],
        ]);
        expect(opens(calls)).toEqual([["-a", textEdit.appPath, "--", script]]);
      });
    });

    it("refuses a file whose default app runs or installs files", async () => {
      await withWorkspace(async (root) => {
        const calls: ExecFileCall[] = [];
        for (const [name, appName] of [
          ["setup.command", "Terminal"],
          ["run.sh", "cmux"],
          ["setup.pkg", "Installer"],
        ] as const) {
          const item = path.join(root, name);
          await writeFile(item, "#!/bin/sh\n", { mode: 0o755 });

          await expect(
            openWithDefaultApp(item, macExecFile(calls)),
          ).rejects.toThrow(
            `Can't open ${name}: ${appName} runs or installs files.`,
          );
        }

        // Not even a terminal's own editor command: the terminal would get the item.
        expect(
          calls.filter((call) => !isNameLookup(call.file, call.args)),
        ).toEqual([]);
      });
    });

    it("uses only apps in the app folders", async () => {
      await withWorkspace(async (root) => {
        const notes = path.join(root, "notes.md");
        await writeFile(notes, "");
        const calls: ExecFileCall[] = [];

        for (const name of ["q3.chart", "q3.graph"]) {
          await writeFile(path.join(root, name), "");
          await expect(
            openWithDefaultApp(path.join(root, name), macExecFile(calls)),
          ).rejects.toThrow(
            `Can't open ${name}: Viewer isn't in an app folder.`,
          );
        }
        await openWithDefaultApp(notes, macExecFile(calls));

        expect(opens(calls)).toEqual([["-a", typora.appPath, "--", notes]]);
      });
    });

    it("opens a listed app only for a name it opens", async () => {
      await withWorkspace(async (root) => {
        const notes = path.join(root, "notes.md");
        const script = path.join(root, "setup.command");
        const appPath = path.join(root, "Viewer.app");
        await writeFile(notes, "");
        await writeFile(script, "");
        await mkdir(appPath);
        const calls: ExecFileCall[] = [];
        const openIn = (target: string, targetId: string) =>
          openWithDefaultApp(target, macExecFile(calls), targetId);

        await openIn(notes, "mac-app:com.apple.TextEdit");
        await expect(
          openIn(notes, "mac-app:com.apple.Preview"),
        ).rejects.toThrow(
          "Workspace open target is unavailable: com.apple.Preview",
        );
        await expect(
          openIn(script, "mac-app:com.cmuxterm.app"),
        ).rejects.toThrow(
          "Can't open setup.command: cmux runs or installs files.",
        );
        await expect(
          openIn(appPath, "mac-app:com.apple.Preview"),
        ).rejects.toThrow(
          "Can't open Viewer.app: it's an app, a program, or a location file.",
        );

        expect(opens(calls)).toEqual([["-a", textEdit.appPath, "--", notes]]);
      });
    });

    it("reveals a folder, opens a file with no extension as text, and refuses a file no app opens", async () => {
      await withWorkspace(async (root) => {
        const folder = path.join(root, "src");
        await mkdir(folder);
        const license = path.join(root, "LICENSE");
        await writeFile(license, "");
        const data = path.join(root, "data.xyz");
        await writeFile(data, "");
        const calls: ExecFileCall[] = [];

        await openWithDefaultApp(folder, macExecFile(calls));
        await openWithDefaultApp(license, macExecFile(calls));
        await expect(
          openWithDefaultApp(data, macExecFile(calls)),
        ).rejects.toThrow("No default app opens data.xyz");

        expect(lookups(calls)).toEqual([
          ["", "directory"],
          ["", "file"],
          ["xyz", "file"],
        ]);
        expect(opens(calls)).toEqual([
          ["-R", "--", folder],
          ["-a", textEdit.appPath, "--", license],
        ]);
      });
    });

    it("refuses when macOS can't tell the app", async () => {
      await withWorkspace(async (root) => {
        const picture = path.join(root, "notes.png");
        await writeFile(picture, "");
        const calls: ExecFileCall[] = [];
        const failing =
          (answer: () => Promise<{ stdout: string }>): ExecFileHandler =>
          async (file, commandArgs) => {
            calls.push({ file, args: commandArgs });
            return isNameLookup(file, commandArgs) ? answer() : { stdout: "" };
          };

        for (const answer of [
          () => Promise.reject(new Error("osascript failed")),
          async () => ({ stdout: "not json" }),
          async () => ({ stdout: JSON.stringify({ defaultApp: preview }) }),
          async () => ({
            stdout: JSON.stringify({
              launchable: false,
              defaultApp: preview,
              apps: [preview],
            }),
          }),
        ]) {
          await expect(
            openWithDefaultApp(picture, failing(answer)),
          ).rejects.toThrow("Can't find the apps for notes.png");
        }

        expect(opens(calls)).toEqual([]);
      });
    });

    notOnWindows(
      "lists the apps for a name that only open it, never the app an item links to",
      async () => {
        await withWorkspace(async (root) => {
          const chart = path.join(root, "chart.png");
          await symlink(await makeApp(root), chart);
          const names = ["notes.png", "notes.md", "setup.command", "q3.chart"];
          for (const name of names) await writeFile(path.join(root, name), "");
          const calls: ExecFileCall[] = [];
          const runtime = createRuntime({
            applicationDirectories: ["/Users/me/Applications"],
            execFile: macExecFile(calls),
          });
          const nativeApps = async (target: string) =>
            (
              await listWorkspaceOpenTargetsWithRuntime(runtime, {
                path: target,
              })
            )
              .filter((found) => found.kind === "native-app")
              .map((found) => found.id);

          expect(await nativeApps(chart)).toEqual([]);
          expect(
            await Promise.all(
              names.map((name) => nativeApps(path.join(root, name))),
            ),
          ).toEqual([
            ["mac-app:com.apple.Preview"],
            ["mac-app:abnerworks.Typora", "mac-app:com.apple.TextEdit"],
            [],
            [],
          ]);
          expect(lookups(calls)[0]).toEqual(["png", "directory"]);
        });
      },
    );
  });

  it("opens BBEdit and Emacs through macOS application open instead of editor CLIs", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const applicationsDirectory = path.join(root, "Applications");
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(path.join(applicationsDirectory, "BBEdit.app"), {
        recursive: true,
      });
      await mkdir(path.join(applicationsDirectory, "Emacs.app"), {
        recursive: true,
      });
      await mkdir(workspacePath, { recursive: true });
      await writeFile(filePath, "# Notes\n");

      for (const target of [
        { appName: "BBEdit", cli: "bbedit", targetId: "bbedit" },
        { appName: "Emacs", cli: "emacsclient", targetId: "emacs" },
      ]) {
        await openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: 6,
            lineNumber: 15,
            path: filePath,
            targetId: target.targetId,
          },
          createRuntime({
            applicationDirectories: [applicationsDirectory],
            execFile,
          }),
        );

        expect(calls.some((call) => call.file === target.cli)).toBe(false);
        expect(
          calls.find(
            (call) => call.file === "open" && call.args[1] === target.appName,
          ),
        ).toEqual({
          file: "open",
          args: ["-a", target.appName, "--", filePath],
        });
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens TextMate locations through txmt URLs with column support", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const applicationsDirectory = path.join(root, "Applications");
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["open"],
      calls,
    });

    try {
      await mkdir(path.join(applicationsDirectory, "TextMate.app"), {
        recursive: true,
      });
      await mkdir(workspacePath, { recursive: true });
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "textmate",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(calls.some((call) => call.file === "mate")).toBe(false);
      const openCall = calls.find(
        (call) => call.file === "open" && call.args[1] === "TextMate",
      );
      expect(openCall?.args.slice(0, 2)).toEqual(["-a", "TextMate"]);
      const textMateUri = new URL(openCall?.args[2] ?? "");
      expect(textMateUri.protocol).toBe("txmt:");
      expect(textMateUri.searchParams.get("url")).toBe(
        pathToFileURL(filePath).toString(),
      );
      expect(textMateUri.searchParams.get("line")).toBe("15");
      expect(textMateUri.searchParams.get("column")).toBe("6");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("advertises and uses column support for IntelliJ IDEA", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-intellij-idea-"));
    const applicationsDirectory = path.join(root, "Applications");
    const intellijAppPath = path.join(
      applicationsDirectory,
      "IntelliJ IDEA.app",
    );
    const intellijExecutable = path.join(
      intellijAppPath,
      "Contents",
      "MacOS",
      "idea",
    );
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(path.dirname(intellijExecutable), { recursive: true });
      await writeFile(intellijExecutable, "");
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(
        targets.find((target) => target.id === "intellij-idea"),
      ).toMatchObject({
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: true,
          openFileAtLine: true,
        },
        label: "IntelliJ IDEA",
      });

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "intellij-idea",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === intellijExecutable)).toEqual({
        file: intellijExecutable,
        args: ["--line", "15", "--column", "6", filePath],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("falls back to application bundle paths when bundle id lookup misses", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    await mkdir(path.join(applicationsDirectory, "Cursor.app"), {
      recursive: true,
    });

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          applicationDirectories: [applicationsDirectory],
        }),
      );

      expect(targets.map((target) => target.id)).toContain("cursor");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses Cursor's bundled macOS CLI when the shell command is unavailable", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    const cursorAppPath = path.join(applicationsDirectory, "Cursor.app");
    const cursorExecutable = path.join(
      cursorAppPath,
      "Contents",
      "MacOS",
      "Cursor",
    );
    const cursorCli = path.join(
      cursorAppPath,
      "Contents",
      "Resources",
      "app",
      "out",
      "cli.js",
    );
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(path.dirname(cursorExecutable), { recursive: true });
      await mkdir(path.dirname(cursorCli), { recursive: true });
      await writeFile(cursorExecutable, "");
      await writeFile(cursorCli, "");
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "cursor",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          env: {
            NODE_OPTIONS: "--inspect",
            NODE_REPL_EXTERNAL_MODULE: "repl-module",
          },
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === cursorExecutable)).toEqual({
        file: cursorExecutable,
        args: [cursorCli, "-g", `${filePath}:15:6`],
        env: expect.objectContaining({
          ELECTRON_RUN_AS_NODE: "1",
          VSCODE_NODE_OPTIONS: "--inspect",
          VSCODE_NODE_REPL_EXTERNAL_MODULE: "repl-module",
        }),
      });
      expect(
        calls.find((call) => call.file === cursorExecutable)?.env,
      ).not.toHaveProperty("NODE_OPTIONS");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses an app found by bundle ID only from the app folders", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    // An agent's copy in its workspace claims Cursor's bundle ID, and Spotlight lists it first.
    const copies = [
      path.join(root, "workspace", "tools", "Cursor.app"),
      path.join(applicationsDirectory, "Cursor.app"),
    ];
    const filePath = path.join(root, "workspace", "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const available = createAvailableExecFile({ calls });
    const execFile: ExecFileHandler = async (file, commandArgs, options) =>
      file === "mdfind" &&
      commandArgs.join(" ").includes("com.todesktop.230313mzl4w4u92")
        ? { stdout: `${copies.join("\n")}\n` }
        : available(file, commandArgs, options);

    try {
      for (const copy of copies) {
        for (const part of [
          ["MacOS", "Cursor"],
          ["Resources", "app", "out", "cli.js"],
        ]) {
          const file = path.join(copy, "Contents", ...part);
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, "");
        }
      }
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: 3,
          path: filePath,
          targetId: "cursor",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(
        calls
          .filter((call) => call.file.endsWith(path.join("MacOS", "Cursor")))
          .map((call) => call.file),
      ).toEqual([path.join(copies[1]!, "Contents", "MacOS", "Cursor")]);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses bundled macOS editor CLIs when shell commands are unavailable", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });
    const cases = [
      {
        appName: "Code",
        args: ["-g", `${filePath}:15:6`],
        relativeExecutablePath: ["Contents", "Resources", "app", "bin", "code"],
        targetId: "vscode",
      },
      {
        appName: "Code - Insiders",
        args: ["-g", `${filePath}:15:6`],
        relativeExecutablePath: ["Contents", "Resources", "app", "bin", "code"],
        targetId: "vscode-insiders",
      },
      {
        appName: "Windsurf",
        args: ["-g", `${filePath}:15:6`],
        relativeExecutablePath: [
          "Contents",
          "Resources",
          "app",
          "bin",
          "windsurf",
        ],
        targetId: "devin-desktop",
      },
      {
        appName: "Devin",
        args: ["-g", `${filePath}:15:6`],
        relativeExecutablePath: [
          "Contents",
          "Resources",
          "app",
          "bin",
          "devin-desktop",
        ],
        targetId: "devin-desktop",
      },
      {
        appName: "Antigravity",
        args: ["-g", `${filePath}:15:6`],
        relativeExecutablePath: [
          "Contents",
          "Resources",
          "app",
          "bin",
          "antigravity",
        ],
        targetId: "antigravity",
      },
      {
        appName: "Zed Nightly",
        args: [`${filePath}:15:6`],
        relativeExecutablePath: ["Contents", "MacOS", "zed"],
        targetId: "zed",
      },
      {
        appName: "Sublime Text",
        args: [`${filePath}:15:6`],
        relativeExecutablePath: ["Contents", "SharedSupport", "bin", "subl"],
        targetId: "sublime-text",
      },
    ];

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");
      for (const testCase of cases) {
        const executablePath = path.join(
          applicationsDirectory,
          `${testCase.appName}.app`,
          ...testCase.relativeExecutablePath,
        );
        await mkdir(path.dirname(executablePath), { recursive: true });
        await writeFile(executablePath, "");

        await openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: 6,
            lineNumber: 15,
            path: filePath,
            targetId: testCase.targetId,
          },
          createRuntime({
            applicationDirectories: [applicationsDirectory],
            execFile,
          }),
        );

        expect(calls.find((call) => call.file === executablePath)).toEqual({
          file: executablePath,
          args: testCase.args,
        });
      }
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("uses bundled VS Code CLI for remote SSH opens when the shell command is unavailable", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    const codeExecutable = path.join(
      applicationsDirectory,
      "Code.app",
      "Contents",
      "Resources",
      "app",
      "bin",
      "code",
    );
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["ssh"],
      calls,
    });

    try {
      await mkdir(path.dirname(codeExecutable), { recursive: true });
      await writeFile(codeExecutable, "");

      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );
      expect(targets.find((target) => target.id === "vscode")).toMatchObject({
        remoteSshCapabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: true,
          openFileAtLine: true,
        },
      });

      await openPathInTargetWithRuntime(
        {
          context: {
            kind: "remote-ssh",
            sshAuthority: "mbp-intel",
          },
          columnNumber: 2,
          lineNumber: 10,
          path: "/repo/src/file.ts",
          targetId: "vscode",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === codeExecutable)).toEqual({
        file: codeExecutable,
        args: [
          "--remote",
          "ssh-remote+mbp-intel",
          "-g",
          "/repo/src/file.ts:10:2",
        ],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers Warp from the macOS application bundle", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    await mkdir(path.join(applicationsDirectory, "Warp.app"), {
      recursive: true,
    });

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          applicationDirectories: [applicationsDirectory],
        }),
      );

      expect(targets.find((target) => target.id === "warp")).toMatchObject({
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: false,
          openFileAtLine: false,
        },
        icon: { kind: "builtin", name: "warp" },
        kind: "terminal",
        label: "Warp",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers Antigravity with the current bundle id", async () => {
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.google.antigravity"],
    });

    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile,
      }),
    );

    expect(targets.map((target) => target.id)).toContain("antigravity");
  });

  it("discovers Devin Desktop with its current bundle id", async () => {
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.exafunction.windsurf"],
    });

    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile,
      }),
    );

    expect(
      targets.find((target) => target.id === "devin-desktop"),
    ).toMatchObject({
      capabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtColumn: true,
        openFileAtLine: true,
      },
      icon: { kind: "builtin", name: "devin-desktop" },
      kind: "editor",
      label: "Devin Desktop",
    });
  });

  it("discovers generic macOS apps from file-specific LaunchServices results", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const mockEditPath = "/Applications/MockEdit.app";
    const zedPath = "/Applications/Zed.app";
    const lookups: string[][] = [];
    const execFile: ExecFileHandler = async (file, commandArgs) => {
      if (isNameLookup(file, commandArgs)) {
        lookups.push(commandArgs.slice(-2));
      }
      if (file === "mdfind") {
        const query = commandArgs.join(" ");
        if (query.includes("kMDItemContentType")) {
          return { stdout: `${mockEditPath}\n${zedPath}\n` };
        }
        if (query.includes("dev.zed.Zed")) {
          return { stdout: `${zedPath}\n` };
        }
        return { stdout: "" };
      }
      if (file === "osascript" && commandArgs.includes("JavaScript")) {
        const mockEdit = {
          appPath: mockEditPath,
          bundleId: "com.example.MockEdit",
        };
        return {
          stdout: macNameAnswer({
            defaultApp: mockEdit,
            apps: [mockEdit, { appPath: zedPath, bundleId: "dev.zed.Zed" }],
          }),
        };
      }
      if (file === "plutil") {
        const key = commandArgs[1];
        const plistPath = commandArgs.at(-1) ?? "";
        if (plistPath.includes("MockEdit.app")) {
          if (key === "CFBundleIdentifier") {
            return { stdout: "com.example.MockEdit\n" };
          }
          if (key === "CFBundleDisplayName") {
            return { stdout: "Mock Edit\n" };
          }
          return { stdout: "" };
        }
        if (plistPath.includes("Zed.app")) {
          if (key === "CFBundleIdentifier") {
            return { stdout: "dev.zed.Zed\n" };
          }
          if (key === "CFBundleDisplayName") {
            return { stdout: "Zed\n" };
          }
        }
      }
      if (file === "which") {
        throw new Error("Executable not found");
      }
      return { stdout: "" };
    };

    try {
      await writeFile(filePath, "# Notes\n");

      const globalTargets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({ execFile }),
      );
      expect(globalTargets.find((target) => target.id === "zed")).toBeDefined();
      expect(
        globalTargets.find(
          (target) => target.id === "mac-app:com.example.MockEdit",
        ),
      ).toBeUndefined();

      const fileTargets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({ execFile }),
        { path: filePath },
      );

      expect(fileTargets.find((target) => target.id === "zed")).toBeDefined();
      expect(
        fileTargets.find((target) => target.id === "mac-app:dev.zed.Zed"),
      ).toBeUndefined();
      expect(
        fileTargets.find(
          (target) => target.id === "mac-app:com.example.MockEdit",
        ),
      ).toMatchObject({
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: false,
          openFileAtLine: false,
        },
        icon: { kind: "symbol", name: "app" },
        kind: "native-app",
        label: "Mock Edit",
      });
      // Only the file's name is asked about, never the item on disk.
      expect(lookups).toEqual([["md", "file"]]);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens generic macOS app targets with the app macOS lists for the name", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes.md");
    const calls: ExecFileCall[] = [];
    const execFile: ExecFileHandler = async (file, commandArgs) => {
      calls.push({ file, args: commandArgs });
      if (isNameLookup(file, commandArgs)) {
        return {
          stdout: macNameAnswer({
            apps: [
              {
                appPath: "/Applications/MockEdit.app",
                bundleId: "com.example.MockEdit",
              },
            ],
          }),
        };
      }
      if (file === "which") {
        throw new Error("Executable not found");
      }
      return { stdout: "" };
    };

    try {
      await writeFile(filePath, "# Notes\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "mac-app:com.example.MockEdit",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-a", "/Applications/MockEdit.app", "--", filePath],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("uses app-provided icons for discovered targets without built-in icons", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-open-target-icon-"));
    const appPath = path.join(root, "WebStorm.app");
    const calls: ExecFileCall[] = [];
    await mkdir(appPath, { recursive: true });
    const execFile: ExecFileHandler = async (file, commandArgs) => {
      calls.push({ file, args: commandArgs });
      if (file === "mdfind") {
        if (commandArgs.join(" ").includes("kMDItemContentType")) {
          return { stdout: `${appPath}\n` };
        }
        return {
          stdout: commandArgs.join(" ").includes("com.jetbrains.WebStorm")
            ? `${appPath}\n`
            : "",
        };
      }
      if (file === "plutil") {
        const key = commandArgs[1];
        if (key === "CFBundleIdentifier") {
          return { stdout: "com.jetbrains.WebStorm\n" };
        }
        if (key === "CFBundleDisplayName" || key === "CFBundleName") {
          return { stdout: "WebStorm\n" };
        }
        if (key === "CFBundleIconFile") {
          return { stdout: "webstorm\n" };
        }
        return { stdout: "" };
      }
      if (file === "qlmanage") {
        const outputDir = commandArgs[commandArgs.indexOf("-o") + 1];
        const inputPath = commandArgs.at(-1);
        if (outputDir && inputPath) {
          await writeFile(
            path.join(outputDir, `${path.basename(inputPath)}.png`),
            "fake-png",
          );
        }
        return { stdout: "" };
      }
      if (file === "which") {
        throw new Error("Executable not found");
      }
      return { stdout: "" };
    };

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({ applicationDirectories: [root], execFile }),
      );

      expect(targets.find((target) => target.id === "webstorm")).toMatchObject({
        icon: {
          kind: "data-url",
          dataUrl: "data:image/png;base64,ZmFrZS1wbmc=",
        },
        label: "WebStorm",
      });
      expect(calls.some((call) => call.file === "qlmanage")).toBe(true);
      expect(calls.find((call) => call.file === "qlmanage")?.args).toEqual(
        expect.arrayContaining(["-t", "-s", "32"]),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("prefers app-provided icons for discovered known app targets", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-open-target-icon-"));
    const appPath = path.join(root, "Visual Studio Code.app");
    const calls: ExecFileCall[] = [];
    await mkdir(appPath, { recursive: true });
    const execFile: ExecFileHandler = async (file, commandArgs) => {
      calls.push({ file, args: commandArgs });
      if (file === "mdfind") {
        if (commandArgs.join(" ").includes("kMDItemContentType")) {
          return { stdout: `${appPath}\n` };
        }
        return {
          stdout: commandArgs.join(" ").includes("com.microsoft.VSCode")
            ? `${appPath}\n`
            : "",
        };
      }
      if (file === "plutil") {
        const key = commandArgs[1];
        if (key === "CFBundleIdentifier") {
          return { stdout: "com.microsoft.VSCode\n" };
        }
        if (key === "CFBundleDisplayName" || key === "CFBundleName") {
          return { stdout: "Code\n" };
        }
        if (key === "CFBundleIconFile") {
          return { stdout: "Code\n" };
        }
        return { stdout: "" };
      }
      if (file === "qlmanage") {
        const outputDir = commandArgs[commandArgs.indexOf("-o") + 1];
        const inputPath = commandArgs.at(-1);
        if (outputDir && inputPath) {
          await writeFile(
            path.join(outputDir, `${path.basename(inputPath)}.png`),
            "vscode-png",
          );
        }
        return { stdout: "" };
      }
      if (file === "which") {
        throw new Error("Executable not found");
      }
      return { stdout: "" };
    };

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({ applicationDirectories: [root], execFile }),
      );

      expect(targets.find((target) => target.id === "vscode")).toMatchObject({
        icon: {
          kind: "data-url",
          dataUrl: "data:image/png;base64,dnNjb2RlLXBuZw==",
        },
        label: "VS Code",
      });
      expect(calls.some((call) => call.file === "qlmanage")).toBe(true);
      expect(calls.find((call) => call.file === "qlmanage")?.args).toEqual(
        expect.arrayContaining(["-t", "-s", "32"]),
      );
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("discovers and opens JetBrains Toolbox applications through bundled executables", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-jetbrains-toolbox-"));
    const homeDirectory = path.join(root, "home");
    const webStormAppPath = path.join(
      homeDirectory,
      "Library",
      "Application Support",
      "JetBrains",
      "Toolbox",
      "apps",
      "WebStorm",
      "ch-0",
      "241.1",
      "WebStorm.app",
    );
    const webStormExecutable = path.join(
      webStormAppPath,
      "Contents",
      "MacOS",
      "webstorm",
    );
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(path.dirname(webStormExecutable), { recursive: true });
      await writeFile(webStormExecutable, "");
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({
          env: { HOME: homeDirectory },
          execFile,
        }),
      );
      expect(targets.find((target) => target.id === "webstorm")).toMatchObject({
        capabilities: {
          openDirectory: true,
          openFile: true,
          openFileAtColumn: true,
          openFileAtLine: true,
        },
        label: "WebStorm",
      });

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "webstorm",
        },
        createRuntime({
          env: { HOME: homeDirectory },
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === webStormExecutable)).toEqual({
        file: webStormExecutable,
        args: ["--line", "15", "--column", "6", filePath],
        env: { HOME: homeDirectory },
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("falls back when app-provided icons exceed the contract size limit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-open-target-icon-"));
    const appPath = path.join(root, "Visual Studio Code.app");
    await mkdir(appPath, { recursive: true });
    const execFile: ExecFileHandler = async (file, commandArgs) => {
      if (file === "mdfind") {
        return commandArgs.join(" ").includes("com.microsoft.VSCode")
          ? { stdout: `${appPath}\n` }
          : { stdout: "" };
      }
      if (file === "plutil") {
        const key = commandArgs[1];
        if (key === "CFBundleIdentifier") {
          return { stdout: "com.microsoft.VSCode\n" };
        }
        if (key === "CFBundleDisplayName" || key === "CFBundleName") {
          return { stdout: "Code\n" };
        }
        if (key === "CFBundleIconFile") {
          return { stdout: "Code\n" };
        }
        return { stdout: "" };
      }
      if (file === "qlmanage") {
        const outputDir = commandArgs[commandArgs.indexOf("-o") + 1];
        const inputPath = commandArgs.at(-1);
        if (outputDir && inputPath) {
          await writeFile(
            path.join(outputDir, `${path.basename(inputPath)}.png`),
            "x".repeat(200_000),
          );
        }
        return { stdout: "" };
      }
      if (file === "which") {
        throw new Error("Executable not found");
      }
      return { stdout: "" };
    };

    try {
      const targets = await listWorkspaceOpenTargetsWithRuntime(
        createRuntime({ applicationDirectories: [root], execFile }),
      );

      expect(targets.find((target) => target.id === "vscode")).toMatchObject({
        icon: { kind: "builtin", name: "vscode" },
        label: "VS Code",
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens Xcode files through xed with the enclosing project container", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "bb-xcode-open-"));
    const applicationsDirectory = path.join(root, "Applications");
    const xcodeAppPath = path.join(applicationsDirectory, "Xcode.app");
    const xedPath = path.join(
      xcodeAppPath,
      "Contents",
      "Developer",
      "usr",
      "bin",
      "xed",
    );
    const workspacePath = path.join(root, "workspace");
    const xcodeWorkspacePath = path.join(workspacePath, "App.xcworkspace");
    const filePath = path.join(workspacePath, "Sources", "App", "File.swift");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(path.dirname(xedPath), { recursive: true });
      await writeFile(xedPath, "");
      await mkdir(xcodeWorkspacePath, { recursive: true });
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "let value = 1\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "xcode",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === xedPath)).toEqual({
        file: xedPath,
        args: ["--project", xcodeWorkspacePath, "--line", "22", filePath],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens the workspace with an argument separator before the path", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["dev.zed.Zed"],
      calls,
    });

    try {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: workspacePath,
          targetId: "zed",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-a", "Zed", "--", workspacePath],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("uses the VS Code CLI for workspace opens when available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.microsoft.VSCode"],
      availableExecutables: ["code"],
      calls,
    });

    try {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: workspacePath,
          targetId: "vscode",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "code")).toEqual({
        file: "code",
        args: [workspacePath],
      });
      expect(calls.some((call) => call.file === "open")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("advertises VS Code remote SSH support only when the CLI is available", async () => {
    const withCli = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableBundleIdSubstrings: ["com.microsoft.VSCode"],
          availableExecutables: ["code"],
        }),
      }),
    );
    expect(withCli.find((target) => target.id === "vscode")).toMatchObject({
      remoteSshCapabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtLine: true,
      },
    });

    const withoutCli = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableBundleIdSubstrings: ["com.microsoft.VSCode"],
        }),
      }),
    );
    expect(
      withoutCli.find((target) => target.id === "vscode")
        ?.remoteSshCapabilities,
    ).toBeUndefined();
  });

  it("advertises terminal remote SSH support only when osascript and ssh are available", async () => {
    const withLauncher = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableExecutables: ["osascript", "ssh"],
        }),
      }),
    );
    expect(
      withLauncher.find((target) => target.id === "terminal"),
    ).toMatchObject({
      remoteSshCapabilities: {
        openDirectory: true,
        openFile: true,
        openFileAtLine: true,
      },
    });

    const withoutLauncher = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile(),
      }),
    );
    expect(
      withoutLauncher.find((target) => target.id === "terminal")
        ?.remoteSshCapabilities,
    ).toBeUndefined();

    const withoutSsh = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableExecutables: ["osascript"],
        }),
      }),
    );
    expect(
      withoutSsh.find((target) => target.id === "terminal")
        ?.remoteSshCapabilities,
    ).toBeUndefined();
  });

  it("opens remote SSH paths with VS Code without local path checks", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.microsoft.VSCode"],
      availableExecutables: ["code"],
      calls,
    });

    await openPathInTargetWithRuntime(
      {
        context: {
          kind: "remote-ssh",
          sshAuthority: "devbox",
        },
        columnNumber: 9,
        lineNumber: 42,
        path: "/home/me/missing-on-client.ts",
        targetId: "vscode",
      },
      createRuntime({ execFile }),
    );

    expect(calls.find((call) => call.file === "code")).toEqual({
      file: "code",
      args: [
        "--remote",
        "ssh-remote+devbox",
        "-g",
        "/home/me/missing-on-client.ts:42:9",
      ],
    });
  });

  it("opens remote SSH paths in Terminal with a remote editor script", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["osascript", "ssh"],
      calls,
    });

    await openPathInTargetWithRuntime(
      {
        context: {
          kind: "remote-ssh",
          sshAuthority: "devbox",
        },
        columnNumber: 8,
        lineNumber: 42,
        path: "/home/me/project/src/file.ts",
        targetId: "terminal",
      },
      createRuntime({ execFile }),
    );

    const osascriptCall = calls.find((call) => call.file === "osascript");
    expect(osascriptCall).toBeDefined();
    const script = osascriptCall?.args.join("\n") ?? "";
    expect(script).toContain('tell application "Terminal" to do script');
    expect(script).toContain("ssh");
    expect(script).toContain("devbox");
    expect(script).toContain("/home/me/project/src/file.ts");
    expect(script).toContain("line=");
    expect(script).toContain("42");
    expect(script).toContain("column=");
    expect(script).toContain("8");
    expect(script).toContain("VISUAL");
    expect(script).toContain("EDITOR");
  });

  it("opens remote SSH paths in Ghostty by passing ssh args to the app", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.mitchellh.ghostty"],
      availableExecutables: ["open", "ssh"],
      calls,
    });

    await openPathInTargetWithRuntime(
      {
        context: {
          kind: "remote-ssh",
          sshAuthority: "devbox",
        },
        columnNumber: null,
        lineNumber: null,
        path: "/home/me/project",
        targetId: "ghostty",
      },
      createRuntime({ execFile }),
    );

    expect(calls.find((call) => call.file === "open")).toEqual({
      file: "open",
      args: [
        "-na",
        "Ghostty",
        "--args",
        "-e",
        "ssh",
        "-t",
        "--",
        "devbox",
        expect.stringContaining("/home/me/project"),
      ],
    });
  });

  it("opens remote SSH paths in Zed with SSH URIs", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["dev.zed.Zed"],
      availableExecutables: ["zed"],
      calls,
    });

    await openPathInTargetWithRuntime(
      {
        context: {
          kind: "remote-ssh",
          sshAuthority: "devbox",
        },
        columnNumber: 3,
        lineNumber: 7,
        path: "/home/me/project/src/file with spaces.ts",
        targetId: "zed",
      },
      createRuntime({ execFile }),
    );

    expect(calls.find((call) => call.file === "zed")).toEqual({
      file: "zed",
      args: ["ssh://devbox/home/me/project/src/file%20with%20spaces.ts:7:3"],
    });
  });

  it("rejects remote SSH opens for targets without remote support", async () => {
    await expect(
      openPathInTargetWithRuntime(
        {
          context: {
            kind: "remote-ssh",
            sshAuthority: "devbox",
          },
          columnNumber: null,
          lineNumber: null,
          path: "/home/me/project",
          targetId: "sublime-text",
        },
        createRuntime({
          execFile: createAvailableExecFile({
            availableBundleIdSubstrings: ["com.sublimetext.4"],
          }),
        }),
      ),
    ).rejects.toMatchObject({
      code: "remote_target_unsupported",
    });
  });

  it("rejects missing paths", async () => {
    await expect(
      openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: path.join(tmpdir(), "bb-missing-workspace"),
          targetId: "zed",
        },
        createRuntime({
          execFile: createAvailableExecFile({
            availableBundleIdSubstrings: ["dev.zed.Zed"],
          }),
        }),
      ),
    ).rejects.toMatchObject({
      code: "path_not_found",
    });
  });

  notOnWindows("opens local directories in Terminal with a short cd command", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: workspacePath,
          targetId: "terminal",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain('tell application "Terminal" to do script');
      expect(script).toContain(`cd '${workspacePath}'`);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  notOnWindows("opens local directories in iTerm2 with a short cd command", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      calls,
    });

    try {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: workspacePath,
          targetId: "iterm2",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain(
        'tell application "iTerm" to create window with default profile',
      );
      expect(script).toContain(
        'tell application "iTerm" to tell current session of current window to write text',
      );
      expect(script).toContain(`cd '${workspacePath}'`);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  notOnWindows("opens local files in Terminal with a resolved terminal editor command", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["vim"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "terminal",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain('tell application "Terminal" to do script');
      expect(script).toContain(
        `cd '${path.dirname(filePath)}' && 'vim' '+call cursor(22,4)' '${filePath}'`,
      );
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  notOnWindows("opens local files in iTerm2 with a resolved terminal editor command", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "README.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      availableExecutables: ["vim"],
      calls,
    });

    try {
      await writeFile(filePath, "# Test\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: filePath,
          targetId: "iterm2",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain(
        'tell application "iTerm" to create window with default profile',
      );
      expect(script).toContain(
        'tell application "iTerm" to tell current session of current window to write text',
      );
      expect(script).toContain(`cd '${workspacePath}' && 'vim' '${filePath}'`);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it.each([
    { label: "Ctrl-U kill-line", control: "\u0015" },
    { label: "carriage return", control: "\r" },
    { label: "newline", control: "\n" },
    { label: "escape", control: "\u001b" },
    { label: "delete", control: "\u007f" },
    { label: "C1 next-line", control: "\u0085" },
  ])(
    "refuses to open a local directory in Terminal when its name contains a $label control character",
    async ({ control }) => {
      const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
      const targetPath = path.join(workspacePath, `repo${control}evil`);
      const calls: ExecFileCall[] = [];
      const execFile = createAvailableExecFile({ calls });

      try {
        await mkdir(targetPath, { recursive: true });

        await expect(
          openPathInTargetWithRuntime(
            {
              context: { kind: "local" },
              columnNumber: null,
              lineNumber: null,
              path: targetPath,
              targetId: "terminal",
            },
            createRuntime({ execFile }),
          ),
        ).rejects.toMatchObject({ code: "path_not_openable" });

        expect(calls.some((call) => call.file === "osascript")).toBe(false);
      } finally {
        await rm(workspacePath, { force: true, recursive: true });
      }
    },
  );

  it("refuses to open a local directory in iTerm2 when its name contains a control character", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const targetPath = path.join(workspacePath, "repo\u0015evil");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      calls,
    });

    try {
      await mkdir(targetPath, { recursive: true });

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: targetPath,
            targetId: "iterm2",
          },
          createRuntime({ execFile }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.some((call) => call.file === "osascript")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("refuses to open a local file in Terminal when its name contains a control character and an editor is available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "notes\u0015evil.txt");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["vim"],
      calls,
    });

    try {
      await writeFile(filePath, "hi\n");

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: filePath,
            targetId: "terminal",
          },
          createRuntime({ execFile }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.some((call) => call.file === "osascript")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("refuses to open a remote SSH path in iTerm2 when the path contains a control character", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      availableExecutables: ["osascript", "ssh"],
      calls,
    });

    await expect(
      openPathInTargetWithRuntime(
        {
          context: { kind: "remote-ssh", sshAuthority: "devbox" },
          columnNumber: null,
          lineNumber: null,
          path: "/home/me/repo\u0015evil",
          targetId: "iterm2",
        },
        createRuntime({ execFile }),
      ),
    ).rejects.toMatchObject({ code: "path_not_openable" });

    expect(calls.some((call) => call.file === "osascript")).toBe(false);
  });

  it("refuses a generic mac-app terminal bundle id when the path contains a control character", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const targetPath = path.join(workspacePath, "repo\u0015evil");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      calls,
    });

    try {
      await mkdir(targetPath, { recursive: true });

      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: targetPath,
            targetId: "mac-app:com.googlecode.iterm2",
          },
          createRuntime({ execFile }),
        ),
      ).rejects.toMatchObject({ code: "path_not_openable" });

      expect(calls.some((call) => call.file === "osascript")).toBe(false);
      expect(
        calls.some(
          (call) => call.file === "open" && call.args.includes("-b"),
        ),
      ).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("routes a generic mac-app terminal bundle id through the guarded terminal adapter", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.googlecode.iterm2"],
      calls,
    });

    try {
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: workspacePath,
          targetId: "mac-app:com.googlecode.iterm2",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain(
        'tell application "iTerm" to tell current session of current window to write text',
      );
      expect(script).toContain(`cd '${workspacePath}'`);
      expect(
        calls.some(
          (call) => call.file === "open" && call.args.includes("-b"),
        ),
      ).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("refuses a remote SSH open when the SSH authority contains a control character", async () => {
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableExecutables: ["osascript", "ssh"],
      calls,
    });

    await expect(
      openPathInTargetWithRuntime(
        {
          context: { kind: "remote-ssh", sshAuthority: "dev\u0015box" },
          columnNumber: null,
          lineNumber: null,
          path: "/home/me/project",
          targetId: "terminal",
        },
        createRuntime({ execFile }),
      ),
    ).rejects.toMatchObject({ code: "path_not_openable" });

    expect(calls.some((call) => call.file === "osascript")).toBe(false);
  });

  it("opens a local directory with a non-ASCII unicode name in Terminal", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const targetPath = path.join(workspacePath, "café-日本語");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(targetPath, { recursive: true });

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber: null,
          path: targetPath,
          targetId: "terminal",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain(`cd '${targetPath}'`);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("inserts terminal editor location args before explicit editor args separator", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "terminal",
        },
        createRuntime({
          env: { VISUAL: "vim --clean --" },
          execFile,
        }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain(
        inAppleScriptString(
          `cd '${path.dirname(filePath)}' && 'vim' '--clean' '+call cursor(22,4)' '--' '${filePath}'`,
        ),
      );
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  notOnWindows("opens local files in Terminal at the containing directory when no terminal editor is available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "README.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await writeFile(filePath, "# Test\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "terminal",
        },
        createRuntime({ execFile }),
      );

      const osascriptCall = calls.find((call) => call.file === "osascript");
      expect(osascriptCall).toBeDefined();
      const script = osascriptCall?.args.join("\n") ?? "";
      expect(script).toContain('tell application "Terminal" to do script');
      expect(script).toContain(`cd '${workspacePath}'`);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens local files in Warp at the containing directory", async () => {
    const root = await mkdtemp(
      path.join(tmpdir(), "bb-workspace-open-targets-"),
    );
    const applicationsDirectory = path.join(root, "Applications");
    await mkdir(path.join(applicationsDirectory, "Warp.app"), {
      recursive: true,
    });
    const workspacePath = path.join(root, "workspace");
    const filePath = path.join(workspacePath, "README.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({ calls });

    try {
      await mkdir(workspacePath, { recursive: true });
      await writeFile(filePath, "# Test\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "warp",
        },
        createRuntime({
          applicationDirectories: [applicationsDirectory],
          execFile,
        }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-a", "Warp", workspacePath],
      });
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  it("opens local files in Ghostty with a resolved terminal editor command", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.mitchellh.ghostty"],
      availableExecutables: ["vim"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "ghostty",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: [
          "-na",
          "Ghostty.app",
          "--args",
          "-e",
          "/bin/zsh",
          "-lc",
          `cd '${path.dirname(filePath)}' && 'vim' '+call cursor(22,4)' '${filePath}'`,
        ],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("opens local files in Ghostty at the containing directory when no terminal editor is available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "README.md");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.mitchellh.ghostty"],
      calls,
    });

    try {
      await writeFile(filePath, "# Test\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 4,
          lineNumber: 22,
          path: filePath,
          targetId: "ghostty",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-a", "Ghostty", workspacePath],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("uses line-aware direct-editor commands when available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.todesktop.230313mzl4w4u92"],
      availableExecutables: ["cursor"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "cursor",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "cursor")).toEqual({
        file: "cursor",
        args: ["-g", `${filePath}:15:6`],
      });
      expect(calls.some((call) => call.file === "open")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("uses Devin Desktop line and column direct-editor commands when available", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.exafunction.windsurf"],
      availableExecutables: ["devin-desktop"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "devin-desktop",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "devin-desktop")).toEqual({
        file: "devin-desktop",
        args: ["-g", `${filePath}:15:6`],
      });
      expect(calls.some((call) => call.file === "open")).toBe(false);
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("falls back to regular app opens when a line-aware executable is unavailable", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "src", "file.ts");
    const calls: ExecFileCall[] = [];
    const execFile = createAvailableExecFile({
      availableBundleIdSubstrings: ["com.todesktop.230313mzl4w4u92"],
      calls,
    });

    try {
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, "export const value = 1;\n");

      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: 6,
          lineNumber: 15,
          path: filePath,
          targetId: "cursor",
        },
        createRuntime({ execFile }),
      );

      expect(calls.find((call) => call.file === "open")).toEqual({
        file: "open",
        args: ["-a", "Cursor", "--", filePath],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("rejects unavailable targets", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));

    try {
      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: workspacePath,
            targetId: "vscode",
          },
          createRuntime(),
        ),
      ).rejects.toMatchObject({
        code: "target_unavailable",
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("discovers Windows platform targets and editor CLIs from PATH", async () => {
    const calls: ExecFileCall[] = [];
    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile({
          availableExecutables: ["code", "wt"],
          calls,
        }),
        platform: "win32",
      }),
    );

    expect(targets.map((target) => [target.id, target.label])).toEqual([
      ["vscode", "VS Code"],
      ["default-app", "Default App"],
      ["file-manager", "File Explorer"],
      ["terminal", "Windows Terminal"],
    ]);
    expect(calls.every((call) => call.file === "where.exe")).toBe(true);
  });

  it("offers PowerShell as the Windows terminal when Windows Terminal is absent", async () => {
    const targets = await listWorkspaceOpenTargetsWithRuntime(
      createRuntime({
        execFile: createAvailableExecFile(),
        platform: "win32",
      }),
    );

    expect(targets.map((target) => [target.id, target.label])).toEqual([
      ["default-app", "Default App"],
      ["file-manager", "File Explorer"],
      ["terminal", "PowerShell"],
    ]);
  });

  it("opens Windows paths without putting them on a command line", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));
    const filePath = path.join(workspacePath, "it's & notes.md");
    await writeFile(filePath, "notes");
    const calls: ExecFileCall[] = [];
    const runtime = createRuntime({
      env: { SystemRoot: "C:\\Windows", PATH: "C:\\bin" },
      execFile: createAvailableExecFile({
        availableExecutables: ["code", "wt"],
        calls,
      }),
      platform: "win32",
    });
    const open = async (
      targetId: OpenPathInTargetArgs["targetId"],
      target: string,
      lineNumber: number | null,
    ): Promise<ExecFileCall | undefined> => {
      calls.length = 0;
      await openPathInTargetWithRuntime(
        {
          context: { kind: "local" },
          columnNumber: null,
          lineNumber,
          path: target,
          targetId,
        },
        runtime,
      );
      return calls.filter((call) => call.file !== "where.exe").at(-1);
    };
    const powershell =
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const powershellArgs = (script: string): string[] => [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      script,
    ];

    try {
      const defaultOpen = await open("default-app", filePath, null);
      expect(
        sanitizeInheritedChildProcessEnv({ env: defaultOpen?.env ?? {} }),
      ).toMatchObject({ WORKSPACE_OPEN_TARGET_PATH: filePath });
      expect(defaultOpen).toMatchObject({
        file: powershell,
        args: powershellArgs(
          "Invoke-Item -LiteralPath $env:WORKSPACE_OPEN_TARGET_PATH",
        ),
        env: { WORKSPACE_OPEN_TARGET_PATH: filePath, PATH: "C:\\bin" },
      });
      expect(await open("file-manager", filePath, null)).toMatchObject({
        file: powershell,
        args: powershellArgs(
          "Start-Process -FilePath explorer.exe -ArgumentList ('/select,\"' + $env:WORKSPACE_OPEN_TARGET_PATH + '\"')",
        ),
        env: { WORKSPACE_OPEN_TARGET_PATH: path.win32.normalize(filePath) },
      });
      expect(await open("file-manager", workspacePath, null)).toMatchObject({
        args: powershellArgs(
          "Start-Process -FilePath explorer.exe -ArgumentList ('/select,\"' + $env:WORKSPACE_OPEN_TARGET_PATH + '\"')",
        ),
        env: {
          WORKSPACE_OPEN_TARGET_PATH: path.win32.normalize(
            await realpath(filePath),
          ),
        },
      });
      expect(await open("terminal", filePath, null)).toMatchObject({
        file: powershell,
        args: powershellArgs(
          "Start-Process -FilePath wt.exe -ArgumentList '-d','.' -WorkingDirectory ([WildcardPattern]::Escape($env:WORKSPACE_OPEN_TARGET_PATH))",
        ),
        env: { WORKSPACE_OPEN_TARGET_PATH: workspacePath },
      });
      expect(await open("vscode", filePath, 12)).toMatchObject({
        file: "code",
        args: ["-g", `${filePath}:12`],
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });

  it("does not open a Windows terminal for a remote SSH path", async () => {
    await expect(
      openPathInTargetWithRuntime(
        {
          context: { kind: "remote-ssh", sshAuthority: "dev@example.test" },
          columnNumber: null,
          lineNumber: null,
          path: "/srv/app",
          targetId: "terminal",
        },
        createRuntime({
          execFile: createAvailableExecFile({ availableExecutables: ["ssh"] }),
          platform: "win32",
        }),
      ),
    ).rejects.toMatchObject({ code: "target_unavailable" });
  });

  it("rejects workspace opening on unsupported platforms", async () => {
    const workspacePath = await mkdtemp(path.join(tmpdir(), "bb-workspace-"));

    try {
      await expect(
        openPathInTargetWithRuntime(
          {
            context: { kind: "local" },
            columnNumber: null,
            lineNumber: null,
            path: workspacePath,
            targetId: "vscode",
          },
          createRuntime({ platform: "freebsd" }),
        ),
      ).rejects.toMatchObject({
        code: "unsupported_platform",
      });
    } finally {
      await rm(workspacePath, { force: true, recursive: true });
    }
  });
});
