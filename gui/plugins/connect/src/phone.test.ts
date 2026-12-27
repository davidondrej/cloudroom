import { afterEach, expect, it, vi } from "vitest";
import { PhoneRelay } from "./phone.js";
import type { ConnectTunnel } from "./tunnel.js";

afterEach(() => vi.unstubAllGlobals());

function relay(response: () => Response) {
  vi.stubGlobal("fetch", vi.fn(async () => response()));
  const tunnel = {
    getCredential: () => ({ serverUrl: "https://test.cloudroom.run", handle: "h", credential: "fake" }),
  } as unknown as ConnectTunnel;
  return new PhoneRelay({} as never, tunnel, () => {});
}

it("explains Connect's machine limit instead of a bare HTTP 409", async () => {
  const limit = () => Response.json({ error: "machine_limit" }, { status: 409 });
  await expect(relay(limit).call("/api/machines", {})).rejects.toThrow(
    /reached the Cloudroom Connect machine limit\. Remove Connect machines .* contact support\./,
  );
  await expect(relay(limit).call("/api/machines/revoke", {})).rejects.toThrow("Cloudroom Connect returned HTTP 409.");
});

it.each([
  [409, "reached the Cloudroom Connect machine limit"],
  [503, "Cloudroom Connect returned HTTP 503."],
])("rejects a %i without waiting for its body", async (status, message) => {
  const stalled = () => new Response(new ReadableStream({ start() {} }), { status });
  const outcome = await Promise.race([
    relay(stalled).call("/api/machines", {}).catch((error: Error) => error.message),
    new Promise((resolve) => setTimeout(() => resolve("waited for body"), 500)),
  ]);
  expect(outcome).toContain(message);
});
