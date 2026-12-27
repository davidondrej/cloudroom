// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deleteVoiceRecording } from "@/lib/voice-recording-backup";
import { getPromptDraftAccessor } from "./usePromptDraftStorage";
import {
  discardVoice,
  putVoiceText,
  retryVoice,
  transcribeVoice,
  useUnsentVoice,
  useUnsentVoiceRecovery,
} from "./useUnsentVoice";

vi.mock("@/lib/voice-recording-backup", { spy: true });

const CHAT = { kind: "thread", projectId: "p", threadId: "t" } as const;
const draft = getPromptDraftAccessor(CHAT);
const upload = vi.fn<() => Response>();
const job = vi.fn<() => object>();
const busy = () => Response.json({ message: "Busy" }, { status: 503 });
const works = () => Response.json({ id: "job" }, { status: 202 });
const pass = (seconds: number) =>
  act(() => vi.advanceTimersByTimeAsync(seconds * 1_000));

beforeEach(() => {
  vi.useFakeTimers();
  draft.setDraft({ text: "", mentions: [], attachments: [] });
  job.mockReturnValue({
    status: "completed",
    text: "Hello",
    source: "primary",
  });
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? upload() : Response.json({ id: "job", ...job() }),
  );
});

afterEach(() => {
  discardVoice(1);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

/** Records a message and waits for its first try, which rides out a short outage with three uploads. */
async function record(server: () => Response) {
  upload.mockImplementation(server);
  const { result } = renderHook(() => {
    useUnsentVoiceRecovery();
    return useUnsentVoice(CHAT)[0];
  });
  void transcribeVoice({
    id: 1,
    file: new File(["audio"], "clip.webm"),
    scope: CHAT,
    submit: false,
    deliver: (text) => putVoiceText(CHAT, text),
  });
  await pass(4);
  return result;
}

it("tries again quietly, with one upload per try, and puts the text in the chat once", async () => {
  const voice = await record(busy);
  expect(upload).toHaveBeenCalledTimes(3);
  await pass(5);
  expect(upload).toHaveBeenCalledTimes(4);
  expect(voice.current?.status).toBe("retrying");
  upload.mockImplementation(works);
  await pass(25);
  expect(upload).toHaveBeenCalledTimes(5);
  expect(draft.getCurrent().text).toBe("Hello");
  expect(voice.current).toBeUndefined();
});

it("keeps the audio after the last try, until the user tries again", async () => {
  const voice = await record(busy);
  await pass(3_600);
  expect(upload).toHaveBeenCalledTimes(6);
  expect(voice.current?.status).toBe("failed");
  expect(deleteVoiceRecording).not.toHaveBeenCalled();
  upload.mockImplementation(works);
  retryVoice(1);
  await pass(2);
  expect(draft.getCurrent().text).toBe("Hello");
  expect(deleteVoiceRecording).toHaveBeenCalledWith(1);
});

it("says why instead of trying again when that can't help", async () => {
  const error = {
    code: "limit",
    message: "No voice messages left this week",
    retryable: false,
  };
  job.mockReturnValue({ status: "failed", error });
  const voice = await record(works);
  await pass(3_600);
  expect(upload).toHaveBeenCalledTimes(1);
  expect(voice.current).toMatchObject({
    status: "failed",
    reason: error.message,
  });
});

it("tries again at once when the network is back", async () => {
  await record(() => {
    throw new TypeError("Failed to fetch");
  });
  upload.mockImplementation(works);
  window.dispatchEvent(new Event("online"));
  await pass(2);
  expect(draft.getCurrent().text).toBe("Hello");
});
