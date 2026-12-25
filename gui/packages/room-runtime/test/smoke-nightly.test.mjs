import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  assertNonRoot,
  parseReadyBlock,
  parseSmokeArgs,
  requireReadyFields,
  seedStaleSidebarCache,
} from "../npx/smoke-nightly-lib.mjs";

const ANSI = "\u001b[2m";
const RESET = "\u001b[0m";

describe("smoke-nightly module initialization", () => {
  it("declares top-level constants before awaiting main", async () => {
    const source = await readFile(
      new URL("../npx/smoke-nightly.mjs", import.meta.url),
      "utf8",
    );
    const lines = source.split("\n");
    const mainIndex = lines.findIndex((line) =>
      /^\s*await main\(\);$/u.test(line),
    );
    expect(mainIndex).toBeGreaterThan(0);

    const lateDeclarations = lines
      .map((line, index) => ({ index, line }))
      .filter(
        ({ index, line }) =>
          index > mainIndex && /^(?:const|let|var) /u.test(line),
      );

    expect(lateDeclarations).toEqual([]);
  });
});

function readyBlock(lines) {
  return [
    "",
    "  ●  Cloudroom is ready",
    "",
    ...lines,
    "",
    "     Press Ctrl+C to stop",
    "",
  ].join("\n");
}

describe("smoke-nightly arguments", () => {
  it("accepts a tarball, --keep, and an artifact directory", () => {
    expect(
      parseSmokeArgs([
        "node",
        "smoke-nightly.mjs",
        "/tmp/cloudroom-npx.tgz",
        "--keep",
        "--artifacts-dir",
        "/tmp/artifacts",
      ]),
    ).toEqual({
      artifactsDir: "/tmp/artifacts",
      keep: true,
      tarball: "/tmp/cloudroom-npx.tgz",
    });
  });

  it("accepts --artifacts-dir=<path>", () => {
    expect(
      parseSmokeArgs([
        "node",
        "smoke-nightly.mjs",
        "--artifacts-dir=/tmp/artifacts",
        "/tmp/cloudroom-npx.tgz",
      ]),
    ).toMatchObject({ artifactsDir: "/tmp/artifacts", keep: false });
  });

  it("requires exactly one tarball", () => {
    expect(() => parseSmokeArgs(["node", "smoke-nightly.mjs"])).toThrow(
      /Usage: node .*smoke-nightly\.mjs \[--keep\]/u,
    );
    expect(() =>
      parseSmokeArgs(["node", "smoke-nightly.mjs", "one.tgz", "two.tgz"]),
    ).toThrow(/exactly one tarball/u);
  });
});

describe("smoke-nightly root guard", () => {
  it("refuses uid 0 with instructions and the test-only override", () => {
    expect(() => assertNonRoot({ env: {}, uid: 0 })).toThrow(
      /must run as a normal user/u,
    );
    expect(() => assertNonRoot({ env: {}, uid: 0 })).toThrow(
      /CLOUDROOM_SMOKE_ALLOW_ROOT=1/u,
    );
    expect(() => assertNonRoot({ env: {}, uid: 0 })).toThrow(/release proof/u);
  });

  it("allows uid 0 only with the explicit override", () => {
    expect(() =>
      assertNonRoot({
        env: { CLOUDROOM_SMOKE_ALLOW_ROOT: "1" },
        uid: 0,
      }),
    ).not.toThrow();
    expect(() =>
      assertNonRoot({
        env: { CLOUDROOM_SMOKE_ALLOW_ROOT: "0" },
        uid: 0,
      }),
    ).toThrow(/must run as a normal user/u);
  });

  it("allows a normal user", () => {
    expect(() => assertNonRoot({ env: {}, uid: 1000 })).not.toThrow();
  });
});

