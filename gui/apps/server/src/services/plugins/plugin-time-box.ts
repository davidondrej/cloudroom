import { CronExpressionParser } from "cron-parser";

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export function nextCronRunAt(cron: string, now: number): number {
  const parsed = CronExpressionParser.parse(cron, {
    currentDate: new Date(now),
  });
  return parsed.next().getTime();
}

function withUnrefTimer<T>(
  timeoutMs: number,
  run: (schedule: (onExpire: () => void) => void) => Promise<T>,
): Promise<T> {
  let handle: NodeJS.Timeout | undefined;
  const schedule = (onExpire: () => void): void => {
    handle = setTimeout(onExpire, timeoutMs);
    handle.unref?.();
  };
  return run(schedule).finally(() => {
    if (handle !== undefined) clearTimeout(handle);
  });
}

export function raceTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return withUnrefTimer(timeoutMs, (schedule) =>
    Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        schedule(() => reject(new TimeoutError(message)));
      }),
    ]),
  );
}

export function settledWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  return withUnrefTimer(timeoutMs, (schedule) =>
    Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        schedule(() => resolve(false));
      }),
    ]),
  );
}
