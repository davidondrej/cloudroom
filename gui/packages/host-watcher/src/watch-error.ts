// Linux fails `inotify_add_watch` with ENOSPC only when fs.inotify.max_user_watches is used up.
const INOTIFY_WATCH_LIMIT_PATTERN =
  /inotify_add_watch on '.*' failed: No space left on device$/su;
// A retry crawls the whole root again and takes the watches other apps need (#3167).
export const WATCH_LIMIT_RETRY_DELAY_MS = 30 * 60_000;
const INOTIFY_WATCH_LIMIT_HINT = `inotify watch limit reached; see fs.inotify.max_user_watches; retrying in ${WATCH_LIMIT_RETRY_DELAY_MS / 60_000} minutes`;

export function toWatchErrorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Unknown watch error";
}

export function isWatchLimitMessage(message: string): boolean {
  return INOTIFY_WATCH_LIMIT_PATTERN.test(message);
}

export function describeSubscribeFailure(message: string): string {
  return isWatchLimitMessage(message)
    ? `${message} (${INOTIFY_WATCH_LIMIT_HINT})`
    : message;
}
