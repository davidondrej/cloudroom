import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RoomRequestTimeoutError } from "@cloudroom/sdk/node";
import * as fixtures from "../helpers/command-output-fixtures.js";
import {
  setupCommandOutputTestEnvironment,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("room-cli thread tell command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  function stubTellApi(handlers: Parameters<typeof stubServerApi>[0]): void {
    stubServerApi({
      "v1.threads.:id.$get": async () =>
        fixtures.makeThread({
          id: "thread-local",
          projectId: "proj-local",
          providerId: "codex",
          executionTarget: "local",
        }),
      ...handlers,
    });
  }

  it("room-cli thread tell --json prints the raw response plus thread id", async () => {
    const post = vi.fn(async () => ({ ok: true, delivery: "sent" }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      ["thread", "tell", "thread-json-tell", "hello", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      threadId: "thread-json-tell",
      ok: true,
      delivery: "sent",
      mode: "steer",
    });
  });

  const sendAt = Date.UTC(2026, 10, 8, 7);
  it.each([
    [
      { kind: "interaction" },
      null,
      "waiting for a pending interaction); it dispatches once that is resolved. `room-cli thread interactions list thread-q` shows it, and `show` prints how to answer.",
    ],
    [
      {
        kind: "plugin",
        pluginId: "concurrency-limit",
        reason: "4 of 4 running",
      },
      null,
      "concurrency-limit: 4 of 4 running); it dispatches on its own when that clears, so don't resend it. Run `room-cli thread queue send thread-q qm_1` only if `room-cli thread queue list thread-q` shows it paused by Stop.",
    ],
    [
      { kind: "repeated-message" },
      null,
      "held: this exact message already ran 5 times in a row; a person must send or delete it). Leave it for a person to send or delete: don't resend it or run `room-cli thread queue send thread-q qm_1`.",
    ],
    [
      { kind: "time" },
      sendAt,
      `scheduled for ${new Date(sendAt).toLocaleString()}); it dispatches at that time on its own. Do not run \`room-cli thread queue send thread-q qm_1\`: it sends the message now.`,
    ],
  ])(
    "room-cli thread tell names the typed reason a message queued for (%j)",
    async (waitingOn, rowSendAt, expected) => {
      // The server says WHY, so the CLI stops inferring it from the flags it
      // sent — which is what let the old four-way delivery enum collapse.
      const post = vi.fn(async () => ({
        ok: true,
        delivery: "queued",
        queuedMessage: { id: "qm_1", waitingOn, sendAt: rowSendAt },
      }));
      stubTellApi({ "v1.threads.:id.send.$post": post });

      await runCommand(["thread", "tell", "thread-q", "hello"], register);

      expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe(
        `Thread thread-q message queued (${expected}`,
      );
    },
  );

  it("room-cli thread tell does not claim the agent accepted a sent message (#1536)", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(["thread", "tell", "thread-legacy", "hello"], register);

    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe(
      "Thread thread-legacy message sent; the agent has not confirmed it yet. Don't resend it: a sleeping sandbox can take a minute to wake. If it fails, `room-cli thread show thread-legacy` shows status error and why.",
    );
  });

  it.each([
    [
      "was not sent",
      async () =>
        new Response(JSON.stringify({ code: "caller_proof_required" }), {
          status: 401,
        }),
      "Error: The message was not sent; sending it again is safe. HTTP 401",
    ],
    [
      "was not sent when Cloudroom is down",
      () =>
        Promise.reject(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("connect ECONNREFUSED"), {
              code: "ECONNREFUSED",
            }),
          }),
        ),
      "Error: The message was not sent; sending it again is safe. Cannot connect to Cloudroom server.",
    ],
    [
      "may already have been sent",
      () => Promise.reject(new TypeError("fetch failed")),
      "Error: Cloudroom did not confirm the message, so it may already have been sent (fetch failed). Check `room-cli thread log thread-x` and `room-cli thread queue list thread-x` before sending it again.",
    ],
    [
      "may already have been sent when Cloudroom never answers (#1832)",
      () => Promise.reject(new RoomRequestTimeoutError(75_000)),
      "Error: Cloudroom did not confirm the message, so it may already have been sent (no answer within 75 seconds; it may be busy). Check `room-cli thread log thread-x` and `room-cli thread queue list thread-x` before sending it again. The server may still be handling it, so an empty log and queue don't prove it wasn't sent: wait a minute and check again before resending.",
    ],
    [
      "may already have been sent after a tunnel timeout (#1513)",
      async () =>
        new Response("cloudroom: timed out waiting for the tunnel client\n", {
          status: 504,
        }),
      "Error: Cloudroom did not confirm the message, so it may already have been sent (HTTP 504: cloudroom: timed out waiting for the tunnel client).",
    ],
    [
      "may already have been sent after a server error, with its error ID (#1341)",
      async () =>
        new Response(
          JSON.stringify({
            code: "internal_error",
            message: "Internal server error",
            errorId: "ab12cd34",
          }),
          { status: 500 },
        ),
      "Error: Cloudroom did not confirm the message, so it may already have been sent (HTTP 500: Internal server error, error ID ab12cd34). Check `room-cli thread log thread-x`",
    ],
  ])(
    "room-cli thread tell says a failed message %s",
    async (_, post, error) => {
      stubTellApi({ "v1.threads.:id.send.$post": post });

      await expect(
        runCommand(["thread", "tell", "thread-x", "hello"], register),
      ).rejects.toThrow("process.exit:1");
      expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
        error,
      );
    },
  );

  it("room-cli thread tell keeps the request ID when a Cloud reply is lost", async () => {
    const post = vi.fn(async () => new Response("", { status: 200 }));
    stubTellApi({
      "v1.threads.:id.$get": async () =>
        fixtures.makeThread({
          id: "thread-x",
          projectId: "proj-local",
          providerId: "codex",
          executionTarget: "cloud",
        }),
      "v1.threads.:id.send.$post": post,
    });

    await expect(
      runCommand(
        ["thread", "tell", "thread-x", "hi", "--mode", "queue", "--json"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    const { requestId } = (
      post.mock.calls[0] as unknown as [{ json: { requestId: string } }]
    )[0].json;
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toMatchObject({ ok: false, unconfirmed: true, requestId });
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
      `--request-id ${requestId}`,
    );
  });

  it("room-cli thread tell --json names the archived thread that refused it (#1276)", async () => {
    const details = {
      reason: "archived",
      archivedAt: 1,
      threadStatus: "idle",
      threadId: "thread-x",
    };
    const message =
      "Thread thread-x is archived (since 1970-01-01T00:00:00.001Z). Check the thread ID, or unarchive it first.";
    stubTellApi({
      "v1.threads.:id.send.$post": async () =>
        new Response(
          JSON.stringify({ code: "thread_not_writable", message, details }),
          { status: 409 },
        ),
    });

    await expect(
      runCommand(["thread", "tell", "thread-x", "hi", "--json"], register),
    ).rejects.toThrow("process.exit:1");
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toMatchObject({ ok: false, threadId: "thread-x", details });
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
      `HTTP 409: ${message}`,
    );
  });

  it("room-cli thread tell --mode queue preserves non-urgent queued delivery", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      ["thread", "tell", "thread-queue-tell", "hello", "--mode", "queue"],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-queue-tell" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "hello", mentions: [] }],
        mode: "queue-if-active",
      },
    });
  });

  it("room-cli thread tell --mode auto preserves explicit legacy auto delivery", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      ["thread", "tell", "thread-auto-tell", "hello", "--mode", "auto"],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-auto-tell" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "hello", mentions: [] }],
        mode: "auto",
      },
    });
  });

  it("room-cli thread tell forwards execution options", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      [
        "thread",
        "tell",
        "thread-execution-options",
        "hello",
        "--model",
        "gpt-5.5",
        "--service-tier",
        "fast",
        "--reasoning-level",
        "high",
        "--permission-mode",
        "accept-edits",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-execution-options" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "hello", mentions: [] }],
        mode: "steer-if-active",
        model: "gpt-5.5",
        serviceTier: "fast",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
      },
    });
  });

  it("room-cli thread tell --message-file sends a body too long for argv (#1220)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "room-cli-message-file-"));
    try {
      const text = 'Línea ✓ "quotes" $(x)\n'.repeat(10_000);
      await writeFile(join(dir, "m.txt"), `\uFEFF${text}`);
      const post = vi.fn(async () => ({ ok: true }));
      stubTellApi({ "v1.threads.:id.send.$post": post });
      const args = [
        "thread",
        "tell",
        "t",
        "--message-file",
        join(dir, "m.txt"),
      ];

      await runCommand(args, register);
      expect(post).toHaveBeenCalledWith(
        expect.objectContaining({
          json: expect.objectContaining({
            input: [{ type: "text", text, mentions: [] }],
          }),
        }),
      );
      await expect(runCommand([...args, "hi"], register)).rejects.toThrow(
        "process.exit:1",
      );
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("room-cli thread tell --parent sends to the caller's saved parent, as Cloud does (#2250)", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-child");
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({
      "v1.threads.:id.$get": async ({ param }: { param: { id: string } }) =>
        fixtures.makeThread({
          id: param.id,
          projectId: "proj-local",
          providerId: "codex",
          executionTarget: "local",
          parentThreadId: param.id === "thread-child" ? "thread-moved" : null,
        }),
      "v1.threads.:id.send.$post": post,
    });

    await runCommand(["thread", "tell", "--parent", "done"], register);
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        param: { id: "thread-moved" },
        json: expect.objectContaining({ senderThreadId: "thread-child" }),
      }),
    );
    await expect(
      runCommand(["thread", "tell", "--parent", "thread-x", "hi"], register),
    ).rejects.toThrow("process.exit:1");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("room-cli thread tell forwards automatic review mode", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      [
        "thread",
        "tell",
        "thread-auto-review",
        "hello",
        "--permission-mode",
        "auto",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-auto-review" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "hello", mentions: [] }],
        mode: "steer-if-active",
        permissionMode: "auto",
      },
    });
  });

  it("room-cli thread tell --plan sends the composer's /plan command mention", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      [
        "thread",
        "tell",
        "thread-plan",
        "add a README",
        "--plan",
        "--file",
        "existing-report.pdf",
      ],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-plan" },
      json: {
        requestId: expect.any(String),
        input: [
          {
            type: "text",
            text: "/plan add a README",
            mentions: [
              {
                start: 0,
                end: 5,
                resource: {
                  kind: "command",
                  trigger: "/",
                  name: "plan",
                  source: "command",
                  origin: "builtin",
                  label: "plan",
                  argumentHint: null,
                },
              },
            ],
          },
          { type: "localFile", path: "existing-report.pdf" },
        ],
        mode: "steer-if-active",
      },
    });
  });

  it.each([
    ["image", "localImage", "screenshot.png", "image/png", false],
    ["file", "localFile", "report.pdf", "application/pdf", false],
    ["file", "localFile", "report with spaces.pdf", "application/pdf", true],
  ] as const)(
    "room-cli thread tell uploads client %s paths to the target project",
    async (flag, type, filename, mimeType, fileUrl) => {
      const clientDir = await mkdtemp(join(tmpdir(), "bb-cli-thread-image-"));
      try {
        const attachmentPath = join(clientDir, filename);
        const uploadedPath = "uploaded-" + filename;
        const bytes = new Uint8Array([137, 80, 78, 71]);
        await writeFile(attachmentPath, bytes);
        const get = vi.fn(async () =>
          fixtures.makeThread({
            id: "thread-attachments",
            projectId: "proj-target",
            providerId: "codex",
          }),
        );
        const post = vi.fn(async () => ({ ok: true }));
        stubTellApi({
          "v1.threads.:id.$get": get,
          "v1.threads.:id.send.$post": post,
        });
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
            "tell",
            "thread-attachments",
            "review these",
            "--file",
            "existing-report.pdf",
            "--" + flag,
            fileUrl ? pathToFileURL(attachmentPath).href : attachmentPath,
          ],
          register,
        );

        expect(get).toHaveBeenCalledWith({
          param: { id: "thread-attachments" },
        });
        expect(globalThis.fetch).toHaveBeenCalledWith(
          "http://server/api/v1/projects/proj-target/attachments",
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
          param: { id: "thread-attachments" },
          json: {
            requestId: expect.any(String),
            input: [
              { type: "text", text: "review these", mentions: [] },
              { type: "localFile", path: "existing-report.pdf" },
              { type, path: uploadedPath },
            ],
            mode: "steer-if-active",
          },
        });
      } finally {
        await rm(clientDir, { force: true, recursive: true });
      }
    },
  );

  it("room-cli thread tell includes sender thread metadata when run inside another thread", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-sender");
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(
      ["thread", "tell", "thread-receiver", "hello from sender"],
      register,
    );

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-receiver" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "hello from sender", mentions: [] }],
        mode: "steer-if-active",
        senderThreadId: "thread-sender",
      },
    });
  });

  it("room-cli thread tell omits sender metadata when targeting the current thread", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-self");
    const post = vi.fn(async () => ({ ok: true }));
    stubTellApi({ "v1.threads.:id.send.$post": post });

    await runCommand(["thread", "tell", "thread-self", "self note"], register);

    expect(post).toHaveBeenCalledWith({
      param: { id: "thread-self" },
      json: {
        requestId: expect.any(String),
        input: [{ type: "text", text: "self note", mentions: [] }],
        mode: "steer-if-active",
      },
    });
  });
});
