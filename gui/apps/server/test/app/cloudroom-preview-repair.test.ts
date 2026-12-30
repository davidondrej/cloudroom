import { expect, it, vi } from "vitest";
import { helperRunning, setupPreviews, windowsPreviewRepair } from "../../src/services/cloudroom/previews.js";
import { CloudStatusPreviews } from "../../src/services/cloudroom/status-previews.js";

vi.mock(import("../../src/services/cloudroom/previews.js"), async (original) => ({
  ...await original(), setupPreviews: vi.fn(), helperRunning: vi.fn(), helperConfig: async () => ({ device: "device", computer: "computer" }),
}));

it("Windows polls leave a running preview helper alone and restart a stopped one (#4201)", async ({ onTestFinished }) => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  onTestFinished(() => { Object.defineProperty(process, "platform", platform); vi.restoreAllMocks(); });
  Object.defineProperty(process, "platform", { value: "win32" });
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  vi.mocked(helperRunning).mockResolvedValue(true);
  const status = new CloudStatusPreviews({
    epoch: 1, host: { deps: {} }, savedConnection: async () => ({ account: { id: "account" } }),
    changeConnection: (run: () => Promise<void>) => run(),
  } as never, {} as never);
  const poll = () => status.ensurePreviews({ previews: true } as never);
  await poll();
  now.mockReturnValue(131_000);
  await poll();
  expect(setupPreviews).toHaveBeenCalledTimes(1);
  vi.mocked(helperRunning).mockResolvedValue(false);
  now.mockReturnValue(162_000);
  await poll();
  expect(setupPreviews).toHaveBeenCalledTimes(2);
});

it("turns the Windows helper's Permission denied into an elevated icacls repair with literal arguments (#2459)", () => {
  const dir = "C:\\Users\\o'$env:x\\.gui-cloudroom\\cloudroom-preview";
  // The helper's real stderr: Python doubles the backslashes.
  const repair = windowsPreviewRepair(`[Errno 13] Permission denied: '${dir.replaceAll("\\", "\\\\")}\\\\config.json'`, dir, "PC\\o'me");
  expect(repair).toContain(`run icacls 'C:\\Users\\o''$env:x\\.gui-cloudroom\\cloudroom-preview' /grant 'PC\\o''me:(OI)(CI)F' /C /L and restart`);
  expect(windowsPreviewRepair("Preview helper did not start", dir, "PC\\o'me")).toBeNull();
});
