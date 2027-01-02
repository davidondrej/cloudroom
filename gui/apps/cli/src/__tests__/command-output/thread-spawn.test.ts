import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as domain from "@cloudroom/domain";
import { requestThreadId } from "@cloudroom/config/spawn-request";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  getHelpOutput,
  resolveLocalHostIdMock,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("room-cli thread spawn command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  function captureCommanderErrors() {
    return vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  }

  it("room-cli thread spawn sends project-default when the user relies on project defaults", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      ["thread", "spawn", "--project", "proj-1", "--prompt", "hello"],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: { type: "project-default" },
      },
    });
    expect(resolveLocalHostIdMock).not.toHaveBeenCalled();
  });

  it.each([
    ["image", "localImage", "screenshot.png", "image/png", false],
    ["file", "localFile", "report.pdf", "application/pdf", false],
    ["file", "localFile", "report with spaces.pdf", "application/pdf", true],
  ] as const)(
    "room-cli thread spawn uploads client %s paths before creating the thread",
    async (flag, type, filename, mimeType, fileUrl) => {
      const clientDir = await mkdtemp(join(tmpdir(), "bb-cli-thread-image-"));
      try {
        const attachmentPath = join(clientDir, filename);
        const uploadedPath = "uploaded-" + filename;
        const bytes = new Uint8Array([137, 80, 78, 71]);
        await writeFile(attachmentPath, bytes);
        const thread: domain.Thread = fixtures.makeThread({
          id: "thread-attachments",
          projectId: "proj-1",
          providerId: "codex",
        });
        const post = vi.fn(async () => thread);
        stubServerApi({ "v1.threads.$post": post });
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(
            JSON.stringify({
              type,
              path: uploadedPath,
              name: filename,
              mimeType,
              sizeBytes: bytes.byteLength,
            }),
            { headers: { "content-type": "application/json" } },
          ),
        );

        await runCommand(
          [
            "thread",
            "spawn",
            "--project",
            "proj-1",
            "--prompt",
            "review these",
            "--file",
            "existing-report.pdf",
            "--" + flag,
            fileUrl ? pathToFileURL(attachmentPath).href : attachmentPath,
          ],
          register,
        );

        expect(globalThis.fetch).toHaveBeenCalledWith(
          "http://server/api/v1/projects/proj-1/attachments",
          expect.objectContaining({
            body: expect.any(FormData),
            method: "POST",
          }),
        );
        const uploadBody = vi.mocked(globalThis.fetch).mock.calls[0]?.[1]?.body;
        expect(uploadBody).toBeInstanceOf(FormData);
        if (!(uploadBody instanceof FormData))
          throw new Error("Missing upload body");
        const uploadedFile = uploadBody.get("file");
        expect(uploadedFile).toBeInstanceOf(File);
        if (!(uploadedFile instanceof File))
          throw new Error("Missing uploaded file");
        expect(uploadedFile.name).toBe(filename);
        expect(uploadedFile.type).toBe(mimeType);
        expect(new Uint8Array(await uploadedFile.arrayBuffer())).toEqual(bytes);
        expect(post).toHaveBeenCalledWith({
          json: expect.objectContaining({
            input: [
              { type: "text", text: "review these", mentions: [] },
              { type: "localFile", path: "existing-report.pdf" },
              { type, path: uploadedPath },
            ],
          }),
        });
      } finally {
        await rm(clientDir, { force: true, recursive: true });
      }
    },
  );

  it.each(["missing", "directory", "upload"] as const)(
    "does not create a thread when its local file fails: %s",
    async (failure) => {
      const clientDir = await mkdtemp(join(tmpdir(), "bb-cli-thread-file-"));
      try {
        const filePath =
          failure === "directory" ? clientDir : join(clientDir, "report.pdf");
        if (failure === "upload") await writeFile(filePath, "report");
        const post = vi.fn(async () => ({ ok: true }));
        stubServerApi({ "v1.threads.$post": post });
        vi.mocked(globalThis.fetch).mockResolvedValue(
          new Response(JSON.stringify({ error: "Upload rejected" }), {
            status: 400,
            headers: { "content-type": "application/json" },
          }),
        );

        await expect(
          runCommand(
            [
              "thread",
              "spawn",
              "--project",
              "proj-1",
              "--prompt",
              "review",
              "--file",
              filePath,
            ],
            register,
          ),
        ).rejects.toThrow("process.exit:1");

        expect(post).not.toHaveBeenCalled();
        if (failure !== "upload")
          expect(globalThis.fetch).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalled();
      } finally {
        await rm(clientDir, { force: true, recursive: true });
      }
    },
  );

  it("room-cli thread spawn --plan opens the thread with the composer's /plan command mention", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-plan",
      projectId: "proj-1",
      providerId: "claude-code",
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "add a README",
        "--plan",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        input: [
          {
            type: "text",
            text: "/plan add a README",
            mentions: [
              expect.objectContaining({
                start: 0,
                end: 5,
                resource: expect.objectContaining({
                  kind: "command",
                  trigger: "/",
                  name: "plan",
                }),
              }),
            ],
          },
        ],
      }),
    });
  });

  it("room-cli thread spawn requires an explicit --project", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", undefined);
    const post = vi.fn();
    const stderrWrite = captureCommanderErrors();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(["thread", "spawn", "--prompt", "hello"], register),
    ).rejects.toThrow("process.exit:1");

    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining(
        "error: required option '--project <id>' not specified",
      ),
    );
    expect(resolveLocalHostIdMock).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn ignores ROOM_PROJECT_ID when --project is omitted", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-env");
    const post = vi.fn();
    const stderrWrite = captureCommanderErrors();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(["thread", "spawn", "--prompt", "hello"], register),
    ).rejects.toThrow("process.exit:1");

    expect(stderrWrite).toHaveBeenCalledWith(
      expect.stringContaining(
        "error: required option '--project <id>' not specified",
      ),
    );
    expect(resolveLocalHostIdMock).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn lets the server resolve defaults for the personal project", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-personal",
      projectId: domain.PERSONAL_PROJECT_ID,
      providerId: "codex",
      status: "starting",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        domain.PERSONAL_PROJECT_ID,
        "--prompt",
        "hello",
      ],
      register,
    );

    expect(resolveLocalHostIdMock).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: domain.PERSONAL_PROJECT_ID,
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: { type: "project-default" },
      },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain("  Project:  -");
  });

  it("room-cli thread spawn forwards explicit execution overrides", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-overrides",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
        "--reasoning-level",
        "high",
        "--service-tier",
        "fast",
        "--permission-mode",
        "auto",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "high",
        permissionMode: "auto",
        serviceTier: "fast",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: { type: "project-default" },
      },
    });
  });

  it("room-cli thread spawn forwards hidden visibility", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-hidden",
      projectId: "proj-1",
      providerId: "codex",
      visibility: "hidden",
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "background work",
        "--visibility",
        "hidden",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({ visibility: "hidden" }),
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Visibility: hidden",
    );
  });

  it("room-cli thread spawn allows sections for hidden workers", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      sectionId: "sec_work",
      id: "thread-hidden-section",
      projectId: "proj-1",
      providerId: "codex",
      visibility: "hidden",
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "background work",
        "--visibility",
        "hidden",
        "--section",
        "sec_work",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        sectionId: "sec_work",
        visibility: "hidden",
      }),
    });
  });

  it("spawn help distinguishes the required Cloud model from the Local default (#787)", async () => {
    const help = (await getHelpOutput(["thread", "spawn"], register)).replace(/\s+/gu, " ");
    expect(help).toContain("--model <model> Model ID for the thread. Required with --machine cloud");
    expect(help).toContain("omit to use the project's remembered default");
  });

  it("room-cli thread spawn help lists product permission modes", async () => {
    const helpOutput = await getHelpOutput(["thread", "spawn"], register);
    expect(helpOutput).toContain("--permission-mode <mode>");
    expect(helpOutput).toContain("--visibility <visibility>");
    expect(helpOutput).toContain("Exact Git ref");
    expect(helpOutput).toContain("origin/<branch> for a remote ref");
    expect(helpOutput).toContain("room-cli environment providers");
    expect(helpOutput).not.toContain("cloudroom curl");
    expect(helpOutput).toMatch(/Permission mode: accept-edits, auto, or full/);
  });

  it("room-cli thread spawn reports invalid permission mode choices", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--permission-mode",
          "unsafe",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      "Error: Invalid permission mode 'unsafe'. Expected accept-edits, auto, or full.",
    );
  });

  it("room-cli thread spawn normalizes deprecated workspace-write to accept-edits", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-legacy-permission",
      projectId: "proj-1",
      providerId: "codex",
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "hello",
        "--permission-mode",
        "workspace-write",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({ permissionMode: "accept-edits" }),
    });
  });

  it("room-cli thread spawn --json adds the resolved execution and warns when --permission-mode was lowered (#3764)", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-json-spawn",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({
      "v1.threads.$post": post,
      // A Manual parent caps its child's requested full mode.
      "v1.threads.:id.default-execution-options.$get": vi.fn(async () => ({
        model: "gpt-5",
        permissionMode: "accept-edits",
        reasoningLevel: "medium",
        serviceTier: "default",
        source: "client/turn/requested",
      })),
    });

    await runCommand(
      [
        "thread",
        "spawn",
        "--json",
        "--project",
        "proj-1",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
        "--permission-mode",
        "full",
      ],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      ...thread,
      execution: {
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        serviceTier: "default",
      },
    });
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Warning: thread thread-json-spawn runs in accept-edits mode, not full: its parent thread's mode or its machine's permission limit is lower.",
    );
  });

  // A held first message still carries the requested mode, and a Cloud child (of a Cloud parent) has no Local execution.
  it.each([
    { status: "pending" as const },
    { status: "starting" as const, executionTarget: "cloud" as const },
  ])(
    "room-cli thread spawn --json skips the execution read for a %j thread (#3764)",
    async (fields) => {
      vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
      const thread = fixtures.makeThread({
        id: "thread-held-spawn",
        projectId: "proj-1",
        providerId: "codex",
        ...fields,
      });
      const options = vi.fn(async () => ({
        model: "gpt-5",
        permissionMode: "full",
        reasoningLevel: "medium",
        serviceTier: "default",
        source: "client/turn/requested",
      }));
      stubServerApi({
        "v1.threads.$post": vi.fn(async () => thread),
        "v1.threads.:id.default-execution-options.$get": options,
      });

      await runCommand(
        [
          "thread",
          "spawn",
          "--json",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--permission-mode",
          "accept-edits",
        ],
        register,
      );

      expect(options).not.toHaveBeenCalled();
      expect(
        JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
      ).toEqual(thread);
      expect(console.error).not.toHaveBeenCalled();
    },
  );

  it("room-cli thread spawn prefixes model-catalog failures with context", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const post = vi.fn(async () => {
      throw new Error(
        "HTTP 503: Unable to load codex models to resolve the default",
      );
    });
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        ["thread", "spawn", "--project", "proj-1", "--prompt", "hello"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Failed to create thread: HTTP 503: Unable to load codex models to resolve the default",
    );
  });

  it("room-cli thread spawn retries a relay 504 with the same request ID (#2448)", async () => {
    const thread = fixtures.makeThread({
      id: "thread-1",
      projectId: "proj-1",
      providerId: "codex",
    });
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
        }),
      )
      .mockResolvedValueOnce(thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      ["thread", "spawn", "--project", "proj-1", "--prompt", "hello"],
      register,
    );

    const [first, second] = post.mock.calls.map(
      ([args]) => (args as { json: { requestId: string } }).json.requestId,
    );
    expect(second).toBe(first);
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("room-cli thread spawn reruns a create refused while its machine was not connected, a bounded number of times (#2733)", async () => {
    const refusal = {
      code: "host_unavailable",
      message:
        "Windows PC is not connected (its daemon is reconnecting). Nothing was sent to it (step: thread create), so it is safe to retry once it reconnects.",
      retryable: true,
    };
    const post = vi.fn(
      async () =>
        new Response(JSON.stringify(refusal), {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
    );
    stubServerApi({ "v1.threads.$post": post });
    vi.useFakeTimers();

    const command = expect(
      runCommand(
        ["thread", "spawn", "--project", "proj-1", "--prompt", "hello"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    await vi.advanceTimersByTimeAsync(10_000);
    await command;
    vi.useRealTimers();

    const ids = post.mock.calls.map(
      (call) =>
        (call as unknown as [{ json: { requestId: string } }])[0].json
          .requestId,
    );
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      `HTTP 502: ${refusal.message} Retrying the spawn in 5 seconds.`,
    );

    // A fork snapshots its source before the host check, so it isn't rerun.
    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--origin-kind",
          "fork",
          "--source-thread",
          "thread-source",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(post).toHaveBeenCalledTimes(4);
  });

  it("room-cli thread spawn reports the thread a relay 504 hid instead of spawning again (#2446)", async () => {
    const post = vi.fn(
      async () =>
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
        }),
    );
    // Still being created at the first read: it is read again, never spawned again.
    let reads = 0;
    const get = vi.fn(async ({ param }: { param: { id: string } }) =>
      fixtures.makeThread({
        id: param.id,
        projectId: "proj-1",
        providerId: "codex",
        status: reads++ === 0 ? "pending" : "starting",
      }),
    );
    stubServerApi({ "v1.threads.$post": post, "v1.threads.:id.$get": get });
    // The "still pending" notice comes right before the next read is timed.
    const noticed = new Promise<void>((resolve) =>
      vi.mocked(console.error).mockImplementation(() => resolve()),
    );
    vi.useFakeTimers();

    const command = runCommand(
      ["thread", "spawn", "--project", "proj-1", "--prompt", "hello"],
      register,
    );
    await noticed;
    await vi.advanceTimersByTimeAsync(3_000);
    await command;
    vi.useRealTimers();

    const { requestId } = (
      post.mock.calls[0] as unknown as [{ json: { requestId: string } }]
    )[0].json;
    const id = requestThreadId("proj-1", requestId);
    expect(post).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[0]?.[0].param.id).toBe(id);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      `Thread spawned: ${id}`,
    );
  });

  it("room-cli thread spawn with --request-id asks the server again instead of taking a thread it reads back (#2446)", async () => {
    const post = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
        }),
      )
      .mockResolvedValueOnce(
        fixtures.makeThread({ id: "thread-1", projectId: "proj-1", providerId: "codex" }),
      );
    // An older thread under the reused ID: only the server's 409 may judge it.
    const get = vi.fn(async ({ param }: { param: { id: string } }) =>
      fixtures.makeThread({
        id: param.id,
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
      }),
    );
    stubServerApi({ "v1.threads.$post": post, "v1.threads.:id.$get": get });

    await runCommand(
      [
        "thread",
        "spawn",
        "--json",
        "--project",
        "proj-1",
        "--prompt",
        "hello",
        "--request-id",
        "reused-id",
      ],
      register,
    );

    expect(get).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).id,
    ).toBe("thread-1");
  });

  it.each([
    [
      "still pending",
      "pending",
      { unconfirmed: true, threadId: requestThreadId("proj-1", "req-1") },
    ],
    ["removed", "missing", { unconfirmed: false, threadCreated: false }],
  ] as const)(
    "room-cli thread spawn --json with --request-id reads back a lost answer's thread, here %s (#3556)",
    async (_, later, outcome) => {
      const post = vi.fn(
        async () =>
          new Response("cloudroom: timed out waiting for the tunnel client\n", {
            status: 504,
          }),
      );
      let reads = 0;
      const get = vi.fn(async ({ param }: { param: { id: string } }) =>
        reads++ === 0 || later === "pending"
          ? fixtures.makeThread({
              id: param.id,
              projectId: "proj-1",
              providerId: "codex",
              status: "pending",
            })
          : new Response(
              JSON.stringify({
                code: "thread_not_found",
                message: "Thread not found",
              }),
              {
                status: 404,
                headers: { "content-type": "application/json" },
              },
            ),
      );
      stubServerApi({ "v1.threads.$post": post, "v1.threads.:id.$get": get });
      const noticed = new Promise<void>((resolve) =>
        vi.mocked(console.error).mockImplementation(() => resolve()),
      );
      vi.useFakeTimers();

      const command = expect(
        runCommand(
          [
            "thread",
            "spawn",
            "--json",
            "--project",
            "proj-1",
            "--prompt",
            "hello",
            "--request-id",
            "req-1",
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");
      await noticed;
      await vi.advanceTimersByTimeAsync(60_000);
      await command;
      vi.useRealTimers();

      expect(post).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
      ).toEqual({
        ok: false,
        requestId: "req-1",
        error: expect.any(String),
        ...outcome,
      });
    },
  );

  it.each([
    [
      "a refusal",
      400,
      "invalid_request",
      {
        unconfirmed: false,
        threadCreated: false,
        error: "Failed to create thread: HTTP 400: No",
      },
    ],
    [
      "a crash",
      500,
      "internal_error",
      {
        unconfirmed: true,
        error:
          "Failed to create thread: HTTP 500: No. The thread may already exist: re-run with --request-id req-1 to get it instead of a duplicate, or check without spawning: room-cli thread show --request-id req-1 --project proj-1",
      },
    ],
    // The request ID already has a thread, which the 409 doesn't name.
    [
      "a used request ID",
      409,
      "request_conflict",
      {
        unconfirmed: true,
        error:
          "Failed to create thread: HTTP 409: No. A re-run with request ID req-1 gets this error again; see what it made with: room-cli thread show --request-id req-1 --project proj-1. Give a new spawn its own request ID.",
      },
    ],
  ] as const)(
    "room-cli thread spawn --json says whether %s left a thread (#3556)",
    async (_, status, code, outcome) => {
      stubServerApi({
        "v1.threads.$post": vi.fn(
          async () =>
            new Response(JSON.stringify({ code, message: "No" }), {
              status,
              headers: { "content-type": "application/json" },
            }),
        ),
      });

      await expect(
        runCommand(
          [
            "thread",
            "spawn",
            "--json",
            "--project",
            "proj-1",
            "--prompt",
            "hello",
            "--request-id",
            "req-1",
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      expect(
        JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
      ).toEqual({
        ok: false,
        requestId: "req-1",
        code,
        ...outcome,
      });
    },
  );

  it.each([
    ["with its own request ID", ["--request-id", "req-1"], { unconfirmed: true }],
    ["with a new request ID", [], { unconfirmed: false, threadCreated: false }],
  ] as const)(
    "room-cli thread spawn --json says whether a refused Cloud spawn %s left a thread (#3556)",
    async (_, extra, outcome) => {
      // A Cloud re-run that reaches an existing thread whose start fails is refused without removing it.
      stubServerApi({
        "v1.threads.$post": vi.fn(
          async () =>
            new Response(
              JSON.stringify({ code: "cloudroom_unavailable", message: "No" }),
              { status: 503, headers: { "content-type": "application/json" } },
            ),
        ),
      });

      await expect(
        runCommand(
          [
            "thread",
            "spawn",
            "--json",
            "--machine",
            "cloud",
            "--provider",
            "codex",
            "--model",
            "gpt-5",
            "--project",
            "proj-1",
            "--prompt",
            "hello",
            ...extra,
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      const json = JSON.parse(
        String(vi.mocked(console.log).mock.calls[0]?.[0]),
      );
      expect(json).toMatchObject({ code: "cloudroom_unavailable", ...outcome });
      if (outcome.unconfirmed) expect(json).not.toHaveProperty("threadCreated");
    },
  );

  it.each([
    [503, "cloudroom_unavailable", "The thread may already exist"],
    // A used request ID gets the same 409 on a re-run: point at the lookup.
    [
      409,
      "request_conflict",
      "A re-run with request ID req-1 gets this error again",
    ],
  ] as const)(
    "room-cli thread spawn --json keeps a %s refusal after a lost answer unconfirmed (#3556)",
    async (status, code, text) => {
      const post = vi
        .fn()
        .mockResolvedValueOnce(
          new Response("cloudroom: timed out waiting for the tunnel client\n", {
            status: 504,
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ code, message: "No" }), {
            status,
            headers: { "content-type": "application/json" },
          }),
        );
      stubServerApi({ "v1.threads.$post": post });

      await expect(
        runCommand(
          [
            "thread",
            "spawn",
            "--json",
            "--machine",
            "cloud",
            "--provider",
            "codex",
            "--model",
            "gpt-5",
            "--project",
            "proj-1",
            "--prompt",
            "hello",
            "--request-id",
            "req-1",
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      expect(post).toHaveBeenCalledTimes(2);
      const json = JSON.parse(
        String(vi.mocked(console.log).mock.calls[0]?.[0]),
      );
      expect(json).toMatchObject({ unconfirmed: true, code });
      expect(json.error).toContain(text);
      expect(json).not.toHaveProperty("threadCreated");
    },
  );

  it("room-cli thread spawn --json keeps a thread removed on a retry unconfirmed (#3556)", async () => {
    const post = vi.fn(
      async () =>
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
        }),
    );
    const notFound = () =>
      new Response(
        JSON.stringify({
          code: "thread_not_found",
          message: "Thread not found",
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      );
    // Not made yet after the first lost answer; pending, then removed, after the second.
    const get = vi
      .fn()
      .mockResolvedValueOnce(notFound())
      .mockImplementationOnce(async ({ param }: { param: { id: string } }) =>
        fixtures.makeThread({
          id: param.id,
          projectId: "proj-1",
          providerId: "codex",
          status: "pending",
        }),
      )
      .mockResolvedValueOnce(notFound());
    stubServerApi({ "v1.threads.$post": post, "v1.threads.:id.$get": get });
    const noticed = new Promise<void>((resolve) =>
      vi.mocked(console.error).mockImplementation((line: unknown) => {
        if (String(line).includes("still pending")) resolve();
      }),
    );
    vi.useFakeTimers();

    const command = expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--json",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    await noticed;
    await vi.advanceTimersByTimeAsync(3_000);
    await command;
    vi.useRealTimers();

    expect(post).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(3);
    const json = JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0]));
    expect(json).toMatchObject({ unconfirmed: true });
    expect(json).not.toHaveProperty("threadCreated");
  });

  it("room-cli thread spawn --json names the thread it made when --pin then fails (#3556)", async () => {
    const thread = fixtures.makeThread({
      id: "thread-pin",
      projectId: "proj-1",
      providerId: "codex",
    });
    stubServerApi({
      "v1.threads.$post": vi.fn(async () => thread),
      "v1.threads.:id.pin.$post": vi.fn(
        async () =>
          new Response("cloudroom: this Mac is offline\n", { status: 503 }),
      ),
    });

    try {
      await runCommand(
        [
          "thread",
          "spawn",
          "--json",
          "--pin",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
        ],
        register,
      );
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toMatchObject({
      ok: false,
      unconfirmed: false,
      threadCreated: true,
      threadId: "thread-pin",
      thread: { id: "thread-pin" },
    });
  });

  it("room-cli thread spawn with --parent-thread forwards parent thread id", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-2",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      parentThreadId: "thread-parent",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--parent-thread",
        "thread-parent",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        input: [{ type: "text", text: "hello", mentions: [] }],
        parentThreadId: "thread-parent",
        environment: { type: "project-default" },
      },
    });
  });

  it("room-cli thread spawn names ROOM_THREAD_ID as its launcher, not its parent", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thr_contextparent");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-2",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      parentThreadId: "thr_contextparent",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        launcherThreadId: "thr_contextparent",
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: { type: "project-default" },
      },
    });
  });

  it("room-cli thread spawn with --parent-self forwards ROOM_THREAD_ID as parent thread id", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thread-context-parent");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-2",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      parentThreadId: "thread-context-parent",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--parent-self",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        parentThreadId: "thread-context-parent",
      }),
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "You will be notified when this thread is done.",
    );
  });

  it.each([
    ["visible", "No notice will come when this thread is done"],
    ["cloud", "You will be notified when this thread is done."],
    ["hidden", "You will be notified when this thread is done."],
    ["unreadable", "You may not be notified when this thread is done"],
    ["inherited", "You will be notified when this thread is done."],
  ] as const)(
    "room-cli thread spawn --parent-self of a hidden child tells a %s parent whether a notice comes (#3464)",
    async (parentVisibility, receipt) => {
      vi.stubEnv("ROOM_THREAD_ID", "thr_parent");
      const post = vi.fn(async () =>
        fixtures.makeThread({
          id: "thr_child",
          projectId: "proj-1",
          providerId: "codex",
          parentThreadId: "thr_parent",
          visibility: "hidden",
        }),
      );
      const get = vi.fn(async (_: { param: { id: string } }) =>
        parentVisibility === "unreadable"
          ? new Response("down", { status: 500 })
          : fixtures.makeThread({
              id: "thr_parent",
              projectId: "proj-1",
              providerId: "codex",
              visibility: parentVisibility === "hidden" ? "hidden" : "visible",
              ...(parentVisibility === "cloud"
                ? { executionTarget: "cloud" as const }
                : {}),
            }),
      );
      stubServerApi({ "v1.threads.$post": post, "v1.threads.:id.$get": get });

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--parent-self",
          ...(parentVisibility === "inherited"
            ? []
            : ["--visibility", "hidden"]),
          "--prompt",
          "read",
        ],
        register,
      );

      // An inherited hidden visibility means a hidden parent: no read needed.
      expect(get.mock.calls.map(([args]) => args.param.id)).toEqual(
        parentVisibility === "inherited" ? [] : ["thr_parent"],
      );
      const line = collectLogLines(vi.mocked(console.log)).find((l) =>
        l.includes("when this thread is done"),
      );
      expect(line).toContain(receipt);
      expect(line?.includes("room-cli thread output thr_child")).toBe(
        !receipt.startsWith("You will be notified"),
      );
    },
  );

  it("room-cli thread spawn rejects --parent-self without ROOM_THREAD_ID", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-parent-self-missing-context",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--parent-self",
          "--prompt",
          "hello",
          "--provider",
          "codex",
          "--model",
          "gpt-5",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      "Error: --parent-self requires ROOM_THREAD_ID to be set.",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn rejects combining --parent-thread and --parent-self", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-context-parent");
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-conflicting-parent",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--parent-thread",
          "thread-parent",
          "--parent-self",
          "--prompt",
          "hello",
          "--provider",
          "codex",
          "--model",
          "gpt-5",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      "Error: Cannot combine --parent-thread with --parent-self.",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn rejects invalid parent-thread values", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-invalid-parent",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--parent-thread",
          "thread/invalid",
          "--prompt",
          "hello",
          "--provider",
          "codex",
          "--model",
          "gpt-5",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      'Error: Invalid ID from --parent-thread: "thread/invalid". IDs must contain only letters, digits, hyphens, and underscores.',
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn forwards a valid --environment ID", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-env-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      environmentId: "env-worktree-001",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--environment",
        "env-worktree-001",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: { type: "reuse", environmentId: "env-worktree-001" },
      },
    });
  });

  it("room-cli thread spawn forwards an absolute --environment path as an unmanaged workspace", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const workspacePath = "/Users/michael/Projects/bb";
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-env-path-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      environmentId: "env-unmanaged-001",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--environment",
        workspacePath,
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(resolveLocalHostIdMock).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: {
          type: "host",
          hostId: "host-test-001",
          workspace: { type: "unmanaged", path: workspacePath },
        },
      },
    });
  });

  it("room-cli thread spawn rejects invalid non-path --environment IDs", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const post = vi.fn();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--environment",
          "env:bad",
          "--prompt",
          "hello",
          "--provider",
          "codex",
          "--model",
          "gpt-5",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      'Error: Invalid ID from --environment flag: "env:bad". IDs must contain only letters, digits, hyphens, and underscores.',
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn forwards --new-environment", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-env-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "starting",
      environmentId: "env-worktree-001",
      createdAt: 1,
      updatedAt: 1,
    });
    const post = vi.fn(async () => thread);
    stubServerApi({ "v1.threads.$post": post });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--new-environment",
        "worktree",
        "--prompt",
        "hello",
        "--provider",
        "codex",
        "--model",
        "gpt-5",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: {
        requestId: expect.any(String),
        origin: "cli",
        startedOnBehalfOf: null,
        originKind: null,
        projectId: "proj-1",
        providerId: "codex",
        model: "gpt-5",
        input: [{ type: "text", text: "hello", mentions: [] }],
        environment: {
          type: "host",
          hostId: "host-test-001",
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "default" },
          },
        },
      },
    });
  });

  it("room-cli thread spawn targets an unambiguous machine name", async () => {
    const thread = fixtures.makeThread({
      id: "thread-machine",
      projectId: "proj-1",
      providerId: "codex",
    });
    const post = vi.fn(async () => thread);
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        {
          id: "host-remote",
          name: "builder",
          status: "connected",
          lastSeenAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
      "v1.threads.$post": post,
    });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--machine",
        "builder",
        "--prompt",
        "hello",
      ],
      register,
    );

    expect(resolveLocalHostIdMock).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        environment: {
          type: "host",
          hostId: "host-remote",
          workspace: { type: "unmanaged", path: null },
        },
      }),
    });
  });

  it("room-cli thread spawn combines --host with an unmanaged path", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-machine-path",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        {
          id: "host-remote",
          name: "builder",
          status: "connected",
          lastSeenAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
      "v1.threads.$post": post,
    });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--host",
        "host-remote",
        "--environment",
        "/srv/alpha",
        "--prompt",
        "hello",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        environment: {
          type: "host",
          hostId: "host-remote",
          workspace: { type: "unmanaged", path: "/srv/alpha" },
        },
      }),
    });
  });

  it("room-cli thread spawn creates a managed worktree on the selected machine", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-machine-worktree",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    stubServerApi({
      "v1.hosts.$get": vi.fn(async () => [
        {
          id: "host-remote",
          name: "builder",
          status: "connected",
          lastSeenAt: 1,
          createdAt: 1,
          updatedAt: 1,
        },
      ]),
      "v1.threads.$post": post,
    });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--machine",
        "builder",
        "--new-environment",
        "worktree",
        "--base-branch",
        "main",
        "--prompt",
        "hello",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({
        environment: {
          type: "host",
          hostId: "host-remote",
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "named", name: "main" },
          },
        },
      }),
    });
  });

  it("room-cli thread spawn rejects selecting a machine for a reused environment", async () => {
    const post = vi.fn();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--machine",
          "builder",
          "--environment",
          "env-existing",
          "--prompt",
          "hello",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      "Error: Cannot combine --machine or --host with an existing environment ID; that environment already selects its machine.",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it("room-cli thread spawn requires --provider for Cloud instead of defaulting to Codex", async () => {
    const post = vi.fn();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        ["thread", "spawn", "--project", "proj-1", "--machine", "cloud", "--model", "claude-fable-5-1", "--prompt", "hello"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      "Error: Select a provider with --provider for Cloud, such as claude-code or codex.",
    );
    expect(post).not.toHaveBeenCalled();
  });

  it.each([
    ["sandbox", "Runs in its own Cloud sandbox."],
    [
      "vm",
      "Runs on the user's own Core server, which all their Cloud threads share. It has no virtual desktop. Sudo works only if that server allows it.",
    ],
  ] as const)(
    "room-cli thread spawn --machine cloud says where a %s child runs (#3106)",
    async (cloudDestination, line) => {
      const thread = {
        ...fixtures.makeThread({
          id: "thread-cloud",
          projectId: "proj-1",
          providerId: "claude-code",
        }),
        executionTarget: "cloud" as const,
        cloudDestination,
      };
      stubServerApi({ "v1.threads.$post": vi.fn(async () => thread) });

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--machine",
          "cloud",
          "--provider",
          "claude-code",
          "--model",
          "claude-fable-5-1",
          "--prompt",
          "hello",
        ],
        register,
      );

      expect(collectLogLines(vi.mocked(console.log)).slice(0, 2)).toEqual([
        "Thread spawned: thread-cloud",
        line,
      ]);
    },
  );

  // [target, flags, project's remembered provider, app's default agent, model sent]
  it.each([
    [
      "--provider acp-antigravity",
      ["--provider", "acp-antigravity"],
      "claude-code",
      "claude-code",
      "claude-opus-5-5",
    ],
    [
      "--provider claude-code",
      ["--provider", "claude-code"],
      "acp-antigravity",
      null,
      "claude-opus-5-5[1m]",
    ],
    [
      "the project's remembered provider",
      [],
      "acp-antigravity",
      "claude-code",
      "claude-opus-5-5",
    ],
    [
      "the app's default agent, Claude Code",
      [],
      null,
      "claude-code",
      "claude-opus-5-5[1m]",
    ],
    [
      "the app's default agent, another one",
      [],
      null,
      "acp-antigravity",
      "claude-opus-5-5",
    ],
    ["no default agent, as before", [], null, null, "claude-opus-5-5[1m]"],
    [
      "a fork's source provider",
      ["--origin-kind", "fork", "--source-thread", "thr_src"],
      "acp-antigravity",
      null,
      "claude-opus-5-5[1m]",
    ],
  ] as const)(
    "room-cli thread spawn keeps the caller's [1m] model only for a Claude Code child, by %s (#3479)",
    async (_target, flags, projectProvider, defaultProviderId, model) => {
      vi.stubEnv("ROOM_THREAD_ID", "thr_caller");
      const post = vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-1",
          projectId: "proj-1",
          providerId: "claude-code",
        }),
      );
      const callerDefaults = vi.fn(async () => ({
        model: "claude-opus-5-5[1m]",
      }));
      stubServerApi({
        "v1.threads.$post": post,
        "v1.threads.:id.default-execution-options.$get": callerDefaults,
        "v1.projects.:id.default-execution-options.$get": vi.fn(async () =>
          projectProvider === null ? null : { providerId: projectProvider },
        ),
        "v1.system.config.$get": vi.fn(async () => ({
          generalSettings: { defaultProviderId },
        })),
        "v1.threads.:id.$get": vi.fn(async () =>
          fixtures.makeThread({
            id: "thr_src",
            projectId: "proj-1",
            providerId: "claude-code",
          }),
        ),
      });

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--model",
          "claude-opus-5-5",
          "--prompt",
          "hi",
          ...flags,
        ],
        register,
      );

      expect(post).toHaveBeenCalledWith({
        json: expect.objectContaining({ model }),
      });
      expect(callerDefaults).toHaveBeenCalledTimes(
        flags[1] === "acp-antigravity" ? 0 : 1,
      );
    },
  );

  it("room-cli thread spawn forwards bare family names to the server on Local starts without querying execution-options (#4859)", async () => {
    const post = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-family-1",
        projectId: "proj-1",
        providerId: "codex",
      }),
    );
    const executionOptions = vi.fn(async () => ({
      models: [{ model: "gpt-6.1-sol" }],
      modelLoadError: null,
    }));
    stubServerApi({
      "v1.threads.$post": post,
      "v1.system.execution-options.$get": executionOptions,
    });

    await runCommand(
      [
        "thread",
        "spawn",
        "--project",
        "proj-1",
        "--provider",
        "codex",
        "--model",
        "sol",
        "--prompt",
        "hi",
      ],
      register,
    );

    expect(executionOptions).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledWith({
      json: expect.objectContaining({ providerId: "codex", model: "sol" }),
    });
  });

  it("room-cli thread spawn --secrets goes with a Cloud start and is refused for a Local one (#3489)", async () => {
    const post = vi.fn(async () => fixtures.makeThread({ id: "thread-cloud", projectId: "proj-1", providerId: "codex" }));
    stubServerApi({ "v1.threads.$post": post });
    const spawn = (...flags: string[]) =>
      runCommand(["thread", "spawn", "--project", "proj-1", "--provider", "codex", "--model", "gpt-6.3-astra", "--prompt", "hi", "--secrets", "none", ...flags], register);

    await spawn("--machine", "cloud", "--allow-mac");
    expect(post).toHaveBeenCalledWith({ json: expect.objectContaining({ cloudSecrets: "none", cloudAllowMac: true }) });
    await expect(spawn()).rejects.toThrow();
    expect(post).toHaveBeenCalledTimes(1);
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain("need --machine cloud");
  });

  it("room-cli thread spawn --machine cloud still refuses bare family names for codex (#4859)", async () => {
    const post = vi.fn();
    stubServerApi({ "v1.threads.$post": post });

    await expect(
      runCommand(
        [
          "thread",
          "spawn",
          "--machine",
          "cloud",
          "--project",
          "proj-1",
          "--provider",
          "codex",
          "--model",
          "sol",
          "--prompt",
          "hi",
        ],
        register,
      ),
    ).rejects.toThrow();

    expect(post).not.toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "Use a full model ID with --cloud",
    );
  });

  describe("--environment-provider", () => {
    const providers = [
      {
        id: "git-worktree",
        displayName: "Worktree",
        description: "Prepare a workspace for this thread.",
        icon: "Folder",
        pluginId: "environment-git-worktree",
        acceptsEmptyInputs: false,
        machineAvailability: {},
        availability: null,
        requires: {
          projectCheckout: true,
          gitCheckout: true,
          gitRemote: false,
          projectless: false,
        },
        inputs: {
          type: "object",
          properties: { branch: { type: "object" } },
          required: ["branch"],
        },
      },
      {
        id: "plain",
        displayName: "Plain",
        description: "Prepare a workspace for this thread.",
        icon: "Folder",
        pluginId: "plain",
        acceptsEmptyInputs: true,
        machineAvailability: {},
        availability: null,
        requires: {
          projectCheckout: false,
          gitCheckout: false,
          gitRemote: false,
          projectless: false,
        },
        inputs: null,
      },
      {
        id: "optional",
        displayName: "Optional inputs",
        description: "Prepare a workspace for this thread.",
        icon: "Folder",
        pluginId: "optional",
        acceptsEmptyInputs: true,
        machineAvailability: {},
        availability: null,
        requires: {
          projectCheckout: false,
          gitCheckout: false,
          gitRemote: false,
          projectless: false,
        },
        inputs: {
          type: "object",
          properties: { region: { type: "string" } },
        },
      },
    ];

    function stubProviders(post: Parameters<typeof stubServerApi>[0][string]) {
      stubServerApi({
        "v1.threads.$post": post,
        "v1.system.environment-providers.$get": vi.fn(async () => ({
          providers,
        })),
      });
    }

    it("sends parsed --environment-inputs with the default machine for a host provider", async () => {
      const post = vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-provider",
          projectId: "proj-1",
          providerId: "codex",
        }),
      );
      stubProviders(post);

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--environment-provider",
          "git-worktree",
          "--environment-inputs",
          '{"branch":{"kind":"named","name":"release"}}',
        ],
        register,
      );

      expect(post).toHaveBeenCalledWith({
        json: expect.objectContaining({
          environment: {
            type: "provider",
            environmentProviderId: "git-worktree",
            machine: { type: "existing", hostId: "host-test-001" },
            inputs: { branch: { kind: "named", name: "release" } },
          },
        }),
      });
    });

    it("sends null inputs with the default machine for a provider without inputs", async () => {
      const post = vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-provider",
          projectId: "proj-1",
          providerId: "codex",
        }),
      );
      stubProviders(post);

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--environment-provider",
          "plain",
        ],
        register,
      );

      expect(post).toHaveBeenCalledWith({
        json: expect.objectContaining({
          environment: {
            type: "provider",
            environmentProviderId: "plain",
            machine: { type: "existing", hostId: "host-test-001" },
            inputs: null,
          },
        }),
      });
    });

    it("sends empty inputs when the server says the schema accepts them", async () => {
      const post = vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-provider",
          projectId: "proj-1",
          providerId: "codex",
        }),
      );
      stubProviders(post);

      await runCommand(
        [
          "thread",
          "spawn",
          "--project",
          "proj-1",
          "--prompt",
          "hello",
          "--environment-provider",
          "optional",
        ],
        register,
      );

      expect(post).toHaveBeenCalledWith({
        json: expect.objectContaining({
          environment: {
            type: "provider",
            environmentProviderId: "optional",
            machine: { type: "existing", hostId: "host-test-001" },
            inputs: {},
          },
        }),
      });
    });

    it.each<[label: string, args: string[], error: string]>([
      [
        "a provider with inputs and none given",
        ["--environment-provider", "git-worktree"],
        "Error: The 'git-worktree' environment provider needs --environment-inputs <json>; `room-cli environment providers --json` shows its schema.",
      ],
      [
        "inputs given to a provider without any",
        ["--environment-provider", "plain", "--environment-inputs", "{}"],
        "Error: The 'plain' environment provider takes no --environment-inputs.",
      ],
      [
        "--base-branch with a provider",
        ["--environment-provider", "git-worktree", "--base-branch", "main"],
        "Error: --base-branch requires --new-environment worktree; an --environment-provider takes its branch through --environment-inputs.",
      ],
      [
        "inputs that are not JSON",
        [
          "--environment-provider",
          "git-worktree",
          "--environment-inputs",
          "{nope",
        ],
        "Error: --environment-inputs must be valid JSON.",
      ],
      [
        "inputs without a provider",
        ["--environment-inputs", "{}"],
        "Error: --environment-inputs requires --environment-provider <id>.",
      ],
    ])("refuses %s", async (_label, args, error) => {
      const post = vi.fn();
      stubProviders(post);

      await expect(
        runCommand(
          [
            "thread",
            "spawn",
            "--project",
            "proj-1",
            "--prompt",
            "hello",
            ...args,
          ],
          register,
        ),
      ).rejects.toThrow("process.exit:1");

      expect(console.error).toHaveBeenCalledWith(error);
      expect(post).not.toHaveBeenCalled();
    });
  });
});
