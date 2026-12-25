// @vitest-environment jsdom
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";

const app = await loadPluginApp(() => import("./app"));

afterEach(cleanup);

const permissions = { accessibility: false, screenRecording: false };

function render(extra: Record<string, unknown> = {}) {
  const submit = vi.fn(async () => undefined);
  const slot = renderSlot(
    app.pendingInteractions[0]!,
    {
      interaction: {
        id: "pint_test",
        threadId: "thr_test",
        title: "Allow Safari?",
        payload: {
          app: { key: "com.apple.Safari", name: "Safari" },
          tool: "click",
          purpose: null,
          platform: "darwin",
          permissions,
          ...extra,
        },
        createdAt: 0,
        expiresAt: null,
      },
      submit,
      cancel: async () => undefined,
    },
    {
      rpc: {
        requestPermission: async () => ({
          hostId: null,
          status: {
            platform: "darwin",
            supported: true,
            reason: null,
            version: "0.1.0",
            installed: true,
            running: true,
            permissions: { ...permissions, accessibility: true },
          },
          error: null,
          grantedThreads: [],
        }),
      },
    },
  );
  return { slot, submit };
}

it("opens with no choice focused", () => {
  render();
  expect(document.activeElement).toBe(document.body);
});

it("asks macOS for permission on Grant without allowing the thread", async () => {
  const { slot, submit } = render();
  fireEvent.click(slot.getAllByRole("button", { name: "Grant" })[0]!);
  await waitFor(() =>
    expect(
      slot.queryByText("Cloudroom needs macOS permission first."),
    ).toBeNull(),
  );
  expect(slot.rpcCalls).toContainEqual({
    method: "requestPermission",
    input: { kind: "accessibility" },
  });
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  ["Allow for this thread", "thread"],
  ["Deny", "deny"],
])("%s sends its own decision", (name, decision) => {
  const { slot, submit } = render();
  expect(slot.queryByRole("button", { name: "Always allow" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name }));
  expect(submit).toHaveBeenCalledExactlyOnceWith({ decision });
});

it("denies on Escape", () => {
  const { slot, submit } = render();
  fireEvent.keyDown(slot.getByRole("button", { name: "Deny" }), {
    key: "Escape",
  });
  expect(submit).toHaveBeenCalledExactlyOnceWith({ decision: "deny" });
});

it("lists granted threads in Settings and revokes one on click", async () => {
  const baseStatus = {
    platform: "darwin",
    supported: true,
    reason: null,
    version: "0.84.0",
    installed: true,
    running: false,
    permissions: { accessibility: true, screenRecording: true },
  };
  const slot = renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        getSettings: async () => ({
          hostId: "mac",
          status: baseStatus,
          error: null,
          grantedThreads: [{ threadId: "thr_abc", title: "AWS KMS setup" }],
        }),
        revokeThread: async () => ({
          hostId: "mac",
          status: baseStatus,
          error: null,
          grantedThreads: [],
        }),
      },
    },
  );
  await waitFor(() => expect(slot.getByText("AWS KMS setup")).toBeTruthy());
  fireEvent.click(slot.getByRole("button", { name: "Revoke" }));
  await waitFor(() => expect(slot.getByText("None yet.")).toBeTruthy());
  expect(slot.rpcCalls).toContainEqual({
    method: "revokeThread",
    input: { threadId: "thr_abc" },
  });
});

// #2891: a stale entry keeps trust off after Grant. From macOS 27.3 removing it loses a working permission.
it("shows the App control steps after a denied Grant and rechecks", async () => {
  const settings = (accessibility: boolean) => ({
    hostId: "mac",
    status: {
      platform: "darwin",
      supported: true,
      reason: null,
      version: "0",
      installed: true,
      running: false,
      permissions: { accessibility, screenRecording: true },
    },
    error: null,
    grantedThreads: [],
  });
  let trusted = false;
  const slot = renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        getSettings: async () => settings(trusted),
        requestPermission: async () => settings(false),
      },
    },
  );
  await waitFor(() =>
    expect(slot.getByRole("button", { name: "Grant" })).toBeTruthy(),
  );
  expect(slot.queryByRole("button", { name: "Recheck" })).toBeNull();
  fireEvent.click(slot.getByRole("button", { name: "Grant" }));
  await waitFor(() =>
    expect(slot.getByText(/27\.3 or later, don't remove it.*older macOS, remove it with −/)).toBeTruthy(),
  );
  trusted = true;
  fireEvent.click(slot.getByRole("button", { name: "Recheck" }));
  await waitFor(() =>
    expect(slot.queryByRole("button", { name: "Grant" })).toBeNull(),
  );
  expect(slot.queryByText(/don't remove it/)).toBeNull();
});

// #2968: only a second instance on a fallback port answers while the default profile is locked.
it("names the fallback port instead of claiming the logged-in tabs", async () => {
  const slot = renderSlot(
    app.settingsSections[1]!,
    {},
    {
      rpc: {
        getSettings: async () => ({
          hostId: "mac",
          status: {
            platform: "darwin",
            supported: true,
            reason: null,
            version: "0",
            installed: true,
            running: false,
            permissions: { accessibility: true, screenRecording: true },
            browserControl: {
              supported: true,
              browserName: "Google Chrome",
              shortName: "Chrome",
              bundleId: "com.google.chrome",
              isDefault: true,
              inspectUrl: "chrome://inspect/#remote-debugging",
              fullDiskAccess: false,
              remoteDebugging: null,
              fallbackPort: 9223,
              ready: true,
              reason: "Only a browser on port 9223 answers.",
            },
          },
          error: null,
          grantedThreads: [],
        }),
      },
    },
  );
  await waitFor(() =>
    expect(slot.getByText(/only reach a browser on port 9223/)).toBeTruthy(),
  );
  expect(slot.queryByText("Ready")).toBeNull();
  expect(
    slot.queryByText(/Agents can click and read your logged-in/),
  ).toBeNull();
  expect(
    slot.getByRole("button", { name: "Open System Settings" }),
  ).toBeTruthy();
});

it("shows Windows driver status and allowed threads without macOS permission rows", async () => {
  const slot = renderSlot(
    app.settingsSections[0]!,
    {},
    {
      rpc: {
        getSettings: async () => ({
          hostId: "win",
          status: {
            platform: "win32",
            supported: true,
            reason: null,
            version: "0.84.0",
            installed: false,
            running: false,
            permissions: { accessibility: null, screenRecording: null },
          },
          error: null,
          grantedThreads: [{ threadId: "thr_w1", title: "Windows QA" }],
        }),
      },
    },
  );
  await waitFor(() =>
    expect(slot.getByText(/Cua Driver 0\.84\.0 · downloads on first use/)).toBeTruthy(),
  );
  expect(slot.getByText("Windows QA")).toBeTruthy();
  expect(slot.queryByRole("button", { name: "Grant" })).toBeNull();
});
