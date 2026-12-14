import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const probeState = vi.hoisted(() => ({
  bunBin: "",
  executablePath: "",
  piDevVersion: "0.85.0",
}));

vi.stubGlobal(
  "fetch",
  vi.fn(async () =>
    Response.json({ ok: true, version: probeState.piDevVersion }),
  ),
);

vi.mock("@cloudroom/plugin-sdk/provider-bridge", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@cloudroom/plugin-sdk/provider-bridge")>();
  return {
    ...original,
    experimental_commandOutput: vi.fn(async () => probeState.bunBin),
    experimental_npmLatestVersion: vi.fn(async () => "0.85.0"),
    experimental_probeNpmGlobalPackage: vi.fn(async () => ({
      npmBin: path.join(path.sep, "npm", "bin"),
      npmGlobalPackageVersion: null,
    })),
    experimental_resolveExecutablePath: vi.fn(
      async () => probeState.executablePath,
    ),
  };
});

vi.mock("./rpc-child.js", () => ({
  resolvePiLaunch: () => ({ command: probeState.executablePath, args: [] }),
}));

import {
  getPiProviderInstallationRun,
  getPiProviderInstallationStatus,
} from "./provider-maintenance.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Pi provider update", () => {
  it("updates with pi update, falling back to Bun when the resolved Pi command wraps Bun's global binary", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-pi-bun-update-"));
    temporaryDirectories.push(root);
    probeState.bunBin = path.join(root, ".bun", "bin");
    const bunPi = path.join(probeState.bunBin, "pi");
    probeState.executablePath = path.join(root, "bin", "pi");
    await Promise.all([
      mkdir(probeState.bunBin, { recursive: true }),
      mkdir(path.dirname(probeState.executablePath), { recursive: true }),
    ]);
    await Promise.all([
      writeFile(bunPi, "#!/bin/sh\nprintf '0.84.0\\n'\n", { mode: 0o755 }),
      writeFile(
        probeState.executablePath,
        `#!/bin/sh\nexec "${bunPi}" "$@"\n`,
        { mode: 0o755 },
      ),
    ]);
    await Promise.all([
      chmod(bunPi, 0o755),
      chmod(probeState.executablePath, 0o755),
    ]);

    const status = await getPiProviderInstallationStatus();
    const run = await getPiProviderInstallationRun("update");

    expect(status.installAction?.command).toBe("pi update");
    expect(run).toMatchObject({
      available: true,
      command: { command: probeState.executablePath, args: ["update"] },
      fallback: {
        command: "bun",
        args: ["add", "-g", "@earendil-works/pi-coding-agent@latest"],
      },
    });
  });

  it("updates Pi's own install with pi update, to pi.dev's version, with no npm fallback", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "bb-pi-managed-update-"));
    temporaryDirectories.push(root);
    probeState.bunBin = path.join(root, ".bun", "bin");
    probeState.piDevVersion = "0.86.0";
    probeState.executablePath = path.join(root, ".pi", "agent", "bin", "pi");
    await mkdir(path.dirname(probeState.executablePath), { recursive: true });
    await writeFile(
      probeState.executablePath,
      "#!/bin/sh\nprintf '0.84.0\\n'\n",
      {
        mode: 0o755,
      },
    );
    await chmod(probeState.executablePath, 0o755);

    const status = await getPiProviderInstallationStatus();
    const run = await getPiProviderInstallationRun("update");

    expect(status).toMatchObject({
      installSource: "external",
      latestVersion: "0.86.0",
      installAction: { kind: "update", command: "pi update" },
    });
    expect(run).toMatchObject({
      available: true,
      command: { command: probeState.executablePath, args: ["update"] },
      verification: { kind: "version_at_least", version: "0.86.0" },
    });
    expect(run).not.toHaveProperty("fallback");
  });

  // Root may write anywhere, so `pi update` would work there.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "leaves a Pi it can't write, like Omarchy's pacman one, to the user unless Pi has its own update command (#4537)",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "bb-pi-system-"));
      temporaryDirectories.push(root);
      probeState.bunBin = path.join(root, ".bun", "bin");
      const lib = path.join(root, "lib", "pi-coding-agent");
      // A root-owned shim that runs Pi from elsewhere, like /usr/bin/mise.
      const shims = path.join(root, "sbin");
      probeState.executablePath = path.join(root, "bin", "pi");
      const wrap = (target: string) =>
        writeFile(
          probeState.executablePath,
          `#!/bin/sh\nexport PI_SKIP_VERSION_CHECK=1\nexec ${target} "$@"\n`,
          { mode: 0o755 },
        );
      await mkdir(lib, { recursive: true });
      await mkdir(shims);
      await mkdir(path.dirname(probeState.executablePath));
      for (const file of [path.join(lib, "pi"), path.join(shims, "mise")]) {
        await writeFile(file, "#!/bin/sh\nprintf '0.84.0\\n'\n", {
          mode: 0o755,
        });
      }
      await wrap(path.join(lib, "pi"));
      await chmod(lib, 0o555);
      await chmod(shims, 0o555);
      try {
        expect(await getPiProviderInstallationStatus()).toMatchObject({
          needsUpdate: true,
          installAction: null,
        });
        expect(await getPiProviderInstallationRun("update")).toMatchObject({
          available: false,
        });
        await wrap(path.join(shims, "mise"));
        expect(
          (await getPiProviderInstallationStatus()).installAction?.command,
        ).toBe("pi update");
        await wrap(path.join(lib, "pi"));
        vi.stubEnv("PI_SELF_UPDATE_COMMAND", "sudo pacman -S pi");
        expect(
          (await getPiProviderInstallationStatus()).installAction?.command,
        ).toBe("pi update");
        vi.stubEnv("PI_SELF_UPDATE_COMMAND", "");
        vi.stubEnv("PI_CODING_AGENT_DIR", root);
        await writeFile(
          path.join(root, "settings.json"),
          JSON.stringify({ selfUpdateCommand: ["omarchy-update"] }),
        );
        expect(
          (await getPiProviderInstallationStatus()).installAction?.command,
        ).toBe("pi update");
      } finally {
        vi.unstubAllEnvs();
        await chmod(lib, 0o755);
        await chmod(shims, 0o755);
      }
    },
  );
});
