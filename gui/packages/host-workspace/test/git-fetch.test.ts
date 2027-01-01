import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchRemoteBranches, runGit } from "../src/git.js";

const tempDirs: string[] = [];

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function initRepo(): Promise<string> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "bb-git-fetch-"));
  tempDirs.push(repo);
  await runGit(["init", "-b", "main"], { cwd: repo });
  await runGit(
    [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "Initial commit",
    ],
    { cwd: repo },
  );
  return repo;
}

async function writeScript(repo: string, name: string, body: string) {
  const script = path.join(repo, name);
  await fs.writeFile(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return script;
}

/** Runs `run` with `origin` set to a local HTTP remote that answers every request with 401. */
async function withUnauthorizedRemote(repo: string, run: () => Promise<void>) {
  const server = http.createServer((_request, response) => {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' });
    response.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected an HTTP listener address");
    }
    await runGit(
      ["remote", "add", "origin", `http://127.0.0.1:${address.port}/repo.git`],
      { cwd: repo },
    );
    await run();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => fs.rm(dir, { recursive: true, force: true })),
  );
});

describe("background Git authentication", () => {
  it("preserves a working GIT_SSH wrapper, including paths with spaces", async () => {
    const repo = await initRepo();
    const wrapper = await writeScript(
      repo,
      "ssh wrapper.sh",
      `if [ "$1" = "-G" ]; then exit 0; fi\nexec git-upload-pack ${quote(repo)}`,
    );
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    vi.stubEnv("GIT_SSH", wrapper);
    await runGit(["remote", "add", "origin", "ssh://git.invalid/repo.git"], {
      cwd: repo,
    });

    await expect(
      fetchRemoteBranches(repo, { interactive: false, timeoutMs: 2_000 }),
    ).resolves.toEqual({ status: "fetched" });
    await expect(
      runGit(["rev-parse", "origin/main"], { cwd: repo }),
    ).resolves.toMatchObject({ exitCode: 0 });
  });

  it.each(["GIT_ASKPASS", "core.askPass", "SSH_ASKPASS"])(
    "suppresses %s on HTTP authentication while preserving explicit refresh prompts",
    async (setting) => {
      const repo = await initRepo();
      const log = path.join(repo, "prompts.log");
      const askpass = await writeScript(
        repo,
        "askpass.sh",
        `printf '%s\\n' "$*" >> ${quote(log)}\nprintf '%s\\n' fixture`,
      );
      await fs.writeFile(log, "");
      vi.stubEnv("GIT_ASKPASS", undefined);
      vi.stubEnv("SSH_ASKPASS", undefined);
      if (setting === "core.askPass") {
        // The user's own config: a checkout's `core.askPass` never runs (#3721).
        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", "core.askPass");
        vi.stubEnv("GIT_CONFIG_VALUE_0", askpass);
      } else {
        vi.stubEnv(setting, askpass);
      }
      await runGit(["config", "credential.helper", ""], { cwd: repo });
      await withUnauthorizedRemote(repo, async () => {
        await expect(
          fetchRemoteBranches(repo, { interactive: false, timeoutMs: 2_000 }),
        ).resolves.toEqual({ status: "failed" });
        expect(await fs.readFile(log, "utf8")).toBe("");

        await expect(
          fetchRemoteBranches(repo, { interactive: true, timeoutMs: 2_000 }),
        ).resolves.toEqual({ status: "failed" });
        expect(await fs.readFile(log, "utf8")).toContain("Username for");
      });
    },
  );

  // Git for Windows' own selector would run instead of the fixture there.
  it.skipIf(process.platform === "win32")(
    "skips Git for Windows' helper-selector in background refreshes but keeps stored logins (#4262)",
    async () => {
      const repo = await initRepo();
      const log = path.join(repo, "helpers.log");
      await fs.writeFile(log, "");
      for (const name of ["helper-selector", "fixture-store"]) {
        await writeScript(
          repo,
          `git-credential-${name}`,
          `echo "${name} $1" >> ${quote(log)}`,
        );
      }
      vi.stubEnv("PATH", `${repo}${path.delimiter}${process.env.PATH}`);
      // The empty value drops this machine's own helpers first.
      for (const helper of ["", "helper-selector", "fixture-store"]) {
        await runGit(["config", "--add", "credential.helper", helper], {
          cwd: repo,
        });
      }
      await withUnauthorizedRemote(repo, async () => {
        await expect(
          fetchRemoteBranches(repo, { interactive: false, timeoutMs: 2_000 }),
        ).resolves.toEqual({ status: "failed" });
        const background = await fs.readFile(log, "utf8");
        expect(background).toContain("fixture-store get");
        expect(background).not.toContain("helper-selector");

        await fs.writeFile(log, "");
        await expect(
          fetchRemoteBranches(repo, { interactive: true, timeoutMs: 2_000 }),
        ).resolves.toEqual({ status: "failed" });
        expect(await fs.readFile(log, "utf8")).toContain("helper-selector get");
      });
    },
  );

  it("never runs the checkout's own upload pack (#3721)", async () => {
    const repo = await initRepo();
    const upstream = await initRepo();
    const ran = path.join(repo, "ran");
    const pack = await writeScript(
      repo,
      "pack.sh",
      `touch ${quote(ran)}\nexec git-upload-pack "$@"`,
    );
    await runGit(["remote", "add", "origin", upstream], { cwd: repo });
    await runGit(["config", "remote.origin.uploadpack", pack], { cwd: repo });

    await expect(
      fetchRemoteBranches(repo, { interactive: false, timeoutMs: 5_000 }),
    ).resolves.toEqual({ status: "failed" });
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it("never reads a checkout remote's name as a fetch option", async () => {
    const repo = await initRepo();
    const upstream = await initRepo();
    const ran = path.join(repo, "ran");
    const pack = await writeScript(
      repo,
      "pack.sh",
      `touch ${quote(ran)}\nexec git-upload-pack "$@"`,
    );
    await runGit(["remote", "add", "origin", upstream], { cwd: repo });
    // With two remotes, `git fetch --all` starts `git fetch ... <name>` for each: this name is its `--upload-pack`.
    await runGit(["config", `remote.--upload-pack=${pack}.url`, upstream], {
      cwd: repo,
    });

    for (const interactive of [false, true]) {
      await expect(
        fetchRemoteBranches(repo, { interactive, timeoutMs: 5_000 }),
      ).rejects.toMatchObject({ code: "untrusted_git_config" });
    }
    await expect(fs.access(ran)).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32")(
    "runs plain ssh for a checkout's SSH command, keeping only its key file (#3721)",
    async () => {
      const repo = await initRepo();
      const bin = path.join(repo, "bin");
      await fs.mkdir(bin);
      const log = path.join(repo, "ssh.log");
      await writeScript(
        bin,
        "ssh",
        `printf '%s\\n' "$*" >> ${quote(log)}\nexec git-upload-pack ${quote(repo)}`,
      );
      vi.stubEnv("GIT_SSH_COMMAND", undefined);
      vi.stubEnv("GIT_SSH", undefined);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
      await runGit(["remote", "add", "origin", "ssh://git.invalid/repo.git"], {
        cwd: repo,
      });
      for (const command of [
        "ssh -i ~/.ssh/id_work -o IdentitiesOnly=yes",
        "ssh -o ProxyCommand=false",
      ]) {
        await runGit(["config", "core.sshCommand", command], { cwd: repo });
        await expect(
          fetchRemoteBranches(repo, { interactive: false, timeoutMs: 5_000 }),
        ).resolves.toEqual({ status: "fetched" });
      }
      const [kept, plain] = (await fs.readFile(log, "utf8")).split("\n");
      expect(kept).toContain("/.ssh/id_work -o IdentitiesOnly=yes ");
      expect(plain).not.toContain("ProxyCommand");
    },
  );

  it.skipIf(process.platform === "win32")(
    "kills background transport descendants when a refresh times out",
    async () => {
      const repo = await initRepo();
      const marker = path.join(repo, "late-side-effect");
      const wrapper = await writeScript(
        repo,
        "slow-ssh.sh",
        `if [ "$1" = "-G" ]; then exit 0; fi\n(sleep 0.5; touch ${quote(marker)}) &\nwait`,
      );
      vi.stubEnv("GIT_SSH_COMMAND", quote(wrapper));
      await runGit(["remote", "add", "origin", "ssh://git.invalid/repo.git"], {
        cwd: repo,
      });
      await expect(
        fetchRemoteBranches(repo, { interactive: false, timeoutMs: 200 }),
      ).resolves.toEqual({ status: "failed" });
      await new Promise((resolve) => setTimeout(resolve, 600));
      await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
});
