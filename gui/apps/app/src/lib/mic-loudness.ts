const NOISE_FLOOR = 0.006;
const AMPLITUDE_GAIN = 8;
const AMPLITUDE_GAMMA = 0.6;

// One context for all recordings: a new one per recording reopens the audio device, slowly on Windows (#3570).
let sharedAudioContext: AudioContext | null = null;
let audioContextUsers = 0;

function acquireAudioContext(): AudioContext {
  if (!sharedAudioContext || sharedAudioContext.state === "closed") {
    sharedAudioContext = new AudioContext();
    // Waveforms still holding the closed context no longer count toward this one.
    audioContextUsers = 0;
  }
  audioContextUsers += 1;
  return sharedAudioContext;
}

/** The last waveform suspends it, so it stops rendering until the next recording resumes it. */
function releaseAudioContext(audioCtx: AudioContext): void {
  if (audioCtx !== sharedAudioContext) return;
  audioContextUsers -= 1;
  if (audioContextUsers === 0 && audioCtx.state !== "closed") {
    void audioCtx.suspend().catch(() => {});
  }
}

/** Reads how loud a mic is right now, from 0 to 1, on a copy of its track. */
export function listenToTrack(track: MediaStreamTrack): {
  audioCtx: AudioContext;
  readLoudness: () => number;
  stop: () => void;
} {
  const audioCtx = acquireAudioContext();
  void audioCtx.resume().catch(() => {});
  const analysisTrack = track.clone();
  const source = audioCtx.createMediaStreamSource(
    new MediaStream([analysisTrack]),
  );
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);
  const timeData = new Uint8Array(analyser.fftSize);
  return {
    audioCtx,
    readLoudness: () => {
      analyser.getByteTimeDomainData(timeData);
      let sumSquares = 0;
      for (const sample of timeData) {
        const centered = (sample - 128) / 128;
        sumSquares += centered * centered;
      }
      const rms = Math.sqrt(sumSquares / timeData.length);
      const boosted = Math.max(0, rms - NOISE_FLOOR) * AMPLITUDE_GAIN;
      return Math.min(1, boosted ** AMPLITUDE_GAMMA);
    },
    stop: () => {
      source.disconnect();
      analyser.disconnect();
      analysisTrack.stop();
      releaseAudioContext(audioCtx);
    },
  };
}
