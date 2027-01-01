import { expect, it, vi } from "vitest";
import { scrub, scrubCrashLog, scrubFeedback } from "../../src/services/cloudroom/setup-telemetry.js";
import { withTestHarness } from "../helpers/test-app.js";

it("rejects feedback over 4,000 characters with a 400 that names the limit (#2669)", async () => {
  await withTestHarness(async (harness) => {
    const delivered = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    try {
      const send = (message: string) => harness.app.request("/api/v1/cloudroom/bug-reports", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message }) });
      const ok = await send("x".repeat(4000));
      expect([ok.status, await ok.json()]).toEqual([200, { sent: true }]);
      const tooLong = await send("x".repeat(4001));
      expect(tooLong.status).toBe(400);
      expect((await tooLong.json()).message).toContain("4,000 characters");
      expect(delivered).toHaveBeenCalledTimes(1);
    } finally {
      delivered.mockRestore();
    }
  });
});

// Error text in telemetry and agent feedback. The website's scrubFeedback (web/lib/desktop.ts) has the same rules and test.
it("scrubs named secrets in any common spelling, and a private key cut off before its end", () => {
  const cutKey = ["-----BEGIN RSA PRIVATE ", "KEY-----\nMIIEhunter2/AAAA+BBBB\nCCCChunter2"].join("");
  for (const clean of [scrub, scrubFeedback]) {
    for (const text of ["Command failed: DB_PASSWORD=hunter2 psql", "Command failed: PGPASSWORD=hunter2 psql", "OPENAI_API_KEY=hunter2 is not valid", 'SMTP_PASSWORD="my hunter2 pass" failed',
      '{"error":"{\\"client_secret\\":\\"hunter2\\"}"}', "authorization: bearer hunter2", `Bad key ${cutKey}`]) expect(clean(text)).not.toMatch(/hunter2|pass"/);
    for (const kept of ["Hotkey: Cmd+K", "monkey = 1", "The token limit is 200k", "Passwordless: on"]) expect(clean(kept)).toBe(kept);
  }
  // A crash log goes line by line, but a private key runs over many lines.
  expect(scrubCrashLog(`Starting\n${cutKey}\n${["-----END RSA PRIVATE ", "KEY-----"].join("")}\nExit 1`)).toBe("Starting\n<private-key>\nExit 1");
});
