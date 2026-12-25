import { Buffer } from "node:buffer";
import type {
  ExperimentalAiVoiceTranscribeInput,
  ExperimentalAiVoiceTranscribeOutput,
} from "@cloudroom/plugin-sdk/ai-services";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import {
  resolveVoiceTranscriptionEnabled,
  transcribeVoiceInput,
} from "../../src/services/ai/voice-transcription.js";
import { CloudroomError } from "../../src/services/cloudroom/client.js";
import { SandboxDirectory } from "../../src/services/cloudroom/sandboxes.js";
import {
  registerFakeAiService,
  type FakeAiServiceCall,
} from "../helpers/ai-services.js";
import { seedHostSession } from "../helpers/seed.js";
import {
  createTestAppHarness,
  type TestAppHarness,
} from "../helpers/test-app.js";

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];
type FetchResult = ReturnType<typeof fetch>;

interface ServiceTranscriptionHarness {
  app: TestAppHarness["app"];
  cleanup: TestAppHarness["cleanup"];
  deps: TestAppHarness["deps"];
  calls: FakeAiServiceCall<ExperimentalAiVoiceTranscribeInput>[];
}

function voiceFile(): File {
  return new File([Buffer.from("audio")], "prompt.webm", {
    type: "audio/webm",
  });
}

function emptyVoiceFile(): File {
  return new File([], "prompt.webm", { type: "audio/webm" });
}

async function createServiceTranscriptionHarness(
  transcribe: (
    input: ExperimentalAiVoiceTranscribeInput,
  ) =>
    | ExperimentalAiVoiceTranscribeOutput
    | Promise<ExperimentalAiVoiceTranscribeOutput>,
): Promise<ServiceTranscriptionHarness> {
  const harness = await createTestAppHarness({
    inferenceFallbackModel: "codex/gpt-5.4-mini",
    transcriptionModel: "codex/gpt-transcribe",
  });
  seedHostSession(harness.deps);
  const fake = registerFakeAiService(harness.deps.aiServices, {
    transcribeVoice: transcribe,
  });
  return {
    app: harness.app,
    cleanup: harness.cleanup,
    deps: harness.deps,
    calls: fake.voiceCalls,
  };
}

function expectRetryableApiError(
  error: unknown,
  expected: { code: string; status: number },
): void {
  expect(error).toBeInstanceOf(ApiError);
  if (!(error instanceof ApiError)) {
    throw new Error("Expected ApiError.");
  }
  expect(error.status).toBe(expected.status);
  expect(error.body).toMatchObject({
    code: expected.code,
    retryable: true,
  });
}

async function waitForSettledVoiceJob(
  app: TestAppHarness["app"],
  jobId: string,
): Promise<Record<string, unknown>> {
  return vi.waitFor(async () => {
    const res = await app.request(
      `/api/v1/system/voice-transcription/jobs/${jobId}`,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).not.toBe("pending");
    return body;
  });
}

