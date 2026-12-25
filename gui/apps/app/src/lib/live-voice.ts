// Live voice: streams the microphone straight to ElevenLabs, so the words show while the user talks.
// It sits on top of the recording. If any of its text may be missing, the recording is transcribed as before.
// The website hands out the connections and charges Cloud Credits for them (web/lib/live-voice.ts).
import { isPhoneRelay } from "@/cloud/phone-relay";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import { withLocalStorage } from "@/lib/settings/storage";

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
/** ElevenLabs answers every 2 s of audio. A phone that loses signal can take minutes to notice that its connection died. */
const DEAD_AFTER_CHUNKS = 6_000 / CHUNK_MS;
/** A locked phone or a phone call stops the audio here, while the recording's clock runs on. */
const MAX_MISSING_MS = 500;
/** Two texts can settle at the end, one for the last pause and one for Stop, so wait until it's quiet. */
const QUIET_MS = 600;
const LAST_WORDS_LIMIT_MS = 3_000;
/** ElevenLabs settles text about every 36 s. Keeping more would only cost mobile data after a lost connection. */
const MAX_UNSETTLED_CHUNKS = 60_000 / CHUNK_MS;
/** "1" where the account has live voice, so nobody else's app ever opens a second audio path. */
const ACCESS_KEY = "cloudroom.live-voice";
/** No live voice for this account, or no credits left. Voice works without it, so ask again later. */
const OFF_MS = 10 * 60_000;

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

let offUntil = 0;

/** Call it as the mic starts to open, so everything is ready for the first word. Null where live voice is off. */
export function startLiveVoice(
  microphone: Promise<MediaStream>,
  textBefore: string | undefined,
  onText: (text: LiveText) => void,
): StopLiveVoice | null {
  if (Date.now() < offUntil) return null;

  let audio: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  let socket: WebSocket | undefined;
  let isReady = false;
  let isClosed = false;
  /** Words can go missing where two connections meet. Good enough to look at, not to send. */
  let hasDropped = false;
  let reconnects = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let unanswered = 0;
  let heardMs = 0;
  let sentMs = 0;
  let paidMs = 0;
  /** An error only the app sees. The website knows which ones need an alert. */
  let problem: string | undefined;
  /** Audio with no settled text yet. A new connection gets it again. */
  let unsettled: Int16Array[] = [];
  let settled = "";
  let changing = "";
  /** Helps the model continue the sentence. Only a connection's first chunk may carry it. */
  let previousText: string | undefined;
  let onSettled: (() => void) | undefined;

  /** Pays for the talking since the last call, and gets a token for the next connection unless this was the last one. */
  const callWebsite = async (done: boolean) => {
    // Sent audio can count twice after a lost connection, so never pay for more than was heard.
    const ms = Math.min(heardMs, sentMs) - paidMs;
    paidMs += ms;
    try {
      const response = await fetchWithAppSurface(
        isPhoneRelay()
          ? "/__cloud/voice-token"
          : "/api/v1/cloudroom/voice-token",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seconds: ms / 1_000, done, problem }),
          keepalive: done,
        },
      );
      if (!response.ok) throw new Error("No live voice token");
      problem = undefined;
      return ((await response.json()) as { token: string | null }).token;
    } catch (error) {
      paidMs -= ms;
      throw error;
    }
  };

  const hangUp = () => {
    isReady = false;
    if (!socket) return;
    socket.onclose = socket.onmessage = null;
    socket.close();
  };
  const close = () => {
    isClosed = true;
    clearTimeout(retry);
    hangUp();
    source?.disconnect();
    void audio?.close().catch(() => {});
    if (problem || Math.min(heardMs, sentMs) > paidMs)
      void callWebsite(true).catch(() => {});
  };
  const reconnect = () => {
    hasDropped ||= isReady;
    hangUp();
    if (isClosed) return;
    if (reconnects === MAX_RECONNECTS) return close();
    retry = setTimeout(
      () => void connect().catch(reconnect),
      1_000 * 2 ** reconnects++,
    );
  };

  const send = (chunk: Int16Array, commit = false) => {
    sentMs += (chunk.length / SAMPLE_RATE) * 1_000;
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
    const token = await callWebsite(false);
    withLocalStorage((s) => s.setItem(ACCESS_KEY, token ? "1" : ""), undefined);
    if (token === null) {
      offUntil = Date.now() + OFF_MS;
      close();
    }
    await microphone; // ElevenLabs hangs up after 15 s without audio.
    if (isClosed) return;
    socket = new WebSocket(SOCKET_URL + token);
    socket.onclose = reconnect;
    socket.onmessage = ({ data }: MessageEvent<string>) => {
      unanswered = 0;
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
        reconnects = 0;
        changing = text;
        onText({ settled, changing });
      } else if (type === "committed_transcript") {
        settled = `${settled} ${text}`.trim();
        changing = "";
        unsettled = [];
        onText({ settled, changing });
        onSettled?.();
      } else problem = type;
    };
  };

  const listen = async () => {
    if (isClosed) return;
    const context = (audio = new AudioContext({ sampleRate: SAMPLE_RATE }));
    const worklet = new Blob([PCM_WORKLET], { type: "text/javascript" });
    await context.audioWorklet.addModule(URL.createObjectURL(worklet));
    source = context.createMediaStreamSource(await microphone);
    const tap = new AudioWorkletNode(context, "pcm");
    tap.port.onmessage = ({ data }: MessageEvent<Int16Array>) => {
      heardMs += CHUNK_MS;
      unsettled.push(data);
      // Never before the first connection: its text has to be whole.
      if (isReady || hasDropped)
        unsettled = unsettled.slice(-MAX_UNSETTLED_CHUNKS);
      if (!isReady) return;
      if (++unanswered > DEAD_AFTER_CHUNKS) reconnect();
      else send(data);
    };
    source.connect(tap);
    await context.resume();
  };

  const connecting = connect();
  connecting.catch(reconnect);
  const hasAccess = withLocalStorage((s) => s.getItem(ACCESS_KEY), null);
  void (hasAccess ? listen() : connecting.then(listen)).catch(close);

  return async (seconds = Infinity) => {
    const isWhole =
      isReady &&
      !hasDropped &&
      Math.abs(seconds * 1_000 - heardMs) < MAX_MISSING_MS &&
      (await new Promise<boolean>((resolve) => {
        if (socket) socket.onclose = () => resolve(false);
        // The last chunk is still on its way here.
        setTimeout(() => {
          source?.disconnect();
          let quiet: ReturnType<typeof setTimeout> | undefined;
          onSettled = () => {
            clearTimeout(quiet);
            quiet = setTimeout(() => resolve(changing === ""), QUIET_MS);
          };
          // With half a second of silence: ElevenLabs hangs up when asked to settle less than 0.3 s of new audio.
          send(new Int16Array(SAMPLE_RATE / 2), true);
        }, 2 * CHUNK_MS);
        setTimeout(() => resolve(false), LAST_WORDS_LIMIT_MS);
      }));
    close();
    return isWhole && settled !== "" ? settled : null;
  };
}
