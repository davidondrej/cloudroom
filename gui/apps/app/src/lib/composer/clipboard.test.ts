// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { appToast } from "@/components/ui/app-toast";
import { copyToClipboardWithToast, useClipboardCopy } from "./clipboard";

const usualToast = vi.spyOn(appToast, "copied").mockReturnValue("");
const successToast = vi.spyOn(appToast, "success").mockReturnValue("");
const errorToast = vi.spyOn(appToast, "error").mockReturnValue("");

function stubClipboard(clipboard: object) {
  vi.stubGlobal("navigator", { clipboard });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("lets a copy button show its own tick, with a toast only when it asks for one", async () => {
  stubClipboard({ writeText: async () => {} });
  const quiet = renderHook(() => useClipboardCopy({ text: "hello" }));
  await act(() => quiet.result.current.copy());
  expect(quiet.result.current.copied).toBe(true);
  expect(usualToast).not.toHaveBeenCalled();

  const loud = renderHook(() =>
    useClipboardCopy({ text: "hello", successMessage: "Link copied" }),
  );
  await act(() => loud.result.current.copy());
  expect(successToast).toHaveBeenCalledWith("Link copied");

  await copyToClipboardWithToast("hello");
  expect(usualToast).toHaveBeenCalledOnce();
});

it("shows no toast for empty texts", async () => {
  stubClipboard({ writeText: async () => {} });
  await copyToClipboardWithToast("hello", { successMessage: "" });
  stubClipboard({});
  await copyToClipboardWithToast("hello", {
    imageUrl: "/a.png",
    errorMessage: "",
  });
  for (const toast of [usualToast, successToast, errorToast]) {
    expect(toast).not.toHaveBeenCalled();
  }
});

it("handles an image that fails to load after the clipboard already refused it", async () => {
  const unhandled = vi.fn();
  process.on("unhandledRejection", unhandled);
  let failLoading = (_error: Error) => {};
  vi.stubGlobal(
    "fetch",
    () => new Promise((_, reject) => (failLoading = reject)),
  );
  vi.stubGlobal("ClipboardItem", class {});
  const write = vi.fn().mockRejectedValue(new Error("refused"));
  stubClipboard({ write });

  const copying = copyToClipboardWithToast("", { imageUrl: "/a.png" });
  // Safari: the write has to start inside the click, before the image is there.
  expect(write).toHaveBeenCalledOnce();
  expect(await copying).toBe(false);
  failLoading(new Error("offline"));
  await new Promise((done) => setImmediate(done));
  expect(unhandled).not.toHaveBeenCalled();
  process.off("unhandledRejection", unhandled);
});
