import { expect, it } from "vitest";
import { fitUncensoredRequest } from "./room-pi-extension.js";

it("sends Uncensored at most 10 images and under 4 MiB, dropping the oldest (#3829)", () => {
  const shot = (n: number) => ({ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${n}${"A".repeat(440_000)}` } }] });
  const payload = { model: "m", messages: [...Array.from({ length: 11 }, (_, n) => shot(n)), { role: "user", content: "hi" }] };
  expect(JSON.stringify(payload).length).toBeGreaterThan(4.5 * 1024 * 1024);
  fitUncensoredRequest(payload);
  const urls = payload.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).map((p) => ("image_url" in p ? p.image_url!.url.slice(22, 24) : "-"));
  expect(urls).toEqual(["-", "-", "2A", "3A", "4A", "5A", "6A", "7A", "8A", "9A", "10"]);
  expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(4 * 1024 * 1024);
});
