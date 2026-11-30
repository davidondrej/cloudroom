import { getErrorMessage } from "./commands/helpers.js";

export class CliExitError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "CliExitError";
    this.exitCode = exitCode;
  }
}

export function action<TArgs extends readonly unknown[]>(
  handler: (...args: TArgs) => Promise<void>,
): (...args: TArgs) => Promise<void> {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (caught: unknown) {
      if (caught instanceof Error && caught.message.startsWith("process.exit:")) throw caught;
      const code = caught instanceof CliExitError ? caught.exitCode : 1;
      const text = caught instanceof CliExitError ? caught.message : getErrorMessage(caught);
      console.error(`Error: ${text}`);
      const proxy = await import("./plugin-cli-proxy.js");
      // Tear down sockets gracefully instead of hard process.exit to avoid Windows UV_HANDLE_CLOSING crashes and hanging requests (#828, #1815).
      await proxy.exitWhenIdle(code, true);
    }
  };
}
