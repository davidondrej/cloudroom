import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { Command } from "commander";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { outputJson } from "./helpers.js";

// Audio type sent for common extensions when --type is omitted; other files fall back to audio/webm (#3176).
const AUDIO_TYPES: Record<string, string> = {
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".mp3": "audio/mpeg",
  ".mp4": "audio/mp4",
  ".mpeg": "audio/mpeg",
  ".mpga": "audio/mpeg",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".webm": "audio/webm",
};
// Other names for the same formats, so they never count as a mismatch.
const AUDIO_TYPE_ALIASES: Record<string, string> = {
  "application/ogg": "audio/ogg",
  "audio/m4a": "audio/mp4",
  "audio/mp3": "audio/mpeg",
  "audio/mpeg3": "audio/mpeg",
  "audio/opus": "audio/ogg",
  "audio/vnd.wave": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-aac": "audio/aac",
  "audio/x-flac": "audio/flac",
  "audio/x-m4a": "audio/mp4",
  "audio/x-mp3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/x-wav": "audio/wav",
  "video/mp4": "audio/mp4",
  "video/ogg": "audio/ogg",
  "video/webm": "audio/webm",
};
const KNOWN_AUDIO_TYPES = new Set(Object.values(AUDIO_TYPES));

// Rejects only a known type on a known extension that names another format; unknown types and extensions pass.
function voiceAudioType(filePath: string, explicit?: string): string {
  const inferred = AUDIO_TYPES[extname(filePath).toLowerCase()];
  const type = explicit?.trim();
  if (!type) return inferred ?? "audio/webm";
  const essence = type.split(";")[0].trim().toLowerCase();
  const canonical = AUDIO_TYPE_ALIASES[essence] ?? essence;
  if (inferred && KNOWN_AUDIO_TYPES.has(canonical) && canonical !== inferred) {
    throw new Error(
      `--type ${type} does not match ${basename(filePath)}, which looks like ${inferred}. Omit --type to send ${inferred}, or rename the file to match its real format.`,
    );
  }
  return type;
}

export function registerVoiceCommands(program: Command, getUrl: () => string): void {
  const voice = program.command("voice").description("Voice input utilities");
  voice
    .command("transcribe <file>")
    .description("Transcribe an audio file with Cloudroom's configured voice service")
    .option("--prompt <text>", "Optional transcription context")
    .option(
      "--type <mime>",
      "Audio MIME type (default: from the file extension, else audio/webm)",
    )
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (filePath: string, opts: { json?: boolean; prompt?: string; type?: string }) => {
        const type = voiceAudioType(filePath, opts.type);
        const audio = new File([await readFile(filePath)], basename(filePath), { type });
        const out = await createCliRoomSdk(getUrl()).system.transcribeVoice({
          file: audio,
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
        });
        if (!outputJson(opts, out)) console.log(out.text);
      }),
    );
}
