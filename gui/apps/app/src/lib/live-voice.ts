// Live voice: streams the microphone from the phone straight to ElevenLabs, so the words show while the user talks.
// It sits on top of the recording. If any of its text may be missing, the recording is transcribed as before.
import { isPhoneRelay } from "@/cloud/phone-relay";
import { fetchWithAppSurface } from "./app-surface";

export interface LiveText {
  settled: string;
  /** The newest words, which may still change. */
  changing: string;
}

/** Hangs up. Given the recording's length, resolves with its whole text, or null if any of it may be missing. */
export type StopLiveVoice = (seconds?: number) => Promise<string | null>;

const SAMPLE_RATE = 16_000;
const CHUNK_MS = 100;
const SOCKET_URL = `wss://api.elevenlabs.io/v1/speech-to-text/realtime?model_id=scribe_v3_live&audio_format=pcm_${SAMPLE_RATE}&commit_strategy=vad&keepalive_interval_ms=2000&token=`;
const MAX_RECONNECTS = 5;
/** The server speaks every 2 s. A phone that loses signal can take minutes to notice that its connection died. */
const DEAD_AFTER_MS = 6_000;
/** Kept when text settles: the newest second of audio can already hold the next words. */
const OVERLAP_CHUNKS = 1_000 / CHUNK_MS;
/** Two texts can settle at the end, one for the last pause and one for Stop, so wait until it's quiet. */
const QUIET_MS = 400;
const LAST_WORDS_LIMIT_MS = 3_000;

// Runs on the audio thread, so a busy page never drops a word.
const PCM_WORKLET = `registerProcessor("pcm", class extends AudioWorkletProcessor {
  chunk = new Int16Array(${(SAMPLE_RATE * CHUNK_MS) / 1_000});
  size = 0;
  process([[samples = []]]) {
    for (const sample of samples) {
      this.chunk[this.size++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.size < this.chunk.length) continue;
      this.port.postMessage(this.chunk);
      this.size = 0;
    }
    return true;
  }
});`;

// The website said this account has no live voice. Don't ask again until the app reloads.
let isOff = false;

/** Call it as the mic starts to open, so everything is ready for the first word. Null where live voice is off. */
export function startLiveVoice(
  microphone: Promise<MediaStream>,
  textBefore: string | undefined,
  onText: (text: LiveText) => void,
): StopLiveVoice | null {
  if (isOff || !isPhoneRelay()) return null;

  let audio: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let socket: WebSocket | undefined;
  let isReady = false;
  let isClosed = false;
  let reconnects = 0;
  let answeredAt = 0;
  let heardMs = 0;
  /** Audio with no settled text yet. A new connection gets it again. */
  let unsettled: Int16Array[] = [];
  let settled = "";
  let changing = "";
  /** Helps the model continue the sentence. Only a connection's first chunk may carry it. */
  let previousText: string | undefined;
  let onSettled: (() => void) | undefined;

  const hangUp = () => {
    isReady = false;
    if (!socket) return;
    socket.onclose = socket.onmessage = null;
    socket.close();
  };
  const close = () => {
    isClosed = true;
    hangUp();
    source?.disconnect();
    void audio?.close().catch(() => {});
  };
  const reconnect = () => {
    hangUp();
    if (isClosed) return;
    if (reconnects === MAX_RECONNECTS) return close();
    setTimeout(() => {
      if (!isClosed) void connect().catch(reconnect);
    }, 1_000 * 2 ** reconnects++);
  };

  const send = (chunk: Int16Array, commit = false) => {
    socket?.send(
      JSON.stringify({
        message_type: "input_audio_chunk",
        audio_base_64: btoa(
          String.fromCharCode(...new Uint8Array(chunk.buffer)),
        ),
        commit,
        sample_rate: SAMPLE_RATE,
        previous_text: previousText,
      }),
    );
    previousText = undefined;
  };

  const connect = async () => {
    const response = await fetchWithAppSurface("/__cloud/voice-token", {
      method: "POST",
    });
    if (!response.ok) throw new Error("No live voice token");
    const { token } = (await response.json()) as { token: string | null };
    isOff = token === null;
    if (isOff) close();
    if (isClosed) return;
    socket = new WebSocket(SOCKET_URL + token);
    socket.onclose = reconnect;
    socket.onmessage = ({ data }: MessageEvent<string>) => {
      answeredAt = Date.now();
      const { message_type: type, text = "" } = JSON.parse(data) as {
        message_type: string;
        text?: string;
      };
      if (type === "session_started") {
        isReady = true;
        previousText =
          `${textBefore ?? ""} ${settled}`.trim().slice(-50) || undefined;
        for (const chunk of unsettled) send(chunk);
        // Even with no words yet, this says live words are on.
        onText({ settled, changing });
      } else if (type === "partial_transcript") {
        changing = text;
        onText({ settled, changing });
      } else if (type === "committed_transcript") {
        settled = `${settled} ${text}`.trim();
        changing = "";
        unsettled = unsettled.slice(-OVERLAP_CHUNKS);
        onText({ settled, changing });
        onSettled?.();
      }
    };
  };

  const listen = async () => {
    const context = (audio = new AudioContext({ sampleRate: SAMPLE_RATE }));
    const worklet = new Blob([PCM_WORKLET], { type: "text/javascript" });
    await context.audioWorklet.addModule(URL.createObjectURL(worklet));
    source = context.createMediaStreamSource(await microphone);
    const tap = new AudioWorkletNode(context, "pcm");
    tap.port.onmessage = ({ data }: MessageEvent<Int16Array>) => {
      heardMs += CHUNK_MS;
      unsettled.push(data);
      if (!isReady) return;
      if (Date.now() - answeredAt > DEAD_AFTER_MS) reconnect();
      else send(data);
    };
    source.connect(tap);
    await context.resume();
  };

  void listen().catch(close);
  void connect().catch(reconnect);

  return async (seconds = Infinity) => {
    // A locked phone or a phone call stops the audio here, while the recording's clock runs on.
    const heardAll = isReady && heardMs > (seconds - 1) * 1_000;
    const isWhole =
      heardAll &&
      (await new Promise<boolean>((resolve) => {
        let quiet: ReturnType<typeof setTimeout> | undefined;
        onSettled = () => {
          clearTimeout(quiet);
          quiet = setTimeout(() => resolve(changing === ""), QUIET_MS);
        };
        // The last chunk is still on its way here.
        setTimeout(() => send(new Int16Array(), true), CHUNK_MS);
        setTimeout(() => resolve(false), LAST_WORDS_LIMIT_MS);
      }));
    close();
    return isWhole && settled !== "" ? settled : null;
  };
}
