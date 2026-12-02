import { createInterface } from "node:readline/promises";
import { styleText } from "node:util";

type TextStyle = Parameters<typeof styleText>[0];

function supportsAnsi(): boolean {
  if (process.env.NO_COLOR || process.argv.includes("--no-color")) return false;
  if (process.env.FORCE_COLOR || process.argv.includes("--color")) return true;
  if (process.platform === "win32" || process.env.CI) return true;
  return Boolean(process.stdout.isTTY && process.env.TERM !== "dumb");
}

const useAnsi = supportsAnsi();
const paint = (style: TextStyle) => (text: string) =>
  useAnsi ? styleText(style, text, { validateStream: false }) : text;

export const dim = paint("dim");
export const bold = paint("bold");
export const green = paint("green");
export const cyan = paint("cyan");
export const yellow = paint("yellow");

export function log(symbol: string, text: string): void {
  process.stdout.write(`  ${symbol}  ${text}\n`);
}

export function endStep(symbol: string, text: string): void {
  if (process.stdout.isTTY) process.stdout.write("\x1b[2K");
  log(symbol, text);
}

export async function confirmTypedWord(opts: {
  renderIntro: () => void;
  word: string;
}): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Interactive confirmation requires a TTY. Re-run with --yes to confirm.",
    );
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    opts.renderIntro();
    const reply = await rl.question(
      `  ${dim("?")}  Type ${bold(`"${opts.word}"`)} to continue: `,
    );
    return reply.trim() === opts.word;
  } finally {
    rl.close();
  }
}
