/** Recent Cloud login switches per agent, by account name, so Core's "keep working" right after it shows as one
 *  quiet line (ADR 20261107-082837). Memory only: Core continues within minutes of a switch. */
const recent = new Map<string, { from: string; to: string; at: number }[]>();

export function noteCloudAccountSwitch(provider: string, switched: { from: string; to: string } | undefined) {
  if (!switched) return;
  // A delayed continuation may arrive after the next switch. Keep only the last few in memory.
  const change = { ...switched, at: Date.now() };
  const prior = provider === "claude-code" ? recent.get(provider)?.slice(0, 7) : undefined;
  recent.set(provider, [change, ...(prior ?? [])]);
  // A failed upload can finish after another switch. Remove only its own entry.
  return () => {
    const changes = recent.get(provider);
    if (changes) recent.set(provider, changes.filter((entry) => entry !== change));
  };
}

/** A switch that never reached Cloud continues nothing. */
export function forgetCloudAccountSwitch(provider: string): void {
  recent.get(provider)?.shift();
}

export function cloudAccountSwitch(provider: string, at: number) {
  // Other providers can record the login after Core has already resumed the thread. Grok Build uses Cursor's accounts.
  const changes = recent.get(provider === "acp-grok" ? "acp-cursor" : provider);
  if (provider !== "claude-code") return changes?.[0] ?? null;
  // Core's clock may run behind this Mac's: then the oldest remembered switch is the closest one.
  return changes?.find((change) => change.at <= at) ?? changes?.at(-1) ?? null;
}
