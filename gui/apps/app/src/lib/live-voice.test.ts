// The recording is deleted once live text is used, so live text must be whole or null.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startLiveVoice } from "./live-voice";

const website = vi.hoisted(() => ({ token: "token" as string | null }));
vi.mock("@/cloud/phone-relay", () => ({ isPhoneRelay: () => true }));
vi.mock("@/lib/shell/surface", () => ({
  fetchWithAppSurface: async () => Response.json({ token: website.token }),
}));

let server: FakeElevenLabs;
let tap: FakeTap;
let audioPaths: number;

/** Keeps the real one's rules: it answers every 2 s of audio, and hangs up on a commit with under 0.3 s of new audio. */
class FakeElevenLabs {
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  unsettledWords = "";
  newAudioMs = 0;
  chunks = 0;
  constructor() {
    server = this;
    setTimeout(() => this.say("session_started"));
  }
  say(message_type: string, text = "") {
    this.onmessage?.({ data: JSON.stringify({ message_type, text }) });
  }
  settle(text: string) {
    this.newAudioMs = 0;
    this.say("committed_transcript", text);
  }
  send(data: string) {
    const { audio_base_64, commit } = JSON.parse(data);
    this.newAudioMs += atob(audio_base_64).length / 32;
    if (++this.chunks % 20 === 0)
      this.say("partial_transcript", this.unsettledWords);
    if (!commit) return;
    if (this.newAudioMs < 300) this.onclose?.();
    else setTimeout(() => this.settle(this.unsettledWords), 450);
  }
  close() {}
}

class FakeTap {
  port: { onmessage?: (event: { data: Int16Array }) => void } = {};
  constructor() {
    tap = this;
  }
}

class FakeAudioContext {
  audioWorklet = { addModule: async () => {} };
  constructor() {
    audioPaths++;
  }
  createMediaStreamSource = () => ({ connect() {}, disconnect() {} });
  resume = async () => {};
  close = async () => {};
}

async function start() {
  const stop = startLiveVoice(Promise.resolve({} as MediaStream), "", () => {});
  await vi.advanceTimersByTimeAsync(10);
  return async (seconds: number) => {
    const text = stop?.(seconds);
    await vi.advanceTimersByTimeAsync(5_000);
    return text;
  };
}

async function talk(seconds: number) {
  for (let chunk = 0; chunk < seconds * 10; chunk++) {
    tap.port.onmessage?.({ data: new Int16Array(1_600) });
    await vi.advanceTimersByTimeAsync(100);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", FakeElevenLabs);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeTap);
  audioPaths = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the last words when earlier text settles right after Stop", async () => {
  const stop = await start();
  await talk(3);
  server.unsettledWords = "last words";
  setTimeout(() => server.settle("First words,"), 50);
  expect(await stop(3)).toBe("First words, last words");
});

it("uses the live text when it settled in a pause before Stop", async () => {
  const stop = await start();
  await talk(3);
  server.settle("All words");
  expect(await stop(3)).toBe("All words");
});

it("leaves the text to the recording after a lost connection, and sends at most a minute again", async () => {
  const stop = await start();
  await talk(90);
  server.onclose?.();
  await talk(2);
  expect(server.chunks).toBeGreaterThan(590);
  expect(server.chunks).toBeLessThan(620);
  server.unsettledWords = "Some words";
  expect(await stop(92)).toBeNull();
});

it("leaves the text to the recording when over half a second of audio is missing", async () => {
  const stop = await start();
  await talk(3);
  server.unsettledWords = "Some words";
  expect(await stop(3.6)).toBeNull();
});

// Last: the module remembers that live voice is off.
it("opens no second audio path without live voice", async () => {
  website.token = null;
  const stop = await start();
  expect(await stop(3)).toBeNull();
  expect(audioPaths).toBe(0);
});
