import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Command } from "commander";
import { action } from "../action.js";
import { createCliRoomSdk } from "../client.js";
import { outputJson } from "./helpers.js";

export function registerVoiceCommands(program: Command, getUrl: () => string): void {
  const voice = program.command("voice").description("Voice input utilities");
  voice
    .command("transcribe <file>")
    .description("Transcribe an audio file with Cloudroom's configured voice service")
    .option("--prompt <text>", "Optional transcription context")
    .option("--type <mime>", "Audio MIME type", "audio/webm")
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(async (filePath: string, opts: { json?: boolean; prompt?: string; type?: string }) => {
        const audio = new File([await readFile(filePath)], basename(filePath), { type: opts.type ?? "audio/webm" });
        const out = await createCliRoomSdk(getUrl()).system.transcribeVoice({
          file: audio,
          ...(opts.prompt ? { prompt: opts.prompt } : {}),
        });
        if (!outputJson(opts, out)) console.log(out.text);
      }),
    );
}
