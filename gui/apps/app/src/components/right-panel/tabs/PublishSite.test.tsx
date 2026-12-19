// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { sdk } from "@/lib/sdk";
import { createQueryClientTestHarness } from "@/test/queryClientTestHarness";
import { PublishSite } from "./PublishSite";

vi.mock("@/lib/sdk", () => ({ sdk: { cloudroom: { hosting: vi.fn(), threadPublish: vi.fn(), publishPage: vi.fn() } } }));
vi.mock("@/hooks/queries/thread-queries", () => ({ useThread: () => ({ data: { id: "thr_1", archivedAt: null, executionTarget: "local", runtime: { displayStatus: "idle" } } }) }));
vi.mock(import("@/hooks/queries/cloudroom-queries"), async (original) => ({ ...(await original()), useCloudroomAccount: (() => ({ data: { account: { id: "a" }, plan: "pro" } })) as never }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const url = "http://localhost:5173/", { hosting, threadPublish, publishPage } = vi.mocked(sdk.cloudroom);
const live = { slug: "acme", url: "https://acme.cloudroom.page", visibility: "public", status: "active", deployBytes: 9 };
/** The card of a chat with no site yet, whose project has one at `acme`. */
async function openCard() {
  const state = { step: null, error: null, site: null, behind: false, form: { slug: "acme" } };
  threadPublish.mockResolvedValue(state);
  publishPage.mockResolvedValue({ ...state, step: "building" });
  render(<PublishSite threadId="thr_1" url={url} visible />, { wrapper: createQueryClientTestHarness().wrapper });
  fireEvent.click(await screen.findByRole("button", { name: "Publish" }));
  return within(await screen.findByRole("dialog"));
}

it("publishes nothing before it knows what is online, then warns and keeps who can open the site it replaces", async () => {
  let answer = (_: unknown) => {};
  hosting.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const card = await openCard(), button = card.getByRole("button", { name: "Publish" });
  await waitFor(() => expect(document.activeElement).toBe(button));
  fireEvent.submit(button.closest("form")!);
  expect([button.getAttribute("aria-disabled"), publishPage.mock.calls]).toEqual(["true", []]);
  answer({ sites: [live] });
  await card.findByText("Replaces the site you have at this address.");
  expect(card.getByRole("radio", { name: "Anyone with the link" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(button);
  await waitFor(() => expect(publishPage.mock.calls).toEqual([["thr_1", { url, slug: "acme", public: undefined }]]));
});

it("says when it can't check what is online, and publishes nothing", async () => {
  hosting.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ sites: [] });
  const card = await openCard();
  fireEvent.click(await card.findByRole("button", { name: "Try again" }));
  await card.findByRole("button", { name: "Publish" });
  expect([hosting.mock.calls.length, publishPage.mock.calls]).toEqual([2, []]);
});