describe("voice transcription", () => {
  it("rejects empty audio before calling the service", async () => {
    const harness = await createServiceTranscriptionHarness(() => {
      throw new Error("Empty audio must not reach the service");
    });
    try {
      const form = new FormData();
      form.set("file", emptyVoiceFile());
      const response = await harness.app.request(
        "/api/v1/system/voice-transcription",
        { body: form, method: "POST" },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        code: "invalid_request",
        message: "Audio file must not be empty",
      });
      expect(harness.calls).toHaveLength(0);
    } finally {
      await harness.cleanup();
    }
  });

  it("reports openai/* enablement from the API key even when a service registered the openai id", async () => {
    const harness = await createTestAppHarness({
      transcriptionModel: "openai/gpt-4o-transcribe",
      openAiApiKey: "",
    });
    try {
      seedHostSession(harness.deps);
      registerFakeAiService(harness.deps.aiServices, { id: "openai" });
      expect(resolveVoiceTranscriptionEnabled(harness.deps)).toBe(false);
    } finally {
      await harness.cleanup();
    }
  });

  it("streams audio above 5MB to plugin-served transcription via a single-use internal URL", async () => {
    let pulledBytes = 0;
    let secondStatus = 0;
    let browserStatus = 0;
    const harness = await createServiceTranscriptionHarness(async (input) => {
      expect(input.audioBase64).toBeUndefined();
      expect(input.audioUrl).toMatch(/^\/internal\/voice-audio\/[a-f0-9]{64}$/);
      const browserBlocked = await harness.app.request(input.audioUrl!, {
        headers: { Origin: "https://evil.example" },
      });
      browserStatus = browserBlocked.status;
      const first = await harness.app.request(input.audioUrl!);
      expect(first.status).toBe(200);
      pulledBytes = (await first.arrayBuffer()).byteLength;
      const second = await harness.app.request(input.audioUrl!);
      secondStatus = second.status;
      return { ok: true, model: input.model, text: "long recording" };
    });
    try {
      const size = 5 * 1024 * 1024 + 1;
      const file = new File([Buffer.alloc(size, 7)], "long.webm", {
        type: "audio/webm",
      });
      await expect(
        transcribeVoiceInput(harness.deps, { file }),
      ).resolves.toEqual({ text: "long recording", source: "primary" });
      expect(pulledBytes).toBe(size);
      expect(browserStatus).toBe(403);
      expect(secondStatus).toBe(404);
      expect(harness.calls).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("runs async voice transcription jobs so clients can poll past relay timeouts", async () => {
    let resolveTranscription: ((value: ExperimentalAiVoiceTranscribeOutput) => void) | undefined;
    const harness = await createServiceTranscriptionHarness(
      () =>
        new Promise((resolve) => {
          resolveTranscription = resolve;
        }),
    );
    try {
      const form = new FormData();
      form.set("file", voiceFile());
      const startRes = await harness.app.request(
        "/api/v1/system/voice-transcription/jobs",
        { body: form, method: "POST" },
      );
      expect(startRes.status).toBe(202);
      const started = (await startRes.json()) as { id: string };
      expect(started.id.length).toBeGreaterThan(0);

      const pendingRes = await harness.app.request(
        `/api/v1/system/voice-transcription/jobs/${started.id}`,
      );
      expect(pendingRes.status).toBe(200);
      await expect(pendingRes.json()).resolves.toEqual({
        id: started.id,
        status: "pending",
      });

      resolveTranscription?.({
        ok: true,
        model: "gpt-transcribe",
        text: "async transcript",
      });

      await expect(
        waitForSettledVoiceJob(harness.app, started.id),
      ).resolves.toEqual({
        id: started.id,
        status: "completed",
        text: "async transcript",
        source: "primary",
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("deduplicates pending and completed jobs by clientId and starts fresh after failure", async () => {
    let attempt = 0;
    let resolveFirst: ((value: ExperimentalAiVoiceTranscribeOutput) => void) | undefined;
    const harness = await createServiceTranscriptionHarness((input) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return { ok: true, model: input.model, text: "retried transcript" };
    });
    try {
      const startWithClient = async (clientId: string) => {
        const form = new FormData();
        form.set("file", voiceFile());
        form.set("clientId", clientId);
        const res = await harness.app.request(
          "/api/v1/system/voice-transcription/jobs",
          { body: form, method: "POST" },
        );
        expect(res.status).toBe(202);
        return ((await res.json()) as { id: string }).id;
      };

      // Duplicate POST while pending returns the same job ID without starting a second call.
      const firstId = await startWithClient("rec-1");
      const dupPendingId = await startWithClient("rec-1");
      expect(dupPendingId).toBe(firstId);
      expect(harness.calls).toHaveLength(1);

      // Fail the first attempt; polling returns structured failed status.
      resolveFirst?.({
        ok: false,
        code: "auth_required",
        message: "Sign in required",
      });
      await expect(
        waitForSettledVoiceJob(harness.app, firstId),
      ).resolves.toMatchObject({
        id: firstId,
        status: "failed",
        error: { code: "ai_service_auth_required", retryable: false },
      });

      // Manual retry with the same clientId after a failure starts a fresh job.
      const retryId = await startWithClient("rec-1");
      expect(retryId).not.toBe(firstId);
      await expect(
        waitForSettledVoiceJob(harness.app, retryId),
      ).resolves.toEqual({
        id: retryId,
        status: "completed",
        text: "retried transcript",
        source: "primary",
      });

      // Duplicate POST after completion returns the completed job ID without re-running.
      const dupCompletedId = await startWithClient("rec-1");
      expect(dupCompletedId).toBe(retryId);
      expect(harness.calls).toHaveLength(2);
    } finally {
      await harness.cleanup();
    }
  });

  it("warns on backup text only when the main service is set up, and reuses its job", async () => {
    let failure: "service_unavailable" | "auth_required" =
      "service_unavailable";
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: failure,
      message: "HTTP 500: Error in ASR API",
    }));
    const backup = vi
      .spyOn(SandboxDirectory.prototype, "transcribe")
      .mockResolvedValue("backup text");
    try {
      const start = async () => {
        const form = new FormData();
        form.set("file", voiceFile());
        form.set("clientId", "rec-1");
        const res = await harness.app.request(
          "/api/v1/system/voice-transcription/jobs",
          { body: form, method: "POST" },
        );
        return ((await res.json()) as { id: string }).id;
      };
      const firstId = await start();
      await expect(
        waitForSettledVoiceJob(harness.app, firstId),
      ).resolves.toEqual({
        id: firstId,
        status: "completed",
        text: "backup text",
        source: "backup",
        warn: true,
      });
      expect(harness.calls).toHaveLength(2);
      // An automatic re-upload with the same clientId reuses the finished job.
      await expect(start()).resolves.toBe(firstId);
      expect(harness.calls).toHaveLength(2);

      // Signed out of the main service, the backup is the normal route: no warning.
      failure = "auth_required";
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).resolves.toEqual({ text: "backup text", source: "backup" });
    } finally {
      backup.mockRestore();
      await harness.cleanup();
    }
  });

  it("treats a direct OpenAI 401 as signed out, like Codex", async () => {
    const harness = await createTestAppHarness({
      transcriptionModel: "openai/gpt-4o-transcribe",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (): FetchResult =>
          new Response(JSON.stringify({ error: { message: "Bad key" } }), {
            status: 401,
          }),
      ),
    );
    const backup = vi
      .spyOn(SandboxDirectory.prototype, "transcribe")
      .mockResolvedValue("backup text");
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).resolves.toEqual({ text: "backup text", source: "backup" });
      // When the backup fails too, the user sees the same "not set up" code as Codex.
      backup.mockRejectedValue(new Error("backup down"));
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).rejects.toMatchObject({
        body: { code: "ai_service_auth_required", message: "Bad key" },
      });
    } finally {
      backup.mockRestore();
      vi.unstubAllGlobals();
      await harness.cleanup();
    }
  });

  it("shows the backup's real error, not the Codex login one, when Codex is not set up (#3604)", async () => {
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: "auth_required",
      message:
        "Codex auth file not found at ~/.codex/auth.json. Run codex login on this host.",
    }));
    const backup = vi.spyOn(SandboxDirectory.prototype, "transcribe");
    const cases: [
      unknown,
      { status: number; code: string; message?: string; retryable: boolean },
    ][] = [
      [
        new CloudroomError(
          "No speech detected in the recording.",
          422,
          "empty_transcript",
        ),
        {
          status: 422,
          code: "empty_transcript",
          message: "No speech detected in the recording.",
          retryable: false,
        },
      ],
      [
        new CloudroomError("Invalid recording.", 400, null),
        { status: 400, code: "invalid_request", retryable: false },
      ],
      [
        new CloudroomError("Desktop authentication required.", 401, null),
        {
          status: 502,
          code: "ai_service_auth_required",
          message:
            "Sign in to Cloudroom again for built-in voice transcription, or connect Codex in Settings → Agents → Harness.",
          retryable: false,
        },
      ],
      [
        new CloudroomError(
          "You were signed out. Sign in to Cloudroom again.",
          403,
          "desktop_signed_out",
        ),
        {
          status: 502,
          code: "ai_service_auth_required",
          message:
            "Sign in to Cloudroom again for built-in voice transcription, or connect Codex in Settings → Agents → Harness.",
          retryable: false,
        },
      ],
      [
        new CloudroomError(
          "Recordings over 4 MB need a paid plan.",
          403,
          "plan_required",
        ),
        {
          status: 403,
          code: "plan_required",
          message: "Recordings over 4 MB need a paid plan.",
          retryable: false,
        },
      ],
      [
        new CloudroomError(
          "Backup transcription failed (HTTP 500).",
          502,
          null,
        ),
        { status: 503, code: "transcription_unavailable", retryable: true },
      ],
      [
        // A storage 401 is not a Cloudroom sign-in problem: keep the main model's error.
        new CloudroomError(
          "Backup audio upload failed (HTTP 401).",
          401,
          "r2_upload_failed",
        ),
        {
          status: 502,
          code: "ai_service_auth_required",
          message:
            "Codex auth file not found at ~/.codex/auth.json. Run codex login on this host.",
          retryable: false,
        },
      ],
      [
        new CloudroomError(
          "Backup audio upload failed (HTTP 403).",
          403,
          "r2_upload_failed",
        ),
        { status: 503, code: "transcription_unavailable", retryable: true },
      ],
      [
        new TypeError("fetch failed"),
        { status: 503, code: "transcription_unavailable", retryable: true },
      ],
      [
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
        { status: 504, code: "transcription_timeout", retryable: true },
      ],
    ];
    try {
      for (const [error, { status, ...body }] of cases) {
        backup.mockRejectedValueOnce(error);
        await expect(
          transcribeVoiceInput(harness.deps, { file: voiceFile() }),
        ).rejects.toMatchObject({ status, body });
      }
    } finally {
      backup.mockRestore();
      await harness.cleanup();
    }
  });

  it("guides signed-out users without Codex to Cloudroom or Settings instead of codex login (#4092)", async () => {
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: "auth_required",
      message:
        "Codex auth file not found at ~/.codex/auth.json. Connect Codex in Settings → Agents → Harness.",
    }));
    const backup = vi
      .spyOn(SandboxDirectory.prototype, "transcribe")
      .mockResolvedValue(null);
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).rejects.toMatchObject({
        status: 502,
        body: {
          code: "ai_service_auth_required",
          message:
            "Sign in to Cloudroom for built-in voice transcription, or connect Codex in Settings → Agents → Harness.",
          retryable: false,
        },
      });
    } finally {
      backup.mockRestore();
      await harness.cleanup();
    }
  });

  it("uploads >4MB backup audio via 3-step R2 presigned PUT in sandboxes.transcribe", async () => {
    const requests: { url: string; method: string; body?: unknown; contentLength?: string | null }[] = [];
    const fetchStub = vi.fn(async (input: FetchInput, init?: FetchInit): FetchResult => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === "https://cloudroom.test/api/desktop/transcribe" && typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { action: string; bytes?: number; key?: string };
        requests.push({ url, method, body: parsed });
        if (parsed.action === "upload") {
          return new Response(
            JSON.stringify({ key: "k-123", url: "https://r2.test/transcribe/v1/u1/k-123?sig=1" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ text: "from r2 backup" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === "https://r2.test/transcribe/v1/u1/k-123?sig=1" && method === "PUT") {
        const headers = new Headers(init?.headers);
        requests.push({ url, method, contentLength: headers.get("content-length") });
        return new Response(null, { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchStub);
    try {
      const sandboxes = new SandboxDirectory(async () => ({
        userId: "u1",
        token: "tok",
        website: "https://cloudroom.test",
      }));
      const size = 4 * 1024 * 1024 + 128;
      const bigFile = new File([Buffer.alloc(size, 3)], "long.webm", { type: "audio/webm" });
      await expect(sandboxes.transcribe(bigFile)).resolves.toBe("from r2 backup");
      expect(requests).toEqual([
        { url: "https://cloudroom.test/api/desktop/transcribe", method: "POST", body: { action: "upload", bytes: size } },
        { url: "https://r2.test/transcribe/v1/u1/k-123?sig=1", method: "PUT", contentLength: String(size) },
        {
          url: "https://cloudroom.test/api/desktop/transcribe",
          method: "POST",
          body: { action: "transcribe", key: "k-123", filename: "long.webm", mimeType: "audio/webm" },
        },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sends openai/* to OpenAI directly even when a service registered the openai id", async () => {
    const harness = await createTestAppHarness({
      transcriptionModel: "openai/gpt-4o-transcribe",
    });
    seedHostSession(harness.deps);
    const fake = registerFakeAiService(harness.deps.aiServices, {
      id: "openai",
      transcribeVoice: () => {
        throw new Error("A registered openai service must not receive audio");
      },
    });
    const fetchStub = vi.fn(
      async (_input: FetchInput, _init?: FetchInit): FetchResult =>
        new Response(JSON.stringify({ text: "hello openai" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchStub);
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).resolves.toEqual({ text: "hello openai", source: "primary" });
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(fake.voiceCalls).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
      await harness.cleanup();
    }
  });

  it("retries with the transcription model after service unavailability", async () => {
    let requestCount = 0;
    const harness = await createServiceTranscriptionHarness((input) => {
      requestCount += 1;
      if (requestCount === 1) {
        return {
          ok: false,
          code: "service_unavailable",
          message: "Codex transcription service unavailable",
        };
      }
      return { ok: true, model: input.model, text: "hello world" };
    });
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).resolves.toEqual({ text: "hello world", source: "primary" });
      expect(harness.calls).toHaveLength(2);
      expect(harness.calls[0]?.input).toMatchObject({
        serviceId: "codex",
        model: "gpt-transcribe",
        timeoutMs: 10_000,
        mimeType: "audio/webm",
        filename: "prompt.webm",
      });
      expect(harness.calls[1]?.input).toMatchObject({
        model: "gpt-transcribe",
        timeoutMs: 10_000,
      });
    } finally {
      await harness.cleanup();
    }
  });

  it("returns retryable unavailable after exhausting rate limit retries", async () => {
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: "rate_limited",
      message:
        "Codex transcription request failed with HTTP 429: Transcription is temporarily unavailable. Please try again later.",
    }));
    try {
      let thrown: unknown = null;
      try {
        await transcribeVoiceInput(harness.deps, { file: voiceFile() });
      } catch (error) {
        thrown = error;
      }

      expectRetryableApiError(thrown, {
        code: "transcription_unavailable",
        status: 503,
      });
      expect(harness.calls).toHaveLength(2);
    } finally {
      await harness.cleanup();
    }
  });

  it("returns retryable timeout after exhausting timeout retries", async () => {
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: "timeout",
      message: "Timed out waiting for the transcription",
    }));
    try {
      let thrown: unknown = null;
      try {
        await transcribeVoiceInput(harness.deps, { file: voiceFile() });
      } catch (error) {
        thrown = error;
      }

      expectRetryableApiError(thrown, {
        code: "transcription_timeout",
        status: 504,
      });
      expect(harness.calls).toHaveLength(2);
    } finally {
      await harness.cleanup();
    }
  });

  it("does not retry non-retryable auth failures", async () => {
    const harness = await createServiceTranscriptionHarness(() => ({
      ok: false,
      code: "auth_required",
      message: "Codex transcription request failed with HTTP 401: Unauthorized",
    }));
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).rejects.toMatchObject({
        body: {
          code: "ai_service_auth_required",
          retryable: false,
        },
        status: 502,
      });
      expect(harness.calls).toHaveLength(1);
    } finally {
      await harness.cleanup();
    }
  });

  it("names the missing voice plugin and where to turn it on when the backup also fails", async () => {
    const harness = await createTestAppHarness({
      transcriptionModel: "codex/gpt-transcribe",
    });
    seedHostSession(harness.deps);
    const backup = vi
      .spyOn(SandboxDirectory.prototype, "transcribe")
      .mockRejectedValue(new Error("backup down"));
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).rejects.toMatchObject({
        body: {
          message:
            "Voice input uses the Codex plugin, which isn't loaded. Turn it on in Settings → Plugins, then press Retry.",
        },
        status: 501,
      });
      expect(backup).toHaveBeenCalledOnce();
    } finally {
      backup.mockRestore();
      await harness.cleanup();
    }
  });

  it("scales the OpenAI transcription timeout with the audio size", async () => {
    const harness = await createTestAppHarness({
      transcriptionModel: "openai/gpt-4o-transcribe",
    });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const fetchStub = vi.fn(
      (_url: FetchInput, init?: FetchInit): FetchResult => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        return Promise.resolve(
          new Response(JSON.stringify({ text: "hello openai" }), {
            status: 200,
          }),
        );
      },
    );
    vi.stubGlobal("fetch", fetchStub);
    try {
      await expect(
        transcribeVoiceInput(harness.deps, { file: voiceFile() }),
      ).resolves.toEqual({ text: "hello openai", source: "primary" });
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 10_000);
      // Longer recordings at 24 kbps get 90 s more per MB, capped at 3 minutes (#1338).
      const oneMbFile = new File([Buffer.alloc(1024 * 1024)], "mid.webm", {
        type: "audio/webm;codecs=opus",
      });
      await transcribeVoiceInput(harness.deps, { file: oneMbFile });
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 100_000);
      const sentForm = fetchStub.mock.calls.at(-1)?.[1]?.body as FormData;
      expect((sentForm.get("file") as File).type).toBe("audio/webm");
      const twoMbFile = new File([Buffer.alloc(2 * 1024 * 1024)], "long.webm");
      await transcribeVoiceInput(harness.deps, { file: twoMbFile });
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 180_000);
    } finally {
      vi.unstubAllGlobals();
      setTimeoutSpy.mockRestore();
      await harness.cleanup();
    }
  });
});
