// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.cloudroom.run/"}

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { retryTransient } from "@/lib/retry-transient";
import { transcribeVoiceInput } from "./voice";

const clip = (bytes = 3) => new File([new Uint8Array(bytes)], "clip.webm");
const json = (body: unknown, status = 200) => Response.json(body, { status });
const network = vi.fn<(url: string) => Response>();

beforeEach(() => {
  vi.useFakeTimers();
  network.mockReset();
  vi.stubGlobal("fetch", async (url: string) => network(url));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("never uploads a clip again after the server timed out on it", async () => {
  const error = { code: "transcription_timeout", message: "Too slow" };
  network
    .mockReturnValueOnce(json({ id: "j1" }, 202))
    .mockReturnValueOnce(json({ id: "j1", status: "failed", error }));
  const result = retryTransient(() => transcribeVoiceInput(clip()));
  const failure = expect(result).rejects.toMatchObject({ status: 504 });
  await vi.runAllTimersAsync();
  await failure;
  expect(network).toHaveBeenCalledTimes(2);
});

it("sends only the lost part again when a phone uploads a long clip", async () => {
  network
    .mockReturnValueOnce(json({ code: "needs_mac" }, 422))
    .mockReturnValueOnce(json({}))
    .mockImplementationOnce(() => {
      throw new TypeError("Failed to fetch");
    })
    .mockReturnValueOnce(json({}))
    .mockReturnValueOnce(json({ text: "Hello" }));
  const result = transcribeVoiceInput(clip(5 * 1024 * 1024));
  await vi.runAllTimersAsync();
  await expect(result).resolves.toEqual({ text: "Hello", source: "backup" });
  const parts = network.mock.calls.map(([url]) => url.split("part=")[1]);
  expect(parts).toEqual([undefined, "0", "1", "1", undefined]);
});