describe("smoke-nightly ready block parsing", () => {
  it("parses every T05 field from an ANSI-colored local-trust block", () => {
    const text = readyBlock([
      `    ${ANSI}app      ${RESET} http://127.0.0.1:42886`,
      `    ${ANSI}daemon   ${RESET} 42887`,
      `    ${ANSI}data     ${RESET} /tmp/home/.cloudroom-npx-nightly`,
      `    ${ANSI}db       ${RESET} /tmp/home/.cloudroom-npx-nightly/cloudroom.db`,
      `    ${ANSI}logs     ${RESET} /tmp/home/.cloudroom-npx-nightly/logs/`,
      `    ${ANSI}lock     ${RESET} /tmp/home/.cloudroom-npx-nightly/daemon.lock`,
      `    ${ANSI}version  ${RESET} 0.1.1-nightly.1.1`,
      `    ${ANSI}channel  ${RESET} nightly`,
      `    ${ANSI}auth mode${RESET} local`,
      `    ${ANSI}launchId ${RESET} launch-123`,
    ]);

    expect(parseReadyBlock(text)).toEqual({
      app: "http://127.0.0.1:42886",
      "auth mode": "local",
      channel: "nightly",
      daemon: "42887",
      data: "/tmp/home/.cloudroom-npx-nightly",
      db: "/tmp/home/.cloudroom-npx-nightly/cloudroom.db",
      launchId: "launch-123",
      lock: "/tmp/home/.cloudroom-npx-nightly/daemon.lock",
      logs: "/tmp/home/.cloudroom-npx-nightly/logs/",
      version: "0.1.1-nightly.1.1",
    });
  });

  it("keeps the open row when required mode prints one", () => {
    const fields = parseReadyBlock(
      readyBlock([
        "    app       http://127.0.0.1:42886",
        "    open      http://127.0.0.1:42886/auth/browser?id=x&claim=y",
      ]),
    );
    expect(fields.open).toBe(
      "http://127.0.0.1:42886/auth/browser?id=x&claim=y",
    );
  });

  it("parses the last ready block after a supervisor restart", () => {
    const first = readyBlock([
      "    app       http://127.0.0.1:42886",
      "    launchId  launch-one",
    ]);
    const second = readyBlock([
      "    app       http://127.0.0.1:42886",
      "    launchId  launch-two",
    ]);
    expect(
      parseReadyBlock(`${first}Server exited; restarting\n${second}`),
    ).toMatchObject({
      launchId: "launch-two",
    });
  });

  it("returns null when there is no ready block", () => {
    expect(parseReadyBlock("  Starting server\n")).toBeNull();
  });

  it("rejects a block that is missing required fields", () => {
    expect(() =>
      requireReadyFields(
        parseReadyBlock(readyBlock(["    app       http://127.0.0.1:42886"])),
      ),
    ).toThrow(/missing ready fields: .*launchId/u);
  });
});

describe("smoke-nightly stale sidebar seed", () => {
  it("clones the real project shape and prepends a hello row", () => {
    const bootstrap = {
      sections: [],
      projects: [],
      personalProject: {
        id: "proj_personal",
        kind: "personal",
        threads: [
          {
            id: "thr_smoke",
            projectId: "proj_personal",
            title: "Smoke Thread",
          },
        ],
      },
    };

    const seeded = seedStaleSidebarCache(bootstrap);

    expect(seeded).not.toBe(bootstrap);
    expect(seeded.personalProject.threads).toHaveLength(2);
    expect(seeded.personalProject.threads[0]).toMatchObject({
      id: "thr_stale_hello",
      projectId: "proj_personal",
      title: "hello",
      titleFallback: "hello",
    });
    expect(seeded.personalProject.threads[1].title).toBe("Smoke Thread");
    expect(bootstrap.personalProject.threads).toHaveLength(1);
  });

  it("clones a project row when the real thread is not in the personal project", () => {
    const bootstrap = {
      sections: [],
      projects: [
        {
          id: "proj_smoke",
          threads: [
            {
              id: "thr_real",
              projectId: "proj_smoke",
              title: "Smoke lifecycle thread",
            },
          ],
        },
      ],
      personalProject: { id: "proj_personal", threads: [] },
    };

    const seeded = seedStaleSidebarCache(bootstrap);

    expect(seeded.projects[0].threads).toHaveLength(2);
    expect(seeded.projects[0].threads[0]).toMatchObject({
      id: "thr_stale_hello",
      projectId: "proj_smoke",
      title: "hello",
    });
    expect(seeded.projects[0].threads[1].title).toBe("Smoke lifecycle thread");
    expect(bootstrap.projects[0].threads).toHaveLength(1);
  });

  it("fails clearly when the server truth has no row to clone", () => {
    expect(() =>
      seedStaleSidebarCache({
        personalProject: { id: "proj_personal", threads: [] },
        projects: [],
        sections: [],
      }),
    ).toThrow(/no thread row to clone/u);
  });
});
