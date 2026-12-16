// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { clearVoiceRecordings } from "./voice-recording-backup";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clearVoiceRecordings", () => {
  it("deletes the cloudroom-voice database", async () => {
    const deleteDatabase = vi.fn(() => {
      const request = {} as IDBOpenDBRequest;
      queueMicrotask(() => request.onsuccess?.(new Event("success")));
      return request;
    });
    vi.stubGlobal("indexedDB", { deleteDatabase } as unknown as IDBFactory);

    await clearVoiceRecordings();

    expect(deleteDatabase).toHaveBeenCalledWith("cloudroom-voice");
  });
});
