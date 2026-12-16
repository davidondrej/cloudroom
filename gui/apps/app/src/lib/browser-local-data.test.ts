// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyServerIdentity,
  clearCloudroomLocalData,
  SERVER_IDENTITY_STORAGE_KEY,
  syncServerIdentityFromHealth,
} from "./browser-local-data";

vi.mock("@/lib/voice-recording-backup", () => ({
  clearVoiceRecordings: vi.fn(async () => {}),
}));

import { clearVoiceRecordings } from "@/lib/voice-recording-backup";

const SIDEBAR_CACHE_KEY = "room.sidebar-bootstrap.1";
const DRAFT_KEY = "room.promptbox.contents-draft-3";
const FAILED_MESSAGE_KEY =
  "room.failed-messages:room.promptbox.contents-draft-3:abc";
const THREAD_EDIT_KEY = "cloudroom-draft-edit:thr_1:msg_1:abc:0";
const UI_PREFERENCE_KEY = "room.theme";

function seedLocalData(): void {
  window.localStorage.setItem(SIDEBAR_CACHE_KEY, "{}");
  window.localStorage.setItem(DRAFT_KEY, '{"text":"unsent","attachments":[]}');
  window.localStorage.setItem(FAILED_MESSAGE_KEY, "{}");
  window.localStorage.setItem(THREAD_EDIT_KEY, "{}");
  window.localStorage.setItem(UI_PREFERENCE_KEY, "dark");
  window.localStorage.setItem("unrelated", "keep");
}

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(clearVoiceRecordings).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("applyServerIdentity", () => {
  it("clears legacy browser-local data on the first identity", async () => {
    seedLocalData();

    await expect(applyServerIdentity("launch-a")).resolves.toBe(true);

    expect(window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY)).toBe(
      "launch-a",
    );
    expect(window.localStorage.getItem(SIDEBAR_CACHE_KEY)).toBeNull();
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(window.localStorage.getItem(FAILED_MESSAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(THREAD_EDIT_KEY)).toBeNull();
    expect(window.localStorage.getItem(UI_PREFERENCE_KEY)).toBe("dark");
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
    expect(clearVoiceRecordings).toHaveBeenCalledTimes(1);
  });

  it("keeps local data when the same server is still running", async () => {
    await applyServerIdentity("launch-a");
    vi.mocked(clearVoiceRecordings).mockClear();
    seedLocalData();

    await expect(applyServerIdentity("launch-a")).resolves.toBe(false);

    expect(window.localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    expect(window.localStorage.getItem(THREAD_EDIT_KEY)).not.toBeNull();
    expect(clearVoiceRecordings).not.toHaveBeenCalled();
  });

  it("clears drafts and voice recordings when the server identity changes", async () => {
    await applyServerIdentity("launch-a");
    seedLocalData();
    vi.mocked(clearVoiceRecordings).mockClear();

    await expect(applyServerIdentity("launch-b")).resolves.toBe(true);

    expect(window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY)).toBe(
      "launch-b",
    );
    expect(window.localStorage.getItem(SIDEBAR_CACHE_KEY)).toBeNull();
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(window.localStorage.getItem(FAILED_MESSAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(THREAD_EDIT_KEY)).toBeNull();
    expect(window.localStorage.getItem(UI_PREFERENCE_KEY)).toBe("dark");
    expect(clearVoiceRecordings).toHaveBeenCalledTimes(1);
  });
});

describe("clearCloudroomLocalData", () => {
  it("clears drafts, thread edits, sidebar rows, and voice but keeps UI preferences", async () => {
    seedLocalData();

    await clearCloudroomLocalData();

    expect(window.localStorage.getItem(SIDEBAR_CACHE_KEY)).toBeNull();
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(window.localStorage.getItem(FAILED_MESSAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(THREAD_EDIT_KEY)).toBeNull();
    expect(window.localStorage.getItem(UI_PREFERENCE_KEY)).toBe("dark");
    expect(window.localStorage.getItem("unrelated")).toBe("keep");
    expect(clearVoiceRecordings).toHaveBeenCalledTimes(1);
  });
});

describe("syncServerIdentityFromHealth", () => {
  it("uses the launch id from /health as the server identity", async () => {
    seedLocalData();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, launchId: "launch-health" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(
      syncServerIdentityFromHealth(fetchImpl as unknown as typeof fetch),
    ).resolves.toBe(true);

    expect(fetchImpl).toHaveBeenCalledWith(
      "/health",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY)).toBe(
      "launch-health",
    );
    expect(window.localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(clearVoiceRecordings).toHaveBeenCalledTimes(1);
  });

  it("does nothing when /health has no launch id", async () => {
    seedLocalData();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(
      syncServerIdentityFromHealth(fetchImpl as unknown as typeof fetch),
    ).resolves.toBe(false);

    expect(window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    expect(clearVoiceRecordings).not.toHaveBeenCalled();
  });

  it("leaves local data alone when /health is unreachable", async () => {
    seedLocalData();
    const fetchImpl = vi.fn(async () => {
      throw new Error("offline");
    });

    await expect(
      syncServerIdentityFromHealth(fetchImpl as unknown as typeof fetch),
    ).resolves.toBe(false);

    expect(window.localStorage.getItem(SERVER_IDENTITY_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    expect(clearVoiceRecordings).not.toHaveBeenCalled();
  });
});
