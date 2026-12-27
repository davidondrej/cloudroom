import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveThreadEnvironment } from "./thread-shell-environment.js";

describe("resolveThreadEnvironment", () => {
  it("masks shell secrets in diagnostics but passes them to the provider (#1938)", () => {
    const { envVars, entries } = resolveThreadEnvironment({
      environmentId: "env-1",
      threadId: "thread-1",
      baseShellEnv: { GH_TOKEN: "fake-gh-token", PATH: "/usr/bin" },
      contributedEnv: [],
    });
    expect(envVars.GH_TOKEN).toBe("fake-gh-token");
    expect(entries).toContainEqual({
      name: "GH_TOKEN",
      source: "shell",
      value: { masked: true },
    });
    expect(entries).toContainEqual({
      name: "PATH",
      source: "shell",
      value: "/usr/bin",
    });
    expect(JSON.stringify(entries)).not.toContain("fake-gh-token");
  });

  it("keeps this computer's own DeepAPI key over the one Cloudroom sends (#3119)", async () => {
    const home = await mkdtemp(join(tmpdir(), "deepapi-host-"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    const source = { core: "machine-environment" as const };
    const sent = (ownEnv: Record<string, string>) =>
      resolveThreadEnvironment({
        environmentId: "env-1",
        threadId: "thread-1",
        baseShellEnv: { PATH: "/usr/bin" },
        ownEnv,
        contributedEnv: [
          {
            name: "DEEPAPI_API_KEY",
            value: "dk_account",
            source,
            reason: "Cloudroom DeepAPI key",
            deepapiFallback: true,
          },
          // The user's own setting: a DEEPAPI_ name alone is no fallback.
          {
            name: "DEEPAPI_API_BASE_URL",
            value: "https://proxy.example",
            source,
            reason: "Machine environment setting",
          },
        ],
      }).envVars;
    try {
      expect(sent({})).toMatchObject({
        DEEPAPI_API_KEY: "dk_account",
        DEEPAPI_API_BASE_URL: "https://proxy.example",
      });
      expect(sent({ DEEPAPI_API_KEY: "dk_own" })).not.toHaveProperty(
        "DEEPAPI_API_KEY",
      );
      expect(sent({ DEEPAPI_API_KEY: "dk_own" }).DEEPAPI_API_BASE_URL).toBe(
        "https://proxy.example",
      );
      // A key exported in the user's shell profile reaches the thread through its login shell env.
      const fromShell = resolveThreadEnvironment({
        environmentId: "env-1",
        threadId: "thread-1",
        baseShellEnv: { PATH: "/usr/bin", DEEPAPI_API_KEY: "dk_shell" },
        ownEnv: {},
        contributedEnv: [
          {
            name: "DEEPAPI_API_KEY",
            value: "dk_account",
            source,
            reason: "Cloudroom DeepAPI key",
            deepapiFallback: true,
          },
        ],
      }).envVars;
      expect(fromShell.DEEPAPI_API_KEY).toBe("dk_shell");
      await mkdir(join(home, ".deepapi"));
      await writeFile(
        join(home, ".deepapi", "env"),
        'export DEEPAPI_API_KEY="dk_own"\n',
      );
      expect(sent({})).not.toHaveProperty("DEEPAPI_API_KEY");
      expect(sent({}).DEEPAPI_API_BASE_URL).toBe("https://proxy.example");
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});
