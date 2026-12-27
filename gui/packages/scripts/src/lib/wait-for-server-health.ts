const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function waitForServerHealth(
  serverUrl: string,
  timeoutMs = 15_000,
): Promise<void> {
  const endpoint = `${serverUrl}/health`;
  const stopAt = Date.now() + timeoutMs;

  while (Date.now() <= stopAt) {
    try {
      const res = await fetch(endpoint);
      if (res.ok) return;
    } catch {
      // Server still booting
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for server health at ${endpoint}`);
}
