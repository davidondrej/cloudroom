import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import { startSetupTelemetry, reportSignIn, signInTrackingEnabled, scrub, scrubFeedback } from "../../src/services/cloudroom/setup-telemetry.js";
import { CloudStatusPreviews } from "../../src/services/cloudroom/status-previews.js";

// Telemetry never sends paths or secrets (ADR 0198). Every setup message, Windows error, and crash log goes through scrub().
it("drops private paths and credentials, but keeps tool paths, sign-in URLs, and plain errors", () => {
  const leaks = [
    `Could not read ${homedir()}/private-client/budget.csv`,
    "Could not read /Volumes/Client/acme/plan.md",
    "Could not read C:\\Users\\Jane\\clients\\acme.docx",
    "Could not read D:\\work\\acme\\notes.txt",
    "Could not read file:///Users/jane/acme/plan.md",
    "Authorization: Bearer short-secret-123",
    "token=abc123 password: hunter2",
    '{"api_key":"abcd1234"}',
    "postgres://admin:hunter2@localhost:5432/app",
    "postgres://admin:p@ss-hunter2@localhost:5432/app",
    "postgres://admin:p'ass-hunter2@localhost:5432/app",
    'postgres://admin:pa"ss-hunter2@localhost:5432/app',
    "redis://:short-secret@127.0.0.1:6379",
    "http://user:hunter2@devbox/api?token=abc123",
  ];
  for (const text of leaks) expect(scrub(text)).not.toMatch(/private-client|budget|acme|Jane|jane|short-secret|abc123|hunter2|abcd1234/);
  expect(scrub(`Could not read ${homedir()}/private-client/budget.csv`)).toBe("Could not read <path>");
  expect(scrub("postgres://admin:hunter2@localhost:5432/app")).toBe("postgres://***@localhost:5432/app");
  expect(scrub("postgres://admin:p'ass-hunter2@localhost:5432/app")).toBe("postgres://***@localhost:5432/app");
  expect(scrub('postgres://admin:pa"ss-hunter2@localhost:5432/app')).toBe("postgres://***@localhost:5432/app");
  expect(scrub("redis://:short-secret@127.0.0.1:6379")).toBe("redis://***@127.0.0.1:6379");
  expect(scrub("http://user:hunter2@devbox/api?token=abc123")).toBe("http://devbox/api");
  expect(scrub('{"url":"postgres://localhost:5432/app","email":"jane@acme.com"}')).toBe('{"url":"postgres://localhost:5432/app","email":"email-***"}');

  for (const kept of ["~/.local/bin/claude", "/opt/homebrew/bin/codex", "C:\\Program Files\\Git\\cmd\\git.exe", "~\\AppData\\Local\\Programs\\Cloudroom\\Cloudroom.exe"]) {
    expect(scrub(`Running ${kept} failed`)).toBe(`Running ${kept} failed`);
  }
  expect(scrub("Open https://claude.com/cai/oauth/authorize?code=secret")).toBe("Open https://claude.com/cai/oauth/authorize");
  expect(scrub("Claude sign-in timed out. Run /login, and/or retry in 1/2 a minute.")).toBe("Claude sign-in timed out. Run /login, and/or retry in 1/2 a minute.");
});

it("scrubFeedback removes secrets and private paths while keeping multiline feedback and identifiers", () => {
  const padding = "x ".repeat(200);
  const raw = [
    "provider-cli-unsupported-version hit in ~/.local/bin/claude",
    `Failed reading ${homedir()}/secret-client/app.ts with ghp_1234567890abcdef and alice@example.com`,
    "DB error: postgres://admin:p'ass-hunter2@db.internal:5432/prod",
    ["BEGIN", "END"].map((edge) => `-----${edge} RSA PRIVATE ${"KEY"}-----`).join("\nMIIEpAIBAAKCAQEA\n"),
    `Detail: ${padding}`,
  ].join("\n");
  const clean = scrubFeedback(raw);
  expect(clean.length).toBeGreaterThan(300);
  expect(clean).toContain("\n");
  expect(clean).toContain("provider-cli-unsupported-version");
  expect(clean).toContain("~/.local/bin/claude");
  expect(clean).toContain("<private-key>");
  expect(clean).toContain("postgres://***@db.internal:5432/prod");
  expect(clean).not.toMatch(/secret-client|ghp_|alice@example\.com|MIIEpAIBAAKCAQEA|p'ass-hunter2/);
});

// The helper-down report names no account (#3308): Settings keeps the Windows repair command, the report only its code.
vi.mock("../../src/services/cloudroom/previews.js", async (original) => {
  const real = await original<typeof import("../../src/services/cloudroom/previews.js")>();
  const repair = real.windowsPreviewRepair("[WinError 5] cloudroom-preview", "C:\\Users\\jdoe\\cloudroom-preview", "ACME\\jdoe");
  // The helper's offline detail (client.py describe()) with a data folder naming the user.
  const detail = "pair (sandbox): URLError > PermissionError [Errno 13] Permission denied: 'D:\\Cloud Data\\lee\\key'; direct; Python 3.12.1, OpenSSL 3.0.13, 147 CAs";
  return {
    ...real, macAccess: async () => "read", helperRunning: async () => false, previewStatus: async () => ({ state: "offline", count: 0, message: "m", detail }),
    setupPreviews: async () => { throw new ApiError(503, "cloudroom_preview_setup", repair!); },
  };
});
let telemetryEnabled = false;
vi.mock("@cloudroom/db", async (original) => ({ ...await original<object>(), getAppSettings: () => ({ telemetryEnabled }) }));

it("reports helper failures with only fixed fields, and nothing when opted out", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "helper-down-"));
  let calls = 0, bothSent = () => {};
  const sent = new Promise<void>(resolve => { bothSent = resolve; });
  const setupEvent = vi.fn(async () => { if (++calls === 2) bothSent(); });
  const capture = vi.fn();
  startSetupTelemetry({ telemetry: { capture }, config: { dataDir }, logger: { debug() {} }, db: {}, sandboxes: { setupEvent }, telemetryAllowed: true } as never);
  const previews = () => new CloudStatusPreviews({ epoch: 1, stopped: false, host: { deps: {} }, savedConnection: async () => null, changeConnection: (run: () => Promise<void>) => run() } as never, {} as never);
  const failTwice = async () => {
    const helper = previews();
    for (let i = 0; i < 2; i++) { helper.retryPreviews(); await helper.ensurePreviews({ previews: true } as never); }
    await (helper as unknown as { previews: () => Promise<unknown> }).previews();
    return (helper as unknown as { previewIssue: string }).previewIssue;
  };
  expect(await failTwice()).toContain("/grant 'ACME\\jdoe:(OI)(CI)F'");
  // Opted out, both reporters return before any async work, so nothing can arrive later.
  expect(setupEvent).not.toHaveBeenCalled();
  expect(signInTrackingEnabled()).toBe(false);
  const attempt = "a".repeat(32);
  reportSignIn(attempt, "started");
  expect(capture).not.toHaveBeenCalled();
  telemetryEnabled = true;
  expect(signInTrackingEnabled()).toBe(true);
  reportSignIn(undefined, "completed");
  reportSignIn(attempt, "code_submitted");
  expect(capture.mock.calls).toEqual([[{ name: "desktop_sign_in", properties: { attempt, stage: "code_submitted", seconds_since_first_launch: expect.any(Number) } }]]);
  await failTwice();
  await sent;
  const fixed = { outcome: "failed", seconds_since_first_launch: expect.any(Number), install_id: expect.stringMatching(/^[a-f0-9]{32}$/) };
  expect(setupEvent.mock.calls).toEqual(expect.arrayContaining([
    ["mac_helper", { ...fixed, code: "helper_not_running" }],
    ["mac_helper", { ...fixed, step: "pair", code: "permissions" }],
  ]));
});
